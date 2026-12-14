import type {
  DriverTaskRecord,
  MoneyAmount,
  OwnedOrderRecord,
} from "@drts/contracts";
import { describe, expect, it } from "vitest";
import {
  buildRevenueInsights,
  resolveRevenueFilters,
} from "../../lib/ops-analytics";

// Revenue periods use the host's local midnight. Only serialize after choosing the local time.
const reference = new Date("2026-10-15T12:00:00");
const today = reference.toISOString();
const yesterday = new Date("2026-10-14T12:00:00").toISOString();

function twd(amountMinor: number): MoneyAmount {
  return { currency: "TWD", amountMinor };
}

function insights(
  orders: OwnedOrderRecord[],
  tasks: DriverTaskRecord[],
  query: Record<string, string | string[]>,
) {
  return buildRevenueInsights(
    orders,
    tasks,
    [],
    resolveRevenueFilters(query),
    reference,
  );
}

describe("Ops revenue population for the selected filters", () => {
  it("deduplicates taskId across orders before selecting a vehicle", () => {
    const orders = [
      order("first"),
      order("second", { partnerId: "partner", orderSource: "api" }),
    ];
    const first = task("first", {
      taskId: "shared",
      vehicleId: "A",
      fare: twd(1200),
    });
    const second = task("second", {
      taskId: "shared",
      vehicleId: "B",
      fare: twd(3400),
    });
    const vehicleB = { period: "today", vehicleId: "B" };

    expect(
      insights(orders, [first, second], { period: "today" }),
    ).toMatchObject({
      completedTrips: 1,
      totalRevenueMinor: 1200,
      vehicles: [{ key: "A", trips: 1, revenueMinor: 1200 }],
      channels: [{ key: "platform", trips: 1, revenueMinor: 1200 }],
    });
    expect(insights(orders, [first, second], vehicleB)).toMatchObject({
      completedTrips: 0,
      totalRevenueMinor: 0,
      vehicles: [],
      channels: [],
    });
    expect(insights(orders, [second, first], vehicleB)).toMatchObject({
      completedTrips: 1,
      partnerTrips: 1,
      totalRevenueMinor: 3400,
      vehicles: [{ key: "B", trips: 1, revenueMinor: 3400 }],
      channels: [{ key: "partner", trips: 1, revenueMinor: 3400 }],
    });
  });

  it("keeps the first completed task per order before selecting a period", () => {
    const orders = [order("shared")];
    const tasks = [
      task("shared", {
        taskId: "cancelled",
        status: "cancelled",
        completedAt: null,
      }),
      task("shared", {
        taskId: "first",
        completedAt: yesterday,
        fare: twd(5600),
      }),
      task("shared", { taskId: "second", completedAt: today, fare: twd(7800) }),
    ];

    expect(insights(orders, tasks, { period: "today" })).toMatchObject({
      completedTrips: 0,
      totalRevenueMinor: 0,
      serviceBuckets: [],
    });
    expect(insights(orders, tasks, { period: "yesterday" })).toMatchObject({
      completedTrips: 1,
      totalRevenueMinor: 5600,
    });
    expect(insights(orders, tasks, { period: "7d" })).toMatchObject({
      completedTrips: 1,
      totalRevenueMinor: 5600,
    });
    expect(
      insights(orders, [...tasks].reverse(), { period: "today" }),
    ).toMatchObject({
      completedTrips: 1,
      totalRevenueMinor: 7800,
    });
  });

  it("joins the first order record before selecting a service bucket", () => {
    const orders = [
      order("shared", {
        serviceBucket: "business_dispatch",
        quotedFare: twd(9100),
      }),
      order("shared", {
        serviceBucket: "standard_taxi",
        quotedFare: twd(2300),
      }),
    ];
    const tasks = [task("shared", { fare: null })];

    expect(
      insights(orders, tasks, {
        period: "today",
        serviceBucket: "standard_taxi",
      }),
    ).toMatchObject({
      completedTrips: 0,
      totalRevenueMinor: 0,
      serviceBuckets: [],
    });
    expect(
      insights(orders, tasks, {
        period: "today",
        serviceBucket: "business_dispatch",
      }),
    ).toMatchObject({
      completedTrips: 1,
      totalRevenueMinor: 9100,
      serviceBuckets: [
        { key: "business_dispatch", trips: 1, revenueMinor: 9100 },
      ],
    });
  });

  it.each([
    { period: "today", start: "2026-10-15", end: "2026-10-16" },
    { period: "yesterday", start: "2026-10-14", end: "2026-10-15" },
    { period: "7d", start: "2026-10-09", end: "2026-10-16" },
    { period: "30d", start: "2026-09-16", end: "2026-10-16" },
  ])(
    "includes only valid completions in the local $period interval [$start, $end)",
    ({ period, start, end }) => {
      const startMs = new Date(`${start}T00:00:00`).getTime();
      const endMs = new Date(`${end}T00:00:00`).getTime();
      const rows = [
        {
          id: "before",
          completedAt: new Date(startMs - 1).toISOString(),
          fare: twd(100),
        },
        {
          id: "start",
          completedAt: new Date(startMs).toISOString(),
          fare: twd(200),
        },
        {
          id: "last",
          completedAt: new Date(endMs - 1).toISOString(),
          fare: twd(400),
        },
        {
          id: "end",
          completedAt: new Date(endMs).toISOString(),
          fare: twd(800),
        },
        { id: "invalid", completedAt: "invalid-time", fare: twd(1600) },
        { id: "missing", completedAt: null, fare: twd(3200) },
      ];
      const orders = rows.map(({ id }) => order(id));
      const tasks = rows.map(({ id, completedAt, fare }) =>
        task(id, { vehicleId: id, completedAt, fare }),
      );

      expect(insights(orders, tasks, { period })).toMatchObject({
        completedTrips: 2,
        totalRevenueMinor: 600,
        vehicles: [
          { key: "last", trips: 1, revenueMinor: 400 },
          { key: "start", trips: 1, revenueMinor: 200 },
        ],
      });
    },
  );

  it("preserves zero actual fare and uses the quote only for a missing fare in all filtered totals", () => {
    const orders = [
      order("zero", { quotedFare: twd(9900) }),
      order("quoted", { orderSource: "phone", quotedFare: twd(3400) }),
      order("actual", {
        partnerId: "partner",
        orderSource: "api",
        quotedFare: twd(8700),
      }),
      order("other-vehicle"),
      order("other-service", { serviceBucket: "business_dispatch" }),
      order("other-day"),
    ];
    const tasks = [
      task("zero", { fare: twd(0) }),
      task("quoted", { fare: null }),
      task("actual", { fare: twd(12500) }),
      task("other-vehicle", { vehicleId: "B", fare: twd(21000) }),
      task("other-service", { fare: twd(32000) }),
      task("other-day", { completedAt: yesterday, fare: twd(43000) }),
    ];
    const filtered = insights(orders, tasks, {
      period: " today ",
      serviceBucket: " standard_taxi ",
      vehicleId: [" A ", "B"],
    });

    expect(filtered).toMatchObject({
      completedTrips: 3,
      ownedTrips: 2,
      partnerTrips: 1,
      totalRevenueMinor: 15900,
      averageRevenueMinor: 5300,
      serviceBuckets: [
        {
          key: "standard_taxi",
          trips: 3,
          revenueMinor: 15900,
          averageMinor: 5300,
        },
      ],
      vehicles: [
        { key: "A", trips: 3, revenueMinor: 15900, averageMinor: 5300 },
      ],
      channels: [
        { key: "partner", trips: 1, revenueMinor: 12500, averageMinor: 12500 },
        { key: "phone", trips: 1, revenueMinor: 3400, averageMinor: 3400 },
        { key: "platform", trips: 1, revenueMinor: 0, averageMinor: 0 },
      ],
    });
  });
});

function task(
  orderId: string,
  overrides: Partial<DriverTaskRecord>,
): DriverTaskRecord {
  return {
    orderId,
    taskId: `task-${orderId}`,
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

function order(
  orderId: string,
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  return {
    orderId,
    orderNo: `order-${orderId}`,
    orderSource: "app",
    orderDomain: "owned",
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    status: "completed",
    pickup: { address: "Pickup" },
    dropoff: { address: "Dropoff" },
    passenger: { name: "Test", phone: "" },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: null,
    recordingId: null,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    recurrenceRule: null,
    modifiableUntil: null,
    cancelableUntil: null,
    bookedBy: null,
    onsiteContact: null,
    costCenter: null,
    vehiclePreference: null,
    benefitReference: null,
    direction: null,
    flightNo: null,
    terminal: null,
    luggageCount: null,
    notes: null,
    fixedPrice: false,
    quotedFare: null,
    quotedFareSource: null,
    quotedFareRuleVersion: null,
    manualFareOverride: null,
    exceptionHold: null,
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    approvalState: "not_required",
    approvalRequestIds: [],
    complianceFlags: [],
    cancelledAt: null,
    cancelReason: null,
    reservationHoldStatus: "none",
    reservationHoldId: null,
    reservationHoldExpiresAt: null,
    dispatchAttemptCount: 1,
    lastDispatchFailureReason: null,
    noSupplyEscalation: null,
    dispatchTimeout: null,
    createdAt: today,
    updatedAt: today,
    ...overrides,
  };
}
