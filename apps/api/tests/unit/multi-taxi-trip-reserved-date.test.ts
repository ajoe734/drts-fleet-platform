import { describe, expect, it } from "vitest";

import { MultiTaxiRepository } from "../../src/modules/multi-taxi/multi-taxi.repository";
import { MultiTaxiService } from "../../src/modules/multi-taxi/multi-taxi.service";

// The agency and platform pages show reservedAt in Asia/Taipei, so month and
// day filters must select the same Taipei calendar days. All data is synthetic.
type Query = Parameters<MultiTaxiService["listTripOperationalRecords"]>[0];

const RESERVED_AT: Record<string, string> = {
  // Taipei 2026-10-31 23:59:59, then 11-01 00:00:00, 07:59:59 and 08:00:00.
  "oct-last": "2026-10-31T15:59:59.000Z",
  "nov-midnight": "2026-10-31T16:00:00.000Z",
  "nov-0759": "2026-10-31T23:59:59.000Z",
  "nov-0800": "2026-11-01T00:00:00.000Z",
  // The same instants as nov-midnight and oct-last, written with an offset.
  "nov-midnight-offset": "2026-11-01T00:00:00+08:00",
  "oct-last-offset": "2026-11-01T01:59:59+10:00",
  // Taipei 2026-11-30 23:59:59 and 2026-12-01 00:00:00.
  "nov-last": "2026-11-30T15:59:59.000Z",
  "dec-first": "2026-11-30T16:00:00.000Z",
  // Taipei 2026-12-31 23:59:59 and 2027-01-01 00:00:00.
  "year-last": "2026-12-31T15:59:59.000Z",
  "year-first": "2026-12-31T16:00:00.000Z",
  // Taipei 2028-02-29 00:00:00 and 2028-03-01 00:00:00.
  "leap-day": "2028-02-28T16:00:00.000Z",
  "after-leap-day": "2028-02-29T16:00:00.000Z",
};

async function createService(reservedAt = RESERVED_AT) {
  const repository = new MultiTaxiRepository();
  for (const [key, value] of Object.entries(reservedAt)) {
    await repository.upsertTripOperationalRecord({
      recordId: key,
      orderId: `order-${key}`,
      orderNo: `MTX-${key}`,
      tripId: `task-${key}`,
      assignmentId: null,
      vehicleId: "vehicle-synthetic",
      plateNo: key.startsWith("nov") ? "NOV-0001" : "OTH-0002",
      reservedAt: value,
      pickupAt: null,
      dropoffAt: null,
      route: {
        encodedPolyline: null,
        pointCount: 0,
        distanceMeters: null,
        durationSeconds: null,
        source: "unavailable",
        routeSummary: null,
      },
      payableFareMinor: 100,
      actualFareMinor: 100,
      collectedFareMinor: null,
      paymentStatus: "authorized",
      tollMinor: null,
      tollSource: "unavailable",
      currency: "TWD",
      farePolicyVersion: "multi-taxi-v1",
      chargingMode: "meter",
      generatedAt: "2026-10-31T16:30:00.000Z",
      retainUntil: "2030-12-31T00:00:00.000Z",
    });
  }
  return new MultiTaxiService(
    { listOrders: () => [] } as never,
    repository,
    undefined,
    {
      getEvidenceSubjectGovernance: (_family: string, orderId: string) => ({
        activeLegalHolds:
          orderId === "order-nov-midnight" ? [{ holdId: "hold-1" }] : [],
        activeDeletionExceptions: [],
      }),
    } as never,
  );
}

const OCT_LAST = ["oct-last", "oct-last-offset"];
const NOV_FIRST = [
  "nov-midnight",
  "nov-midnight-offset",
  "nov-0759",
  "nov-0800",
];

const CASES: Array<[string, Query, string[]]> = [
  ["month before midnight", { month: "2026-10" }, OCT_LAST],
  ["month after midnight", { month: "2026-11" }, [...NOV_FIRST, "nov-last"]],
  ["last month of a year", { month: "2026-12" }, ["dec-first", "year-last"]],
  ["first month of a year", { month: "2027-01" }, ["year-first"]],
  ["leap month", { month: "2028-02" }, ["leap-day"]],
  [
    "one day before midnight",
    { reservedFrom: "2026-10-31", reservedTo: "2026-10-31" },
    OCT_LAST,
  ],
  [
    "one day after midnight",
    { reservedFrom: "2026-11-01", reservedTo: "2026-11-01" },
    NOV_FIRST,
  ],
  [
    "both ends of a range across a month",
    { reservedFrom: "2026-10-31", reservedTo: "2026-11-01" },
    [...OCT_LAST, ...NOV_FIRST],
  ],
  [
    "both ends of a range across a year",
    { reservedFrom: "2026-12-31", reservedTo: "2027-01-01" },
    ["year-last", "year-first"],
  ],
  [
    "leap day",
    { reservedFrom: "2028-02-29", reservedTo: "2028-02-29" },
    ["leap-day"],
  ],
  [
    "start only",
    { reservedFrom: "2027-01-01" },
    ["year-first", "leap-day", "after-leap-day"],
  ],
  ["end only", { reservedTo: "2026-10-31" }, OCT_LAST],
  [
    "month with a start day",
    { month: "2026-11", reservedFrom: "2026-11-02" },
    ["nov-last"],
  ],
  [
    "month with an end day",
    { month: "2026-11", reservedTo: "2026-11-01" },
    NOV_FIRST,
  ],
  [
    "month and range that do not overlap",
    { month: "2026-10", reservedFrom: "2026-11-01" },
    [],
  ],
  [
    "day with a plate",
    {
      reservedFrom: "2026-10-31",
      reservedTo: "2026-11-01",
      plateNo: "nov-0001",
    },
    NOV_FIRST,
  ],
  [
    "month with a record ID",
    { month: "2026-11", recordId: "nov-midnight" },
    ["nov-midnight"],
  ],
  [
    "other month with a record ID",
    { month: "2026-10", recordId: "nov-midnight" },
    [],
  ],
  [
    "month with an active legal hold",
    { month: "2026-11", legalHold: "active" },
    ["nov-midnight"],
  ],
  [
    "month with search text",
    { month: "2026-11", q: "MTX-nov-0" },
    ["nov-0759", "nov-0800"],
  ],
];

describe("multi-taxi trip records by Taipei reservation date", () => {
  it.each(CASES)(
    "lists and exports the same trips: %s",
    async (_name, query, expected) => {
      const service = await createService();
      const listed = await service.listTripOperationalRecords(query);
      const exported = await service.exportTripOperationalRecords(query);

      expect(listed.map((record) => record.recordId).sort()).toEqual(
        [...expected].sort(),
      );
      expect(exported.rows.map((row) => row.recordId)).toEqual(
        listed.map((record) => record.recordId),
      );
    },
  );

  it("returns the stored reservation times unchanged", async () => {
    const service = await createService();
    const records = await service.listTripOperationalRecords({
      month: "2026-11",
    });

    expect(records.length).toBe(5);
    for (const record of records) {
      expect(record.reservedAt).toBe(RESERVED_AT[record.recordId]);
    }
  });

  it("applies the same calendar to completed orders without a committed record", async () => {
    const order = (orderId: string, reservationWindowStart: string | null) => ({
      orderId,
      orderNo: orderId,
      runtimeProfileCode: "multi_taxi_direct",
      status: "completed",
      reservationWindowStart,
      createdAt: "2026-10-31T16:00:00.000Z",
      updatedAt: "2026-11-01T02:00:00.000Z",
    });
    const service = new MultiTaxiService({
      listOrders: () => [
        order("created-at", null),
        order("offset", "2026-11-01T00:00:00+08:00"),
        order("day-before", "2026-10-31T23:59:59+08:00"),
      ],
    } as never);

    const records = await service.listTripOperationalRecords({
      reservedFrom: "2026-11-01",
      reservedTo: "2026-11-01",
    });

    expect(records.map((record) => record.orderId).sort()).toEqual([
      "created-at",
      "offset",
    ]);
  });

  it("keeps a record with an unreadable time out of date queries only", async () => {
    const service = await createService({
      ...RESERVED_AT,
      unreadable: "not-a-time",
    });
    const ids = async (query: Query) =>
      (await service.listTripOperationalRecords(query)).map(
        (record) => record.recordId,
      );

    expect(await ids({ recordId: "unreadable" })).toEqual(["unreadable"]);
    expect(await ids({ reservedFrom: "2026-01-01" })).not.toContain(
      "unreadable",
    );
    expect(await ids({ reservedTo: "2099-12-31" })).not.toContain("unreadable");
  });
});
