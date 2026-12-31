import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { text } from "node:stream/consumers";

import { StreamableFile } from "../../../apps/api/node_modules/@nestjs/common";
import type { OwnedOrderRecord } from "@drts/contracts";
import { lastValueFrom, of } from "../../../apps/api/node_modules/rxjs";
import { afterAll, describe, expect, it, vi } from "vitest";

import { DatabaseService } from "../../../apps/api/src/common/db";
import {
  SnakeCaseInterceptor,
  deepToSnakeCase,
} from "../../../apps/api/src/common/snake-case.interceptor";
import { OwnedMobilityController } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import {
  DAILY_DISPATCH_SOURCE_PAGE_SIZE,
  ReportingRepository,
  type DailyDispatchRecordQuery,
} from "../../../apps/api/src/modules/reporting/reporting.repository";
import { ReportingService } from "../../../apps/api/src/modules/reporting/reporting.service";

type Json = Record<string, unknown>;
type Bundle = {
  order: Json;
  jobs: Json[];
  assignments: Json[];
  tasks: Json[];
  traces: Json[];
  complaints: Json[];
};

const NORTH = "brm-north";
const registry = {
  listVehicles: () => [
    { vehicleId: "brm-vehicle-1", plateNo: "BRM-1001", operatingArea: NORTH },
    { vehicleId: "brm-vehicle-2", plateNo: "BRM-1002", operatingArea: NORTH },
    { vehicleId: "brm-vehicle-3", plateNo: "BRM-1003", operatingArea: "south" },
  ],
};

/** One order; `after` is minutes since its creation. */
function bundle(id: string, createdAt: string, order: Json = {}): Bundle {
  return {
    order: {
      orderId: id,
      orderNo: `NO-${id}`,
      orderSource: "portal",
      orderDomain: "owned",
      tenantId: "brm-tenant",
      partnerId: null,
      serviceBucket: "standard_taxi",
      businessDispatchSubtype: null,
      dispatchSemantics: order.reservationWindowStart
        ? "reservation"
        : "realtime",
      reservationWindowStart: null,
      status: "completed",
      cancelReason: null,
      pickup: { address: `上車 ${id}`, lat: 25, lng: 121 },
      dropoff: { address: `下車 ${id}`, lat: 25.1, lng: 121.1 },
      passenger: { name: "合成乘客", phone: "+886900000000" },
      proofRequirements: {},
      approvalState: "not_required",
      approvalRequestIds: [],
      complianceFlags: [],
      createdAt,
      updatedAt: createdAt,
      ...order,
    },
    jobs: [],
    assignments: [],
    tasks: [],
    traces: [],
    complaints: [],
  };
}

function minutesAfter(iso: string, minutes: number) {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}

type Leg = {
  /** Minutes after `start` at which the job was opened. */
  job: number;
  eta: number | null;
  offers: { vehicle: number; status: "completed" | "rejected" | "cancelled" }[];
};

/** Dispatch jobs with their offers; a completed offer also gets the trip. */
function dispatched(target: Bundle, start: string, legs: Leg[]): Bundle {
  const orderId = String(target.order.orderId);
  const trace = (eventType: string, minutes: number, details: Json = {}) =>
    target.traces.push({
      traceId: `${orderId}-trace-${target.traces.length}`,
      orderId,
      eventType,
      message: eventType,
      createdAt: minutesAfter(start, minutes),
      details,
    });
  trace("order.ready_for_dispatch", 0);
  legs.forEach((leg, legIndex) => {
    const dispatchJobId = `${orderId}-job-${legIndex}`;
    if (legIndex > 0) trace("dispatch.redispatch_required", leg.job);
    target.jobs.push({
      dispatchJobId,
      orderId,
      status: "assigned",
      latestEtaMinutes: leg.eta,
      createdAt: minutesAfter(start, leg.job),
      updatedAt: minutesAfter(start, leg.job + 1),
    });
    leg.offers.forEach((offer, offerIndex) => {
      const key = `${legIndex}-${offerIndex}`;
      const offered = leg.job + 1 + offerIndex * 2;
      const taskId = `${orderId}-task-${key}`;
      const done = offer.status === "completed";
      target.assignments.push({
        assignmentId: `${orderId}-assignment-${key}`,
        dispatchJobId,
        orderId,
        taskId,
        vehicleId: `brm-vehicle-${offer.vehicle}`,
        driverId: `brm-driver-${offer.vehicle}`,
        status: offer.status,
        createdAt: minutesAfter(start, offered),
        updatedAt: minutesAfter(start, offered + 1),
      });
      target.tasks.push({
        taskId,
        orderId,
        dispatchJobId,
        assignmentId: `${orderId}-assignment-${key}`,
        status: offer.status,
        acceptedAt: done ? minutesAfter(start, offered) : null,
        arrivedPickupAt: done ? minutesAfter(start, offered + 8) : null,
        startedAt: done ? minutesAfter(start, offered + 10) : null,
        completedAt: minutesAfter(start, offered + 30),
      });
      trace("dispatch.assignment_created", offered, { taskId });
      if (!done) return;
      trace("driver.arrived_pickup", offered + 8, { taskId });
      trace("driver.started_trip", offered + 10, { taskId });
      trace("driver.location_recorded", offered + 12, { taskId });
      trace("driver.completed_trip", offered + 30, { taskId });
    });
  });
  return target;
}

function complaint(target: Bundle, createdAt: string, category: string) {
  const caseNo = `${target.order.orderId}-case-${target.complaints.length}`;
  target.complaints.push({
    caseNo,
    relatedOrderId: target.order.orderId,
    category,
    status: "new",
    slaDueAt: minutesAfter(createdAt, 60),
    createdAt,
    updatedAt: createdAt,
  });
  return target;
}

/** Vehicle 1 set off, then vehicle 2 took over and finished. Only vehicle 1's
 * arrival was traced, and its task was closed after the trip had ended. */
function handedOver(target: Bundle, start: string): Bundle {
  dispatched(target, start, [
    {
      job: 1,
      eta: 5,
      offers: [
        { vehicle: 1, status: "cancelled" },
        { vehicle: 2, status: "completed" },
      ],
    },
  ]);
  const [first] = target.tasks;
  Object.assign(first!, {
    acceptedAt: minutesAfter(start, 2),
    arrivedPickupAt: minutesAfter(start, 3),
    startedAt: minutesAfter(start, 4),
    completedAt: minutesAfter(start, 90),
  });
  target.traces = target.traces.filter(
    (row) => !String(row.eventType).startsWith("driver."),
  );
  target.traces.push({
    traceId: `${target.order.orderId}-trace-arrived`,
    orderId: target.order.orderId,
    eventType: "driver.arrived_pickup",
    message: "driver.arrived_pickup",
    createdAt: minutesAfter(start, 3),
    details: { taskId: first!.taskId },
  });
  return target;
}

/** Two tasks whose assignment is gone: the latest task decides. */
function unassigned(target: Bundle, start: string, tasks: Json[]): Bundle {
  const { orderId } = target.order;
  target.tasks = tasks.map((task, index) => ({
    taskId: `${orderId}-task-${index}`,
    orderId,
    dispatchJobId: `${orderId}-job-0`,
    assignmentId: `${orderId}-gone-${index}`,
    status: "accepted",
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: null,
    ...task,
  }));
  target.traces = [
    {
      traceId: `${orderId}-trace-0`,
      orderId,
      eventType: "driver.arrived_pickup",
      message: "driver.arrived_pickup",
      createdAt: minutesAfter(start, 12),
      details: { taskId: `${orderId}-task-0` },
    },
  ];
  return target;
}

/** The trace events the reports calculate with, in alphabetical order. */
const CALCULATED_EVENTS = [
  "dispatch.redispatch_required",
  "driver.arrived_pickup",
  "driver.completed_trip",
  "driver.started_trip",
];

/** The report cases of this change, all around the Taipei day 2031-05-10. */
function reportCases(run: string) {
  const trip: Leg = {
    job: 1,
    eta: 6,
    offers: [{ vehicle: 1, status: "completed" }],
  };
  const id = (name: string) => `${run}-${name}`;
  const reopened = dispatched(
    bundle(id("reopened"), "2031-05-10T03:00:00.000Z"),
    "2031-05-10T03:00:00.000Z",
    [
      { job: 1, eta: null, offers: [] },
      { job: 9, eta: 12, offers: [{ vehicle: 2, status: "completed" }] },
    ],
  );
  // The event was written a minute after the arrival the task records.
  reopened.traces.find(
    (row) => row.eventType === "driver.arrived_pickup",
  )!.createdAt = "2031-05-10T03:19:00.000Z";
  const at = (name: string, createdAt: string, order: Json = {}) =>
    dispatched(
      bundle(id(name), createdAt, order),
      String(order.reservationWindowStart ?? createdAt),
      [trip],
    );
  return {
    // 00:30 in Taipei, still the 9th in UTC.
    afterTaipeiMidnight: complaint(
      at("after-taipei-midnight", "2031-05-09T16:30:00.000Z"),
      // Created long after the trip's month.
      "2031-06-20T03:00:00.000Z",
      "late_arrival",
    ),
    // The 10th in UTC, already the 11th in Taipei.
    nextTaipeiDay: at("next-taipei-day", "2031-05-10T16:30:00.000Z"),
    reservedForDay: at("reserved-for-day", "2031-04-20T02:00:00.000Z", {
      reservationWindowStart: "2031-05-10T10:00:00+08:00",
    }),
    reservedForLater: at("reserved-for-later", "2031-05-10T02:00:00.000Z", {
      reservationWindowStart: "2031-05-14T02:00:00.000Z",
    }),
    reopened,
    reassigned: dispatched(
      bundle(id("reassigned"), "2031-05-10T04:00:00.000Z"),
      "2031-05-10T04:00:00.000Z",
      [
        {
          job: 1,
          eta: 5,
          offers: [
            { vehicle: 1, status: "rejected" },
            { vehicle: 2, status: "completed" },
          ],
        },
      ],
    ),
    cancelled: dispatched(
      bundle(id("cancelled"), "2031-05-10T05:00:00.000Z", {
        status: "cancelled",
        cancelReason: "passenger_cancelled",
      }),
      "2031-05-10T05:00:00.000Z",
      [{ job: 1, eta: 7, offers: [{ vehicle: 1, status: "cancelled" }] }],
    ),
    handedOver: handedOver(
      bundle(id("handed-over"), "2031-05-10T06:00:00.000Z", {
        serviceBucket: "business_dispatch",
        businessDispatchSubtype: "airport_transfer",
      }),
      "2031-05-10T06:00:00.000Z",
    ),
    startedUnassigned: unassigned(
      bundle(id("started-unassigned"), "2031-05-10T07:00:00.000Z"),
      "2031-05-10T07:00:00.000Z",
      [
        {
          acceptedAt: "2031-05-10T07:02:00.000Z",
          startedAt: "2031-05-10T07:20:00.000Z",
        },
        { acceptedAt: "2031-05-10T07:10:00.000Z" },
      ],
    ),
    acceptedUnassigned: unassigned(
      bundle(id("accepted-unassigned"), "2031-05-10T08:00:00.000Z"),
      "2031-05-10T08:00:00.000Z",
      [
        { acceptedAt: "2031-05-10T08:10:00.000Z" },
        { acceptedAt: "2031-05-10T08:02:00.000Z" },
      ],
    ),
    // Times JavaScript and PostgreSQL both read, but not in the plain form.
    rfcTime: at("rfc-time", "2031-05-10T02:00:00.000Z", {
      reservationWindowStart: "Sat, 10 May 2031 03:00:00 GMT",
    }),
    midnight24: at("midnight-24", "2031-05-01T02:00:00.000Z", {
      reservationWindowStart: "2031-05-09T24:00:00Z",
    }),
    leapDay: at("leap-day", "2032-02-29T02:00:00.000Z"),
  };
}

const TABLES = {
  jobs: ["ops.phase1_dispatch_jobs", "dispatch_job_id", "dispatchJobId"],
  assignments: [
    "ops.phase1_dispatch_assignments",
    "assignment_id",
    "assignmentId",
  ],
  tasks: ["ops.phase1_driver_tasks", "task_id", "taskId"],
} as const;

async function insert(database: DatabaseService, bundles: readonly Bundle[]) {
  const run = (sql: string, records: readonly Json[]) =>
    database.query(sql, [JSON.stringify(records)]);
  // The row's own time columns stay valid when the record's time is not.
  const rowTime = "'2031-05-01T00:00:00Z'::timestamptz";
  await run(
    `INSERT INTO ops.phase1_owned_orders
       (order_id, order_no, status, order_source, service_bucket,
        dispatch_semantics, created_at, updated_at, record)
     SELECT r->>'orderId', r->>'orderNo', r->>'status', r->>'orderSource',
       r->>'serviceBucket', r->>'dispatchSemantics', ${rowTime}, ${rowTime}, r
     FROM jsonb_array_elements($1::jsonb) AS r`,
    bundles.map((item) => item.order),
  );
  for (const [collection, [table, column, key]] of Object.entries(TABLES)) {
    const links = {
      jobs: ["", ""],
      assignments: [
        "dispatch_job_id, task_id,",
        "r->>'dispatchJobId', r->>'taskId',",
      ],
      tasks: [
        "dispatch_job_id, assignment_id,",
        "r->>'dispatchJobId', r->>'assignmentId',",
      ],
    }[collection as keyof typeof TABLES];
    await run(
      `INSERT INTO ${table}
         (${column}, order_id, ${links[0]} status, created_at, updated_at, record)
       SELECT r->>'${key}', r->>'orderId', ${links[1]} r->>'status',
         ${rowTime}, ${rowTime}, r
       FROM jsonb_array_elements($1::jsonb) AS r`,
      bundles.flatMap((item) => item[collection as keyof typeof TABLES]),
    );
  }
  await run(
    `INSERT INTO ops.phase1_dispatch_trace_logs
       (trace_id, order_id, event_type, created_at, record)
     SELECT r->>'traceId', r->>'orderId', r->>'eventType',
       (r->>'createdAt')::timestamptz, r
     FROM jsonb_array_elements($1::jsonb) AS r`,
    bundles.flatMap((item) => item.traces),
  );
  await run(
    `INSERT INTO crm.phase1_complaint_cases
       (case_no, status, sla_due_at, created_at, updated_at, record)
     SELECT r->>'caseNo', r->>'status', (r->>'slaDueAt')::timestamptz,
       (r->>'createdAt')::timestamptz, (r->>'updatedAt')::timestamptz, r
     FROM jsonb_array_elements($1::jsonb) AS r`,
    bundles.flatMap((item) => item.complaints),
  );
}

/** The same service without a database: every record in full, no SQL. */
function inMemoryService(bundles: readonly Bundle[]) {
  const collect = (key: keyof Omit<Bundle, "order">) =>
    structuredClone(bundles.flatMap((item) => item[key]));
  return new ReportingService(
    {
      getReportingSnapshot: () => ({
        orders: structuredClone(bundles.map((item) => item.order)),
        dispatchJobs: collect("jobs"),
        dispatchAssignments: collect("assignments"),
        driverTasks: collect("tasks"),
        dispatchTraceLogs: collect("traces"),
      }),
    } as never,
    {
      listComplaintCases: () => collect("complaints"),
      getComplaintTimeline: () => [],
    } as never,
    registry as never,
  );
}

function databaseService(repository: ReportingRepository) {
  const unexpected = () => {
    throw new Error("the database runtime must not read process memory");
  };
  return new ReportingService(
    { getReportingSnapshot: unexpected } as never,
    {
      listComplaintCases: unexpected,
      getComplaintTimeline: unexpected,
    } as never,
    registry as never,
    undefined,
    repository,
  );
}

function orderListApi(repository: OwnedMobilityRepository) {
  const service = new OwnedMobilityService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    repository,
  );
  return {
    service,
    controller: new OwnedMobilityController(service, {} as never),
  };
}

const withoutClock = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (key, item: unknown) =>
      key === "generatedAt" || key === "complaintStatisticsAsOf"
        ? undefined
        : item,
    ),
  );

describe.skipIf(!process.env.DATABASE_URL)(
  "report and order list reads on the official PostgreSQL schema",
  () => {
    const database = new DatabaseService();
    afterAll(() => database.onModuleDestroy());

    /** Seeds stay invisible to other tests: everything is rolled back, and one
     * snapshot hides what other tests commit meanwhile. */
    async function withSeed(
      bundles: readonly Bundle[],
      run: () => Promise<void>,
    ) {
      const rollback = new Error("rollback");
      await database
        .withTransaction(async (client) => {
          await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
          await insert(database, bundles);
          await run();
          throw rollback;
        })
        .catch((error: unknown) => {
          if (error !== rollback) throw error;
        });
    }

    /** Rows PostgreSQL returned for stored records, per table. */
    function observeReads() {
      const reads: { table: string; records: Json[] }[] = [];
      const query = database.query.bind(database);
      const spy = vi
        .spyOn(database, "query")
        .mockImplementation(async (sql: string, values) => {
          const result = await query(sql, values);
          const table = /^\s*SELECT[^;]*?FROM\s+((?:ops|crm)\.[\w]+)/i.exec(
            sql,
          );
          if (table && result.rows.some((row) => "record" in row))
            reads.push({
              table: table[1]!,
              records: result.rows.map((row) => row.record as Json),
            });
          return result as never;
        });
      return { reads, stop: () => spy.mockRestore() };
    }

    it("gives every daily query the result the complete in-memory records give", async () => {
      const run = `brm-${randomUUID().slice(0, 8)}`;
      const cases = reportCases(run);
      const bundles = Object.values(cases);
      const orderId = String(cases.afterTaipeiMidnight.order.orderId);
      const queries: DailyDispatchRecordQuery[] = [
        { serviceDate: "2031-05-10" },
        { serviceDate: "2031-05-09" },
        { serviceDate: "2031-05-11" },
        { serviceDate: "2031-05-14" },
        { serviceDate: "2031-05-20" },
        { serviceDate: "2032-02-29" },
        { serviceDateFrom: "2031-05-11" },
        { serviceDateTo: "2031-05-10" },
        { serviceDateFrom: "2031-05-10", serviceDateTo: "2031-05-11" },
        { serviceDate: "2031-05-10", serviceDateFrom: "2031-05-11" },
        { orderId },
        { orderId, serviceDate: "2031-05-10" },
        { orderId, serviceDate: "2031-05-09" },
        { orderId: `${run}-unknown` },
        { serviceDate: "2031-05-10", orderSource: "tenant_portal" },
        { serviceDate: "2031-05-10", orderSource: "portal" },
        { serviceDate: "2031-05-10", serviceProductCode: "taxi_reservation" },
        { serviceDate: "2031-05-10", tenantId: "someone-else" },
        { serviceDate: "2031-05-10", partnerId: "someone-else" },
        { serviceDate: "2031-05-10", finalStatus: "cancelled" },
        // Bounds are compared as text; these are no calendar dates.
        { serviceDateFrom: "2031-05", serviceDateTo: "2031-05-10T00:00" },
        { serviceDateFrom: "2031-05-10T00:00" },
        { serviceDateTo: "zzz" },
        { serviceDate: "2031-02-30" },
        {},
      ];
      await withSeed(bundles, async () => {
        const reports = databaseService(new ReportingRepository(database));
        const seen = new Set<string>();
        for (const query of queries) {
          const label = JSON.stringify(query);
          const own = (records: readonly { orderId: string }[]) =>
            withoutClock(
              records.filter((record) => record.orderId.startsWith(run)),
            );
          const expected = own(
            (await inMemoryService(bundles).rebuildDailyDispatchRecords(query))
              .records,
          ) as { orderId: string }[];
          expected.forEach((record) => seen.add(record.orderId));
          expect(
            own((await reports.rebuildDailyDispatchRecords(query)).records),
            `rebuild ${label}`,
          ).toEqual(expected);
          expect(
            own(await reports.listDailyDispatchRecords(query)),
            `read ${label}`,
          ).toEqual(expected);
        }
        // No case is missing from the comparison itself.
        expect(seen.size).toBe(bundles.length);
      });
    });

    it("files each kind of order under its Taipei service day with its own trip facts", async () => {
      const run = `brm-${randomUUID().slice(0, 8)}`;
      const cases = reportCases(run);
      await withSeed(Object.values(cases), async () => {
        const reports = databaseService(new ReportingRepository(database));
        const day = async (serviceDate: string) =>
          new Map(
            (await reports.listDailyDispatchRecords({ serviceDate }))
              .filter((record) => record.orderId.startsWith(run))
              .map((record) => [record.orderId.slice(run.length + 1), record]),
          );
        const tenth = await day("2031-05-10");
        expect([...tenth.keys()].sort()).toEqual([
          "accepted-unassigned",
          "after-taipei-midnight",
          "cancelled",
          "handed-over",
          "midnight-24",
          "reassigned",
          "reopened",
          "reserved-for-day",
          "rfc-time",
          "started-unassigned",
        ]);
        expect(tenth.get("handed-over")).toMatchObject({
          serviceProductCode: "airport_transfer",
          finalDriverId: "brm-driver-2",
          arrivedPickupAt: null,
          tripStartedAt: "2031-05-10T06:14:00.000Z",
          tripCompletedAt: "2031-05-10T06:34:00.000Z",
        });
        expect(tenth.get("started-unassigned")).toMatchObject({
          tripStartedAt: "2031-05-10T07:20:00.000Z",
        });
        expect(tenth.get("accepted-unassigned")).toMatchObject({
          arrivedPickupAt: "2031-05-10T08:12:00.000Z",
        });
        expect(tenth.get("after-taipei-midnight")).toMatchObject({
          requestedAt: "2031-05-09T16:30:00.000Z",
          complaintCount: 1,
        });
        expect(tenth.get("reopened")).toMatchObject({
          firstDispatchAt: "2031-05-10T03:01:00.000Z",
          firstAssignedAt: "2031-05-10T03:10:00.000Z",
          etaSecondsAtAssignment: 720,
          finalPlateNo: "BRM-1002",
          arrivedPickupAt: "2031-05-10T03:18:00.000Z",
          redispatchCount: 1,
          tripCompletedAt: "2031-05-10T03:40:00.000Z",
        });
        expect(tenth.get("reassigned")).toMatchObject({
          firstAssignedAt: "2031-05-10T04:02:00.000Z",
          finalDriverId: "brm-driver-2",
          arrivedPickupAt: "2031-05-10T04:12:00.000Z",
          tripStartedAt: "2031-05-10T04:14:00.000Z",
          tripCompletedAt: "2031-05-10T04:34:00.000Z",
          redispatchCount: 0,
        });
        expect(tenth.get("cancelled")).toMatchObject({
          finalStatus: "cancelled",
          cancellationReason: "passenger_cancelled",
          finalPlateNo: "BRM-1001",
          tripCompletedAt: null,
        });
        expect([...(await day("2031-05-11")).keys()]).toEqual([
          "next-taipei-day",
        ]);
        expect([...(await day("2031-05-14")).keys()]).toEqual([
          "reserved-for-later",
        ]);
        expect((await day("2031-05-20")).size).toBe(0);
      });
    });

    it("reads only the queried day's orders, their own records and the four calculated events", async () => {
      const run = `brm-${randomUUID().slice(0, 8)}`;
      const cases = reportCases(run);
      const far = dispatched(
        complaint(
          bundle(`${run}-far`, "2031-08-01T02:00:00.000Z"),
          "2031-08-01T03:00:00.000Z",
          "other",
        ),
        "2031-08-01T02:00:00.000Z",
        [{ job: 1, eta: 5, offers: [{ vehicle: 1, status: "completed" }] }],
      );
      await withSeed([...Object.values(cases), far], async () => {
        const reports = databaseService(new ReportingRepository(database));
        const observed = observeReads();
        const read = async (query: DailyDispatchRecordQuery) => {
          observed.reads.length = 0;
          await reports.listDailyDispatchRecords(query);
          return observed.reads;
        };
        const ordersOf = (
          reads: { table: string; records: Json[] }[],
          suffix: string,
        ) =>
          reads
            .filter((entry) => entry.table.endsWith(suffix))
            .flatMap((entry) => entry.records)
            .map((record) => String(record.orderId ?? record.relatedOrderId))
            .filter((id) => id.startsWith(run))
            .map((id) => id.slice(run.length + 1));
        try {
          // The neighbouring days belong to the one-day margin.
          const tenth = await read({ serviceDate: "2031-05-10" });
          const inRange = [
            "accepted-unassigned",
            "after-taipei-midnight",
            "cancelled",
            "handed-over",
            "leap-day",
            "midnight-24",
            "next-taipei-day",
            "reassigned",
            "reopened",
            "reserved-for-day",
            "rfc-time",
            "started-unassigned",
          ];
          expect(ordersOf(tenth, "owned_orders").sort()).toEqual(inRange);
          for (const suffix of [
            "dispatch_jobs",
            "dispatch_assignments",
            "driver_tasks",
          ])
            expect(
              [...new Set(ordersOf(tenth, suffix))].sort(),
              suffix,
            ).toEqual(
              suffix === "driver_tasks"
                ? inRange
                : inRange.filter((name) => !name.endsWith("-unassigned")),
            );
          // The cancelled order has no trip and no redispatch event.
          expect([...new Set(ordersOf(tenth, "trace_logs"))].sort()).toEqual(
            inRange.filter((name) => name !== "cancelled"),
          );
          expect(ordersOf(tenth, "complaint_cases")).toEqual([
            "after-taipei-midnight",
          ]);
          const events = tenth
            .filter((entry) => entry.table.endsWith("trace_logs"))
            .flatMap((entry) => entry.records.map((row) => row.eventType));
          expect([...new Set(events)].sort()).toEqual(CALCULATED_EVENTS);

          const one = await read({ orderId: `${run}-far` });
          expect(one.flatMap((entry) => entry.records).length).toBeGreaterThan(
            5,
          );
          for (const { records } of one)
            for (const record of records)
              expect(record.orderId ?? record.relatedOrderId).toBe(
                `${run}-far`,
              );

          observed.reads.length = 0;
          await reports.previewSixMonthOperationsSummary({
            periodMonthFrom: "2031-01",
            periodMonthTo: "2031-06",
          });
          const monthly = observed.reads.filter((entry) =>
            entry.table.endsWith("trace_logs"),
          );
          expect(monthly).toHaveLength(1);
          expect(
            monthly[0]!.records.filter(
              (row) => !CALCULATED_EVENTS.includes(String(row.eventType)),
            ),
          ).toEqual([]);
        } finally {
          observed.stop();
        }
      });
    });

    it("never skips an order whose time PostgreSQL cannot place", async () => {
      const run = `brm-${randomUUID().slice(0, 8)}`;
      const odd = [
        "not a date",
        "",
        "2031-04-31T01:00:00Z",
        "2031-02-29",
        "2031-5-10",
        "2031-05-10 02:00:00",
        "2031-05-10t02:00:00z",
        "2031-05-10T02:00:00+15:00",
        "2031-05-10T02:00:60Z",
        " 2031-05-10T02:00:00Z",
        "+002031-05-10T02:00:00Z",
        "2031/05/10",
        "2028-02-29T02:00:00Z",
      ];
      const plain = [
        "2031-05-10",
        "2031-05-10T02:00Z",
        "2031-05-10T02:00:00",
        "2031-05-10T02:00:00.123456+08:00",
        "2031-05-10T23:59:59.999-14:00",
        "2031-05-31T23:00:00Z",
        "2031-04-30T00:00:00+14:00",
      ];
      const bundles = [...odd, ...plain].map((time, index) =>
        bundle(
          `${run}-${index < odd.length ? "odd" : "plain"}-${index}`,
          "2031-05-10T02:00:00Z",
          { reservationWindowStart: time },
        ),
      );
      // Only a missing time falls back to the creation time.
      const missing = bundle(`${run}-odd-missing`, "2031-05-10T02:00:00Z");
      delete missing.order.createdAt;
      await withSeed([...bundles, missing], async () => {
        const repository = new ReportingRepository(database);
        const selected = async (query: DailyDispatchRecordQuery) => {
          const ids: string[] = [];
          let after: string | null = null;
          do {
            const page = await repository.loadDailyDispatchRecordSourcePage(
              query,
              after,
            );
            ids.push(...page.source.orders.map((order) => order.orderId));
            after = page.nextAfterOrderId;
          } while (after !== null);
          return ids.filter((id) => id.startsWith(run)).sort();
        };
        const oddIds = [...bundles, missing]
          .map((item) => String(item.order.orderId))
          .filter((id) => id.includes("-odd-"))
          .sort();
        expect(await selected({ serviceDate: "2033-01-01" })).toEqual(oddIds);

        // Every order the report files under a day, or under its former UTC
        // day, is among the orders read for that day.
        const reader = inMemoryService(bundles);
        for (const serviceDate of [
          "2031-04-29",
          "2031-04-30",
          "2031-05-01",
          "2031-05-09",
          "2031-05-10",
          "2031-05-11",
          "2031-05-12",
          "2031-05-31",
          "2031-06-01",
        ]) {
          const needed = (
            await reader.rebuildDailyDispatchRecords({ serviceDate })
          ).records.map((record) => record.orderId);
          const formerDay = bundles
            .filter((item) =>
              String(item.order.reservationWindowStart).startsWith(serviceDate),
            )
            .map((item) => String(item.order.orderId));
          for (const query of [
            { serviceDate },
            { serviceDateFrom: serviceDate },
            { serviceDateTo: serviceDate },
            { serviceDateFrom: serviceDate, serviceDateTo: serviceDate },
          ])
            expect(await selected(query), JSON.stringify(query)).toEqual(
              expect.arrayContaining([...needed, ...formerDay]),
            );
        }
      });
    });

    it("reads a table's stored rows only for orders with a row in range, and still merges rows filed under two days", async () => {
      const run = `brm-${randomUUID().slice(0, 8)}`;
      const cases = reportCases(run);
      await withSeed(Object.values(cases), async () => {
        const repository = new ReportingRepository(database);
        const reports = databaseService(repository);
        await reports.rebuildDailyDispatchRecords({
          serviceDateFrom: "2031-05-01",
          serviceDateTo: "2031-05-31",
        });
        const twice = String(cases.reopened.order.orderId);
        const former = String(cases.nextTaipeiDay.order.orderId);
        // One order has a second, older row under a wrong day; another is
        // stored only under its former UTC day.
        await database.query(
          `INSERT INTO reporting.dispatch_daily_records
           SELECT (jsonb_populate_record(d, '{"service_date":"2031-05-02","generated_at":"2020-01-01T00:00:00Z"}')).*
           FROM reporting.dispatch_daily_records d WHERE order_id = $1`,
          [twice],
        );
        await database.query(
          "UPDATE reporting.dispatch_daily_records SET service_date = '2031-05-10' WHERE order_id = $1",
          [former],
        );
        const query = vi.spyOn(database, "query");
        const names = async (serviceDate: string) =>
          (await repository.listDailyDispatchRecords({ serviceDate }))
            .filter((record) => record.orderId.startsWith(run))
            .map((record) => record.orderId.slice(run.length + 1))
            .sort();
        const rowsRead = async () =>
          ((await query.mock.results[0]!.value) as { rows: Json[] }).rows
            .map((row) => String(row.order_id))
            .filter((id) => id.startsWith(run));
        try {
          expect(await names("2031-05-14")).toEqual(["reserved-for-later"]);
          expect(await rowsRead()).toEqual([`${run}-reserved-for-later`]);
          query.mockClear();
          // The wrong day finds both rows of the order and corrects them.
          expect(await names("2031-05-02")).toEqual([]);
          expect(await rowsRead()).toEqual([twice, twice]);
        } finally {
          query.mockRestore();
        }
        const days = async (orderId: string) =>
          (
            await database.query<{ day: string }>(
              "SELECT service_date::text AS day FROM reporting.dispatch_daily_records WHERE order_id = $1",
              [orderId],
            )
          ).rows.map((row) => row.day);
        expect(await days(twice)).toEqual(["2031-05-10"]);
        expect(await names("2031-05-11")).toEqual(["next-taipei-day"]);
        expect(await days(former)).toEqual(["2031-05-11"]);
      });
    });

    it("gives both monthly reports the figures the complete in-memory records give", async () => {
      const run = `brm-${randomUUID().slice(0, 8)}`;
      const cases = reportCases(run);
      const { order, complaints } = cases.afterTaipeiMidnight;
      order.referralPassengerLifecycle = {
        rating: { complaintCaseNo: complaints[0]!.caseNo },
      };
      const bundles = Object.values(cases);
      await withSeed(bundles, async () => {
        const repository = new ReportingRepository(database);
        const stored = databaseService(repository);
        const memory = inMemoryService(bundles);
        for (const [from, to] of [
          ["2031-01", "2031-06"],
          ["2031-06", "2031-11"],
        ]) {
          const query = {
            periodMonthFrom: from!,
            periodMonthTo: to!,
            businessArea: NORTH,
          };
          const expected = withoutClock(
            await memory.previewSixMonthOperationsSummary(query),
          );
          expect((expected as unknown[]).length).toBeGreaterThan(0);
          expect(
            withoutClock(await stored.previewSixMonthOperationsSummary(query)),
          ).toEqual(expected);
        }
        const year = {
          periodMonthFrom: "2031-01",
          periodMonthTo: "2031-12",
          businessArea: NORTH,
        };
        const statistics = await stored.previewComplaintMonthlyStatistics(year);
        expect(withoutClock(statistics)).toEqual(
          withoutClock(await memory.previewComplaintMonthlyStatistics(year)),
        );
        expect(
          statistics.reduce((sum, item) => sum + item.complaintCount, 0),
        ).toBe(1);

        // Without the rating tables the link on the order itself decides.
        vi.spyOn(
          repository,
          "loadComplaintStatisticsSource",
        ).mockRejectedValueOnce(new Error("rating tables unavailable"));
        expect(
          withoutClock(await stored.previewComplaintMonthlyStatistics(year)),
        ).toEqual(withoutClock(statistics));
        expect(
          statistics
            .flatMap((item) => item.drilldown!.complaintMonthlyStatistics)
            .reduce((sum, month) => sum + month.lowRatingAuto!.createdCount, 0),
        ).toBe(1);
      });
    });

    it("computes an unfiltered report and writes the complete order list from small batches without losing or repeating an order", async () => {
      const run = `brm-${randomUUID().slice(0, 8)}`;
      const count = DAILY_DISPATCH_SOURCE_PAGE_SIZE * 2 + 1;
      const bundles = Array.from({ length: count }, (_, index) =>
        bundle(
          `${run}-${String(index).padStart(4, "0")}`,
          minutesAfter("2031-05-01T00:00:00.000Z", (index * 37) % 9000),
          index % 5 === 0
            ? { status: "cancelled", notes: '含有 "引號"、\\ 與 ]} 的備註' }
            : {},
        ),
      );
      await withSeed(bundles, async () => {
        const observed = observeReads();
        try {
          const { records } = await databaseService(
            new ReportingRepository(database),
          ).rebuildDailyDispatchRecords({
            serviceDateFrom: "2031-04-01",
          });
          const own = records.filter((row) => row.orderId.startsWith(run));
          expect(own).toHaveLength(count);
          expect(withoutClock(own)).toEqual(
            withoutClock(
              (await inMemoryService(bundles).rebuildDailyDispatchRecords({}))
                .records,
            ),
          );
          const pages = observed.reads
            .filter((entry) => entry.table === "ops.phase1_owned_orders")
            .map((entry) => entry.records.length);
          expect(pages.length).toBeGreaterThan(2);
          expect(Math.max(...pages)).toBeLessThanOrEqual(
            DAILY_DISPATCH_SOURCE_PAGE_SIZE,
          );
        } finally {
          observed.stop();
        }

        const { controller, service } = orderListApi(
          new OwnedMobilityRepository(database),
        );
        // One closed order from long ago: only `recentDays` may leave it out.
        await database.query(
          `UPDATE ops.phase1_owned_orders SET created_at = '2020-01-01'
           WHERE order_id = $1`,
          [`${run}-0000`],
        );
        for (const recentDays of [undefined, "1"]) {
          const window =
            recentDays === undefined
              ? undefined
              : { createdSince: new Date(Date.now() - 86_400_000) };
          const reply = await controller.listOrders("req-brm", recentDays);
          const body = await text(reply.getStream());
          const { meta } = JSON.parse(body) as { meta: Json };
          expect(meta.request_id).toBe("req-brm");
          const items = await service.listOrdersForRead(undefined, window);
          expect(
            items.filter((order) => order.orderId.startsWith(run)),
          ).toHaveLength(recentDays === undefined ? count : count - 1);
          // Byte for byte what the ordinary JSON reply would carry.
          expect(
            body === JSON.stringify({ data: deepToSnakeCase({ items }), meta }),
          ).toBe(true);
          expect(reply.getHeaders()).toMatchObject({
            type: "application/json; charset=utf-8",
            length: Buffer.byteLength(body),
          });
        }
      });
    });
  },
);

describe("GET /api/orders reply", () => {
  const order = bundle("order-1", "2031-05-10T02:00:00.000Z").order;

  function fakeDatabase(answer: (sql: string) => unknown) {
    const log: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        log.push(sql.trim().split(/\s+/).slice(0, 2).join(" "));
        const rows = answer(sql);
        return { rows: Array.isArray(rows) ? rows : [] };
      }),
      release: vi.fn(() => log.push("release")),
    };
    return {
      log,
      repository: new OwnedMobilityRepository({
        isEnabled: () => true,
        connect: async () => client,
      } as never),
    };
  }
  const full = Array.from({ length: 20 }, (_, index) => ({
    record: { ...order, orderId: `order-${index}` },
  }));

  it("passes through the global snake_case interceptor unchanged and is valid JSON without any order", async () => {
    const { controller } = orderListApi(fakeDatabase(() => []).repository);
    const reply = await controller.listOrders("req-1");
    expect(reply).toBeInstanceOf(StreamableFile);
    expect(
      await lastValueFrom(
        new SnakeCaseInterceptor().intercept({} as never, {
          handle: () => of(reply),
        }),
      ),
    ).toBe(reply);
    expect(JSON.parse(await text(reply.getStream()))).toEqual({
      data: { items: [] },
      meta: { request_id: "req-1", timestamp: expect.any(String) },
    });
  });

  it("answers from process memory without a database", async () => {
    const { controller, service } = orderListApi({
      isEnabled: () => false,
    } as never);
    (service as unknown as { orders: OwnedOrderRecord[] }).orders = [
      order as unknown as OwnedOrderRecord,
    ];
    const body = JSON.parse(
      await text((await controller.listOrders()).getStream()),
    ) as { data: { items: Json[] }; meta: Json };
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0]).toMatchObject({
      order_id: "order-1",
      compliance_gates: expect.any(Array),
    });
    expect(body.meta.request_id).toEqual(expect.any(String));
  });

  it("fails as an ordinary error, and returns the connection, when a later batch cannot be read", async () => {
    let fetches = 0;
    const lost = new Error("connection lost");
    const { log, repository } = fakeDatabase((sql) => {
      if (!sql.startsWith("FETCH")) return [];
      if (++fetches === 2) throw lost;
      return structuredClone(full);
    });
    await expect(orderListApi(repository).controller.listOrders()).rejects.toBe(
      lost,
    );
    expect(log).toEqual([
      "BEGIN",
      "DECLARE owned_order_list",
      "FETCH 20",
      "FETCH 20",
      "ROLLBACK",
      "release",
    ]);
  });

  it("holds no more than one small batch, and closes the cursor when the reader stops", async () => {
    const batches: { record: Json }[][] = [];
    const { log, repository } = fakeDatabase((sql) => {
      if (!sql.startsWith("FETCH")) return [];
      batches.push(structuredClone(full));
      return batches.at(-1);
    });
    let read = 0;
    for await (const order of repository.streamOrdersForRead()) {
      expect(order.orderId).toBe(`order-${read % full.length}`);
      read += 1;
      // An order already handed over is no longer kept by the batch.
      expect(batches.at(-1)).toHaveLength(
        (full.length - (read % full.length)) % full.length,
      );
      if (read === full.length + 1) break;
    }
    expect(batches).toHaveLength(2);
    expect(log.slice(-3)).toEqual(["FETCH 20", "ROLLBACK", "release"]);
  });

  it("rejects an invalid recentDays before reading anything", async () => {
    const { log, repository } = fakeDatabase(() => []);
    await expect(
      orderListApi(repository).controller.listOrders(undefined, "0"),
    ).rejects.toMatchObject({ code: "RECENT_DAYS_INVALID" });
    expect(log).toEqual([]);
  });
});

describe("API image start command", () => {
  it("limits the heap of the 512 MiB service, in the image's command only", () => {
    const dockerfile = readFileSync(
      new URL("../../../apps/api/Dockerfile", import.meta.url),
      "utf8",
    );
    // Docker runs the last CMD of the last stage; an ENTRYPOINT would wrap it.
    const lastStage = dockerfile.split(/^FROM /m).at(-1)!;
    expect(lastStage).toMatch(/ AS runtime\n/);
    expect(lastStage.match(/^[ \t]*(CMD|ENTRYPOINT)\b.*$/gim)).toEqual([
      'CMD ["node", "--max-old-space-size=256", "dist/main.js"]',
    ]);
    expect(dockerfile).not.toContain("NODE_OPTIONS");
  });
});
