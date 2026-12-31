import { describe, expect, it, vi } from "vitest";

import { ReportingService } from "../../src/modules/reporting/reporting.service";

function createOrder(overrides: Record<string, unknown> = {}) {
  return {
    orderId: "order-report-001",
    orderNo: "O-REPORT-001",
    orderSource: "phone",
    tenantId: "tenant-001",
    partnerId: "partner-001",
    businessDispatchSubtype: "airport_transfer",
    serviceBucket: "airport_transfer",
    createdAt: "2026-06-20T01:00:00.000Z",
    updatedAt: "2026-06-20T01:40:00.000Z",
    reservationWindowStart: "2026-06-20T01:30:00.000Z",
    pickup: { address: "Taipei Main Station" },
    dropoff: { address: "Songshan Airport" },
    status: "completed",
    cancelReason: null,
    ...overrides,
  };
}

function createSource(overrides: Record<string, unknown> = {}) {
  const order = createOrder(overrides.order as Record<string, unknown>);
  const assignmentId = "assignment-report-001";
  const taskId = "task-report-001";

  return {
    orders: [order],
    dispatchJobs: [
      {
        dispatchJobId: "job-report-001",
        orderId: order.orderId,
        status: "assigned",
        mode: "auto",
        latestEtaMinutes: 9 as number | null,
        createdAt: "2026-06-20T01:01:00.000Z",
        updatedAt: "2026-06-20T01:02:00.000Z",
      },
    ],
    dispatchAssignments: [
      {
        assignmentId,
        dispatchJobId: "job-report-001",
        orderId: order.orderId,
        taskId,
        vehicleId: "vehicle-001",
        driverId: "driver-001",
        assignmentType: "metered",
        status: "completed",
        acceptedAt: "2026-06-20T01:03:00.000Z",
        rejectedAt: null,
        rejectReasonCode: null,
        createdAt: "2026-06-20T01:02:00.000Z",
        updatedAt: "2026-06-20T01:40:00.000Z",
      },
    ],
    driverTasks: [
      {
        taskId,
        orderId: order.orderId,
        dispatchJobId: "job-report-001",
        assignmentId,
        driverId: "driver-001",
        vehicleId: "vehicle-001",
        sourcePlatform: null,
        routeProvided: false,
        waypoints: [],
        status: "completed",
        acceptedAt: "2026-06-20T01:03:00.000Z",
        departedAt: "2026-06-20T01:05:00.000Z",
        arrivedPickupAt: "2026-06-20T01:12:00.000Z",
        startedAt: "2026-06-20T01:15:00.000Z",
        completedAt: "2026-06-20T01:40:00.000Z",
        actualDistanceKm: 12.4,
        actualDurationSec: 1500,
        fare: null,
        proof: null,
      },
    ],
    dispatchTraceLogs: [
      {
        traceId: "trace-assigned-001",
        orderId: order.orderId,
        eventType: "dispatch.assigned",
        message: "assigned",
        createdAt: "2026-06-20T01:02:00.000Z",
        details: { taskId, assignmentId },
      },
      {
        traceId: "trace-started-001",
        orderId: order.orderId,
        eventType: "driver.started_trip",
        message: "started",
        createdAt: "2026-06-20T01:15:00.000Z",
        details: { taskId },
      },
      {
        traceId: "trace-completed-001",
        orderId: order.orderId,
        eventType: "driver.completed_trip",
        message: "completed",
        createdAt: "2026-06-20T01:40:00.000Z",
        details: { taskId },
      },
      ...((overrides.dispatchTraceLogs as unknown[]) ?? []),
    ],
    complaintCases: [
      {
        caseNo: "CMP-001",
        caseSource: "ops_console",
        relatedOrderId: order.orderId,
        relatedCallId: null,
        relatedIncidentId: null,
        category: "late_arrival",
        severity: "normal",
        description: "Late pickup",
        assigneeId: null,
        status: "new",
        slaDueAt: "2026-06-21T00:00:00.000Z",
        slaBreach: false,
        reopenCount: 0,
        resolutionCode: null,
        closingNote: null,
        createdAt: "2026-06-20T02:00:00.000Z",
        updatedAt: "2026-06-20T02:00:00.000Z",
      },
    ],
  };
}

function createService(sourceOverrides: Record<string, unknown> = {}) {
  const source = createSource(sourceOverrides);
  const loadDailyDispatchRecordSource = vi.fn(async () => source);
  const reportingRepository = {
    isEnabled: vi.fn(() => true),
    listDailyDispatchRecords: vi.fn(async () => []),
    listDispatchableSupplySnapshots: vi.fn(async () => []),
    listMonthlyOperationsSummaries: vi.fn(async () => []),
    upsertDailyDispatchRecords: vi.fn(async () => undefined),
    upsertDispatchableSupplySnapshots: vi.fn(async () => undefined),
    upsertMonthlyOperationsSummaries: vi.fn(async () => undefined),
    loadDailyDispatchRecordSource,
    // The daily report reads its source page by page; here all orders fit one.
    loadDailyDispatchRecordSourcePage: vi.fn(async () => ({
      source: await loadDailyDispatchRecordSource(),
      nextAfterOrderId: null,
    })),
    reportPersistenceFailure: vi.fn(),
  };
  const ownedMobilityService = {
    getReportingSnapshot: vi.fn(() => {
      throw new Error("unexpected fallback to snapshot path");
    }),
  };
  const complaintService = {
    listComplaintCases: vi.fn(() => []),
  };
  const regulatoryRegistryService = {
    listVehicles: vi.fn(() => [
      {
        vehicleId: "vehicle-001",
        plateNo: "ABC-1001",
        operatingArea: "taipei",
        supportedServiceBuckets: ["standard_taxi"],
        supplyLifecycle: {
          dispatch: { eligible: true },
        },
      },
    ]),
    listDrivers: vi.fn(() => [
      {
        driverId: "driver-001",
        dispatchEligible: true,
        supportedServiceBuckets: ["standard_taxi"],
      },
    ]),
    listSupplyPairs: vi.fn(() => [
      {
        vehicleId: "vehicle-001",
        driverId: "driver-001",
      },
    ]),
    listLatestDriverLocations: vi.fn(() => [
      {
        driverId: "driver-001",
        lat: 25.0,
        lng: 121.5,
        accuracyM: 30,
        recordedAt: "2026-06-20T01:04:30.000Z",
        updatedAt: "2026-06-20T01:04:35.000Z",
      },
    ]),
  };
  const vehicleEligibilityService = {
    listActiveServiceProducts: vi.fn(() => [
      {
        serviceProduct: "taxi_realtime",
        serviceBucket: "standard_taxi",
        timing: "realtime",
      },
    ]),
    isVehicleEligibleForExactServiceProduct: vi.fn(() => true),
  };

  return {
    service: new ReportingService(
      ownedMobilityService as never,
      complaintService as never,
      regulatoryRegistryService as never,
      vehicleEligibilityService as never,
      reportingRepository as never,
    ),
    reportingRepository,
    regulatoryRegistryService,
    vehicleEligibilityService,
  };
}

describe("ReportingService", () => {
  it.each([
    { caseName: "measured zero", etaMinutes: 0, expectedSeconds: 0 },
    { caseName: "positive ETA", etaMinutes: 5, expectedSeconds: 300 },
    { caseName: "unknown ETA", etaMinutes: null, expectedSeconds: null },
    {
      caseName: "no dispatch or assignment",
      etaMinutes: null,
      expectedSeconds: null,
      noDispatch: true,
    },
  ])(
    "keeps $caseName in the daily rebuild and readback",
    async ({ etaMinutes, expectedSeconds, noDispatch }) => {
      // Repository is only the external persistence boundary; the public service
      // still loads canonical dispatch/assignment data and builds the real row.
      const source = createSource();
      if (noDispatch) {
        source.dispatchJobs.splice(0);
        source.dispatchAssignments.splice(0);
        source.driverTasks.splice(0);
        source.dispatchTraceLogs.splice(0);
      } else {
        source.dispatchJobs[0]!.latestEtaMinutes = etaMinutes;
      }
      const { service, reportingRepository } = createService();
      reportingRepository.loadDailyDispatchRecordSource.mockResolvedValue(
        source,
      );
      const query = { serviceDate: "2026-06-20" };

      const rebuilt = await service.rebuildDailyDispatchRecords(query);
      expect(rebuilt.rebuiltCount).toBe(1);
      expect(rebuilt.records[0]).toMatchObject({
        orderId: "order-report-001",
        finalStatus: "completed",
        firstDispatchAt: noDispatch ? null : "2026-06-20T01:01:00.000Z",
        firstAssignedAt: noDispatch ? null : "2026-06-20T01:02:00.000Z",
        etaSecondsAtAssignment: expectedSeconds,
      });
      expect(
        reportingRepository.upsertDailyDispatchRecords,
      ).toHaveBeenCalledWith([
        expect.objectContaining({ etaSecondsAtAssignment: expectedSeconds }),
      ]);
      reportingRepository.listDailyDispatchRecords.mockResolvedValueOnce(
        rebuilt.records,
      );
      const [readback] = await service.listDailyDispatchRecords(query);
      expect(readback?.etaSecondsAtAssignment).toBe(expectedSeconds);
    },
  );

  describe("assignment ETA when an order has more than one dispatch job", () => {
    const FIRST_JOB = "job-first";
    const SECOND_JOB = "job-second";
    const FIRST_DISPATCH_AT = "2026-06-20T01:01:00.000Z";
    const FIRST_JOB_ASSIGNED_AT = "2026-06-20T01:02:00.000Z";
    const SECOND_DISPATCH_AT = "2026-06-20T01:06:00.000Z";
    const SECOND_JOB_ASSIGNED_AT = "2026-06-20T01:07:00.000Z";
    const ARRIVED_AT = "2026-06-20T01:17:00.000Z";

    const buildSource = (scenario: {
      firstJobEta: number | null;
      secondJobEta?: number | null;
      assignedJobs: string[];
    }) => {
      const source = createSource({
        order: { dispatchSemantics: "realtime", reservationWindowStart: null },
      });
      const [job] = source.dispatchJobs;
      const [assignment] = source.dispatchAssignments;
      const [task] = source.driverTasks;
      const completed = scenario.assignedJobs.length > 0;
      const redispatched = scenario.assignedJobs.length > 1;

      source.orders[0]!.status = completed ? "completed" : "cancelled";
      // Newest first, as both the repository and the in-memory snapshot return.
      source.dispatchJobs = [
        ...(scenario.secondJobEta === undefined
          ? []
          : [
              {
                ...job!,
                dispatchJobId: SECOND_JOB,
                latestEtaMinutes: scenario.secondJobEta,
                createdAt: SECOND_DISPATCH_AT,
                updatedAt: SECOND_JOB_ASSIGNED_AT,
              },
            ]),
        {
          ...job!,
          dispatchJobId: FIRST_JOB,
          status: scenario.firstJobEta === null ? "failed" : "closed",
          latestEtaMinutes: scenario.firstJobEta,
          createdAt: FIRST_DISPATCH_AT,
          updatedAt: FIRST_DISPATCH_AT,
        },
      ];
      source.dispatchAssignments = scenario.assignedJobs
        .map((dispatchJobId, index) => {
          const isFinal = index === scenario.assignedJobs.length - 1;
          const onFirstJob = dispatchJobId === FIRST_JOB;
          return {
            ...assignment!,
            assignmentId: `assignment-${dispatchJobId}`,
            dispatchJobId,
            taskId: `task-${dispatchJobId}`,
            driverId: onFirstJob ? "driver-first" : "driver-second",
            vehicleId: onFirstJob ? "vehicle-first" : "vehicle-second",
            status: isFinal ? "completed" : "cancelled",
            createdAt: onFirstJob
              ? FIRST_JOB_ASSIGNED_AT
              : SECOND_JOB_ASSIGNED_AT,
            updatedAt: isFinal
              ? "2026-06-20T01:40:00.000Z"
              : SECOND_DISPATCH_AT,
          };
        })
        .reverse();
      source.driverTasks = source.dispatchAssignments
        .slice(0, 1)
        .map((final) => ({
          ...task!,
          taskId: final.taskId,
          dispatchJobId: final.dispatchJobId,
          assignmentId: final.assignmentId,
          driverId: final.driverId,
          vehicleId: final.vehicleId,
          arrivedPickupAt: ARRIVED_AT,
        }));
      const finalTaskId = source.driverTasks[0]?.taskId;
      source.dispatchTraceLogs = [
        ...(redispatched
          ? [
              {
                traceId: "trace-redispatch",
                orderId: "order-report-001",
                eventType: "dispatch.redispatch_required",
                message: "redispatch",
                createdAt: SECOND_DISPATCH_AT,
                details: {},
              },
            ]
          : []),
        ...(finalTaskId
          ? [
              {
                traceId: "trace-arrived",
                orderId: "order-report-001",
                eventType: "driver.arrived_pickup",
                message: "arrived",
                createdAt: ARRIVED_AT,
                details: { taskId: finalTaskId },
              },
            ]
          : []),
      ];
      return source;
    };

    // `punctuality` is what the operations summary derives from the same ETA:
    // the reference time is the first assignment plus its ETA, late after five
    // minutes. Each value differs from what the other job's ETA would give.
    it.each([
      {
        caseName: "no supply, then reopened and assigned",
        scenario: {
          firstJobEta: null,
          secondJobEta: 7,
          assignedJobs: [SECOND_JOB],
        },
        expectedSeconds: 420,
        firstAssignedAt: SECOND_JOB_ASSIGNED_AT,
        finalDriverId: "driver-second",
        finalVehicleId: "vehicle-second",
        punctuality: "onTime",
      },
      {
        caseName: "first job has an ETA, no assignment",
        scenario: {
          firstJobEta: 1,
          secondJobEta: 7,
          assignedJobs: [SECOND_JOB],
        },
        expectedSeconds: 420,
        firstAssignedAt: SECOND_JOB_ASSIGNED_AT,
        finalDriverId: "driver-second",
        finalVehicleId: "vehicle-second",
        punctuality: "onTime",
      },
      {
        caseName: "first assignment, then reassigned",
        scenario: {
          firstJobEta: 12,
          secondJobEta: 3,
          assignedJobs: [FIRST_JOB, SECOND_JOB],
        },
        expectedSeconds: 720,
        firstAssignedAt: FIRST_JOB_ASSIGNED_AT,
        finalDriverId: "driver-second",
        finalVehicleId: "vehicle-second",
        redispatchCount: 1,
        punctuality: "onTime",
      },
      {
        caseName: "dispatched with an ETA, never assigned",
        scenario: { firstJobEta: 12, secondJobEta: 7, assignedJobs: [] },
        expectedSeconds: null,
        firstAssignedAt: null,
        finalDriverId: null,
        finalVehicleId: null,
        punctuality: null,
      },
      {
        caseName: "assigned job measured zero minutes",
        scenario: {
          firstJobEta: null,
          secondJobEta: 0,
          assignedJobs: [SECOND_JOB],
        },
        expectedSeconds: 0,
        firstAssignedAt: SECOND_JOB_ASSIGNED_AT,
        finalDriverId: "driver-second",
        finalVehicleId: "vehicle-second",
        punctuality: "late",
      },
      {
        caseName: "assigned job without an ETA",
        scenario: {
          firstJobEta: 1,
          secondJobEta: null,
          assignedJobs: [SECOND_JOB],
        },
        expectedSeconds: null,
        firstAssignedAt: SECOND_JOB_ASSIGNED_AT,
        finalDriverId: "driver-second",
        finalVehicleId: "vehicle-second",
        punctuality: "unknown",
      },
      {
        caseName: "assigned job missing from the source",
        scenario: { firstJobEta: 1, assignedJobs: [SECOND_JOB] },
        expectedSeconds: null,
        firstAssignedAt: SECOND_JOB_ASSIGNED_AT,
        finalDriverId: "driver-second",
        finalVehicleId: "vehicle-second",
        punctuality: "unknown",
      },
    ])(
      "$caseName",
      async ({
        scenario,
        expectedSeconds,
        firstAssignedAt,
        finalDriverId,
        finalVehicleId,
        redispatchCount = 0,
        punctuality,
      }) => {
        const { service, reportingRepository } = createService();
        reportingRepository.loadDailyDispatchRecordSource.mockImplementation(
          async () => buildSource(scenario) as never,
        );

        const { records } = await service.rebuildDailyDispatchRecords({
          serviceDate: "2026-06-20",
        });
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
          firstDispatchAt: FIRST_DISPATCH_AT,
          firstAssignedAt,
          etaSecondsAtAssignment: expectedSeconds,
          finalDriverId,
          finalVehicleId,
          redispatchCount,
        });

        // The operations summary builds the record through its own caller.
        (
          reportingRepository as Record<string, unknown>
        ).replaceMonthlyOperationsSummaries = vi.fn(async () => undefined);
        const [summary] = await service.previewSixMonthOperationsSummary({
          periodMonthFrom: "2026-05",
          periodMonthTo: "2026-10",
        });
        expect({
          onTime: summary!.onTimeTripCount,
          late: summary!.lateTripCount,
          noShow: summary!.noShowTripCount,
          unknown: summary!.punctualityUnknownTripCount,
        }).toEqual({
          onTime: 0,
          late: 0,
          noShow: 0,
          unknown: 0,
          ...(punctuality ? { [punctuality]: 1 } : {}),
        });
      },
    );
  });

  it("starts the production snapshot scheduler unless it is explicitly disabled", () => {
    const original = process.env.REPORTING_SNAPSHOT_SCHEDULER_ENABLED;
    delete process.env.REPORTING_SNAPSHOT_SCHEDULER_ENABLED;
    try {
      const { service } = createService();
      const startScheduler = vi.spyOn(
        service as unknown as {
          startDispatchableSupplySnapshotScheduler: () => void;
        },
        "startDispatchableSupplySnapshotScheduler",
      );

      service.onModuleInit();

      expect(startScheduler).toHaveBeenCalledOnce();
      service.onModuleDestroy();
    } finally {
      if (original === undefined) {
        delete process.env.REPORTING_SNAPSHOT_SCHEDULER_ENABLED;
      } else {
        process.env.REPORTING_SNAPSHOT_SCHEDULER_ENABLED = original;
      }
    }
  });

  it("does not start the background snapshot scheduler in a hermetic run", () => {
    const original = process.env.REPORTING_SNAPSHOT_SCHEDULER_ENABLED;
    process.env.REPORTING_SNAPSHOT_SCHEDULER_ENABLED = "false";
    try {
      const { service } = createService();
      const startScheduler = vi.spyOn(
        service as unknown as {
          startDispatchableSupplySnapshotScheduler: () => void;
        },
        "startDispatchableSupplySnapshotScheduler",
      );

      service.onModuleInit();

      expect(startScheduler).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) {
        delete process.env.REPORTING_SNAPSHOT_SCHEDULER_ENABLED;
      } else {
        process.env.REPORTING_SNAPSHOT_SCHEDULER_ENABLED = original;
      }
    }
  });

  it("returns rebuilt records when repository storage is enabled but the report table is empty", async () => {
    const { service, reportingRepository } = createService();

    const records = await service.listDailyDispatchRecords({
      serviceDate: "2026-06-20",
    });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      orderId: "order-report-001",
      finalPlateNo: "ABC-1001",
      complaintCount: 1,
      arrivedPickupAt: null,
      tripStartedAt: "2026-06-20T01:15:00.000Z",
      tripCompletedAt: "2026-06-20T01:40:00.000Z",
    });
    expect(
      reportingRepository.upsertDailyDispatchRecords,
    ).toHaveBeenCalledTimes(1);
  });

  it("rebuilds the queried range on read even when the durable table already holds rows for that day", async () => {
    // The table was first filled before order-report-001 finished: only an
    // earlier cancelled order was persisted for 2026-06-20. Serving those
    // rows as-is froze the day and hid the later completed trip.
    const { service, reportingRepository } = createService();
    reportingRepository.listDailyDispatchRecords.mockResolvedValueOnce([
      {
        serviceDate: "2026-06-20",
        orderId: "order-report-earlier-cancelled",
        orderNo: "O-EARLIER",
        finalStatus: "cancelled",
        requestedAt: "2026-06-20T00:30:00.000Z",
        reservationTime: "2026-06-20T00:30:00.000Z",
        generatedAt: "2026-06-20T00:45:00.000Z",
      },
    ] as never);

    const records = await service.listDailyDispatchRecords({
      serviceDate: "2026-06-20",
    });

    expect(records.map((record) => record.orderId)).toContain(
      "order-report-001",
    );
    expect(
      records.find((record) => record.orderId === "order-report-001"),
    ).toMatchObject({
      finalStatus: "completed",
      tripCompletedAt: "2026-06-20T01:40:00.000Z",
    });
    expect(
      reportingRepository.loadDailyDispatchRecordSourcePage,
    ).toHaveBeenCalledExactlyOnceWith({ serviceDate: "2026-06-20" }, null);
    expect(reportingRepository.upsertDailyDispatchRecords).toHaveBeenCalledWith(
      [expect.objectContaining({ orderId: "order-report-001" })],
    );
  });

  it("does not rewrite or re-stamp rows whose content is unchanged on read", async () => {
    const { service, reportingRepository } = createService();
    const query = { serviceDate: "2026-06-20" };
    const [built] = (await service.rebuildDailyDispatchRecords(query)).records;
    reportingRepository.upsertDailyDispatchRecords.mockClear();
    reportingRepository.listDailyDispatchRecords.mockResolvedValueOnce([
      { ...built!, generatedAt: "2026-06-20T03:00:00.000Z" },
    ] as never);

    const records = await service.listDailyDispatchRecords(query);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      orderId: "order-report-001",
      generatedAt: "2026-06-20T03:00:00.000Z",
    });
    expect(reportingRepository.upsertDailyDispatchRecords).toHaveBeenCalledWith(
      [],
    );
  });

  it("keeps arrivedPickupAt null when no arrival trace exists even if the task snapshot carries a timestamp", async () => {
    const { service } = createService({
      dispatchTraceLogs: [],
    });

    const rebuild = await service.rebuildDailyDispatchRecords({
      serviceDate: "2026-06-20",
    });

    expect(rebuild.records).toHaveLength(1);
    expect(rebuild.records[0]).toMatchObject({
      orderId: "order-report-001",
      arrivedPickupAt: null,
      tripStartedAt: "2026-06-20T01:15:00.000Z",
      tripCompletedAt: "2026-06-20T01:40:00.000Z",
    });
  });

  it("captures dispatchable supply snapshots on 5-minute boundaries with complete source health", async () => {
    const { service, reportingRepository, vehicleEligibilityService } =
      createService();

    const result = await service.captureDispatchableSupplySnapshot(
      new Date("2026-06-20T01:06:41.000Z"),
    );

    expect(result.snapshotAt).toBe("2026-06-20T01:05:00.000Z");
    expect(result.records).toEqual([
      expect.objectContaining({
        businessArea: "taipei",
        serviceProductCode: "taxi_realtime",
        dispatchableVehicleCount: 1,
        availableDriverCount: 1,
        sourceHealth: "complete",
      }),
    ]);
    expect(
      reportingRepository.upsertDispatchableSupplySnapshots,
    ).toHaveBeenCalledTimes(1);
    expect(
      vehicleEligibilityService.listActiveServiceProducts,
    ).toHaveBeenCalled();
  });

  it("marks snapshot source health when eligible supply lacks a fresh location", async () => {
    const { service, regulatoryRegistryService } = createService();
    vi.spyOn(
      regulatoryRegistryService,
      "listLatestDriverLocations",
    ).mockReturnValue([
      {
        driverId: "driver-001",
        lat: 25.0,
        lng: 121.5,
        accuracyM: 120,
        recordedAt: "2026-06-20T01:04:30.000Z",
        updatedAt: "2026-06-20T01:04:35.000Z",
      },
    ]);

    const result = await service.captureDispatchableSupplySnapshot(
      new Date("2026-06-20T01:05:00.000Z"),
    );

    expect(result.records).toEqual([
      expect.objectContaining({
        dispatchableVehicleCount: 0,
        availableDriverCount: 0,
        sourceHealth: "location_low_accuracy",
      }),
    ]);
  });

  it("builds six-month summaries from monthly aggregates with weighted snapshot coverage", async () => {
    const { service } = createService();
    const rebuiltRecords = [
      {
        periodMonth: "2026-01",
        businessArea: "taipei",
        serviceProductCode: "taxi_realtime",
        demandRequestCount: 3,
        actualDispatchCount: 2,
        completedTripCount: 1,
        cancelledOrderCount: 1,
        averageDispatchableVehicleCount: 4,
        validSnapshotCount: 2,
        expectedSnapshotCount: 10,
        snapshotCoverageRate: 0.2,
        complaintCount: 1,
        complaintsByCategory: { late_arrival: 1 },
        generatedAt: "2026-02-01T00:00:00.000Z",
      },
      {
        periodMonth: "2026-02",
        businessArea: "taipei",
        serviceProductCode: "taxi_realtime",
        demandRequestCount: 5,
        actualDispatchCount: 4,
        completedTripCount: 3,
        cancelledOrderCount: 2,
        averageDispatchableVehicleCount: 10,
        validSnapshotCount: 1,
        expectedSnapshotCount: 5,
        snapshotCoverageRate: 0.2,
        complaintCount: 2,
        complaintsByCategory: { no_show: 2 },
        generatedAt: "2026-03-01T00:00:00.000Z",
      },
    ];
    vi.spyOn(service, "rebuildMonthlyOperationsSummaries").mockResolvedValue({
      rebuiltCount: 2,
      generatedAt: "2026-03-01T00:00:00.000Z",
      records: rebuiltRecords,
    });

    const summary = await service.previewSixMonthOperationsSummary({
      from: "2026-01-01",
      to: "2026-02-28",
      businessArea: "taipei",
      serviceProductCode: "taxi_realtime",
    });

    expect(summary).toEqual([
      {
        from: "2026-01-01",
        to: "2026-02-28",
        businessArea: "taipei",
        serviceProductCode: "taxi_realtime",
        demandRequestCount: 8,
        actualDispatchCount: 6,
        completedTripCount: 4,
        cancelledOrderCount: 3,
        averageDispatchableVehicleCount: 6,
        validSnapshotCount: 3,
        expectedSnapshotCount: 15,
        snapshotCoverageRate: 0.2,
        complaintCount: 3,
        complaintsByCategory: {
          late_arrival: 1,
          no_show: 2,
        },
        // Bureau R09/R10 figures derive from the canonical source, which has
        // no trip or case of this dimension inside the window.
        lateArrivalThresholdMinutes: 5,
        onTimeTripCount: 0,
        lateTripCount: 0,
        noShowTripCount: 0,
        punctualityUnknownTripCount: 0,
        complaintCreatedLowRatingAutoCount: 0,
        complaintCreatedManualCount: 0,
        complaintClosedLowRatingAutoCount: 0,
        complaintClosedManualCount: 0,
        complaintOverdueLowRatingAutoCount: 0,
        complaintOverdueManualCount: 0,
        complaintStatisticsAsOf: expect.any(String),
        monthlySummaries: [
          expect.objectContaining({
            periodMonth: "2026-01",
            demandRequestCount: 3,
            actualDispatchCount: 2,
            averageDispatchableVehicleCount: 4,
            complaintCount: 1,
          }),
          expect.objectContaining({
            periodMonth: "2026-02",
            demandRequestCount: 5,
            actualDispatchCount: 4,
            averageDispatchableVehicleCount: 10,
            complaintCount: 2,
          }),
        ],
        drilldown: {
          punctuality: expect.objectContaining({
            assignedTripCount: 0,
            lateArrivalThresholdMinutes: 5,
          }),
          complaintMonthlyStatistics: [
            expect.objectContaining({ periodMonth: "2026-01" }),
            expect.objectContaining({ periodMonth: "2026-02" }),
          ],
          monthlySummaries: [
            expect.objectContaining({ periodMonth: "2026-01" }),
            expect.objectContaining({ periodMonth: "2026-02" }),
          ],
        },
        generatedAt: "2026-03-01T00:00:00.000Z",
      },
    ]);
  });

  it("never mixes a newer six-month total with stale PG monthly rows in the same report response", async () => {
    const { service, reportingRepository } = createService();
    (
      reportingRepository as Record<string, unknown>
    ).replaceMonthlyOperationsSummaries = vi.fn(async () => undefined);
    // Simulate a stale PG read-model row returning old counts (demand=99) if
    // listMonthlyOperationsSummaries were mistakenly consulted after rebuild.
    reportingRepository.listMonthlyOperationsSummaries.mockResolvedValue([
      {
        periodMonth: "2026-06",
        businessArea: "taipei",
        serviceProductCode: "airport_transfer",
        demandRequestCount: 99,
        actualDispatchCount: 99,
        completedTripCount: 99,
        cancelledOrderCount: 0,
        averageDispatchableVehicleCount: 50,
        validSnapshotCount: 1,
        expectedSnapshotCount: 8640,
        snapshotCoverageRate: 0.0001,
        complaintCount: 99,
        complaintsByCategory: { late_arrival: 99 },
        generatedAt: "2026-06-01T00:00:00.000Z",
      },
    ]);

    const [summary] = await service.previewSixMonthOperationsSummary({
      periodMonthFrom: "2026-05",
      periodMonthTo: "2026-10",
    });

    expect(summary).toBeDefined();
    // Canonical source has exactly 1 order and 1 complaint in 2026-06; stale
    // PG row (99) must not leak into either the six-month total or monthlySummaries.
    expect(summary!.demandRequestCount).toBe(1);
    expect(summary!.actualDispatchCount).toBe(1);
    expect(summary!.complaintCount).toBe(1);
    expect(summary!.monthlySummaries).toHaveLength(6);
    const june = summary!.monthlySummaries!.find(
      (item) => item.periodMonth === "2026-06",
    )!;
    expect(june.demandRequestCount).toBe(1);
    expect(june.actualDispatchCount).toBe(1);
    expect(june.complaintCount).toBe(1);
    expect(june.generatedAt).toBe(summary!.generatedAt);
    expect(
      reportingRepository.listMonthlyOperationsSummaries,
    ).not.toHaveBeenCalled();
  });
});
