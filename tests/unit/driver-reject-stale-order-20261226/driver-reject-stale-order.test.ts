/**
 * DRIVER-REJECT-STALE-ORDER-OVERWRITE-20261226: unit tests verifying
 * `applyDriverRejection` locks and reads the authoritative order row from the
 * repository, updates it via CAS (without blind-upserting `orders`), refuses
 * rejection on cancelled/completed orders without mutating in-memory trace or
 * attempt logs, and handles fallback partial repositories and in-memory mode.
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type {
  DispatchAssignmentRecord,
  DispatchJobRecord,
  DriverTaskRecord,
  OwnedOrderRecord,
} from "@drts/contracts";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";

const OLD_PICKUP = "2026-12-26T11:00:00.000Z";
const NEW_PICKUP = "2026-12-26T13:30:00.000Z";
const NOW = "2026-12-26T08:00:00.000Z";

function makeFixture(overrides?: {
  orderStatus?: OwnedOrderRecord["status"];
  dbOrder?: Partial<OwnedOrderRecord>;
  dbAssignmentStatus?: DispatchAssignmentRecord["status"];
  dbTaskStatus?: DriverTaskRecord["status"];
}) {
  const orderId = "ord-stale-reject-1";
  const dispatchJobId = "job-stale-reject-1";
  const assignmentId = "asg-stale-reject-1";
  const taskId = "task-stale-reject-1";

  const staleOrder: OwnedOrderRecord = {
    orderId,
    orderNo: "ORD-1",
    orderDomain: "owned",
    orderSource: "callcenter",
    serviceBucket: "standard_taxi",
    dispatchSemantics: "reservation",
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_reservation",
    timingMode: "scheduled",
    status: overrides?.orderStatus ?? "assigned",
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    bookingId: null,
    pickup: { address: "Pickup A", lat: 25.05, lng: 121.52 },
    dropoff: { address: "Dropoff B", lat: 25.03, lng: 121.56 },
    passenger: { passengerId: "pax-1", name: "Caller", phone: "0900000111" },
    bookedBy: null,
    onsiteContact: null,
    reservationWindowStart: OLD_PICKUP,
    reservationWindowEnd: "2026-12-26T11:30:00.000Z",
    bookingQualification: {
      requestedAt: OLD_PICKUP,
      timingMode: "scheduled",
      serviceProductCode: "taxi_reservation",
      timeZone: "Asia/Taipei",
    } as unknown as OwnedOrderRecord["bookingQualification"],
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
    } as unknown as OwnedOrderRecord["bookingRequirements"],
    fixedPrice: false,
    quotedFare: null,
    quotedFareSource: null,
    quotedFareRuleVersion: null,
    manualFareOverride: null,
    etaSnapshot: null,
    proofRequirements: {
      minPhotoCount: 1,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    complianceGates: [],
    complianceFlags: [],
    approvalState: "not_required",
    approvalRequestIds: [],
    dispatchAttemptCount: 1,
    lastDispatchFailureReason: null,
    queueFamily: null,
    queueEntryReason: null,
    queueMode: null,
    operatingAuthorizationId: null,
    acquisitionMode: null,
    reservationHoldStatus: "released",
    reservationHoldId: null,
    reservationHoldExpiresAt: null,
    exceptionHold: null,
    noSupplyEscalation: null,
    dispatchTimeout: null,
    aggregateVersion: 1,
    createdAt: NOW,
    updatedAt: NOW,
    cancelledAt: null,
    cancelReason: null,
  } as OwnedOrderRecord;

  const job: DispatchJobRecord = {
    dispatchJobId,
    orderId,
    mode: "auto",
    status: "assigned",
    createdAt: NOW,
    updatedAt: NOW,
    latestEtaMinutes: null,
  };

  const assignment: DispatchAssignmentRecord = {
    assignmentId,
    dispatchJobId,
    orderId,
    taskId,
    driverId: "drv-1",
    vehicleId: "veh-1",
    assignmentType: "taxi",
    status: "assigned",
    acceptanceDeadline: null,
    acceptedAt: null,
    rejectedAt: null,
    rejectReasonCode: null,
    createdAt: NOW,
    updatedAt: NOW,
  } as DispatchAssignmentRecord;

  const task: DriverTaskRecord = {
    taskId,
    orderId,
    dispatchJobId,
    assignmentId,
    driverId: "drv-1",
    vehicleId: "veh-1",
    status: "pending_acceptance",
    sourcePlatform: null,
    routeProvided: false,
    serviceProductCode: "taxi_reservation",
    waypoints: [],
    complianceGates: [],
    acceptedAt: null,
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
  } as DriverTaskRecord;

  const dbOrder: OwnedOrderRecord = {
    ...structuredClone(staleOrder),
    reservationWindowStart: NEW_PICKUP,
    bookingQualification: {
      ...(structuredClone(staleOrder.bookingQualification) as Record<
        string,
        unknown
      >),
      requestedAt: NEW_PICKUP,
    } as unknown as OwnedOrderRecord["bookingQualification"],
    bookingRequirements: {
      ...(structuredClone(staleOrder.bookingRequirements) as Record<
        string,
        unknown
      >),
      passengerCount: 2,
    } as unknown as OwnedOrderRecord["bookingRequirements"],
    aggregateVersion: 3,
    ...overrides?.dbOrder,
  };

  const dbAssignment: DispatchAssignmentRecord = {
    ...assignment,
    status: overrides?.dbAssignmentStatus ?? "assigned",
  };
  const dbTask: DriverTaskRecord = {
    ...task,
    status: overrides?.dbTaskStatus ?? "pending_acceptance",
  };

  return {
    orderId,
    dispatchJobId,
    assignmentId,
    taskId,
    staleOrder,
    job,
    assignment,
    task,
    dbOrder,
    dbAssignment,
    dbTask,
  };
}

function attachInMemoryState(
  service: OwnedMobilityService,
  f: ReturnType<typeof makeFixture>,
) {
  const internal = service as unknown as {
    orders: OwnedOrderRecord[];
    dispatchJobs: DispatchJobRecord[];
    dispatchAssignments: DispatchAssignmentRecord[];
    driverTasks: DriverTaskRecord[];
    dispatchAttempts: unknown[];
    dispatchTraceLogs: unknown[];
  };
  internal.orders = [f.staleOrder];
  internal.dispatchJobs = [f.job];
  internal.dispatchAssignments = [f.assignment];
  internal.driverTasks = [f.task];
  internal.dispatchAttempts = [];
  internal.dispatchTraceLogs = [];
  return internal;
}

function createService(repo?: Record<string, unknown>) {
  return new OwnedMobilityService(
    {
      prepareMatchingSuppressions: () => undefined,
      assertCurrentMatchingSuppressionClear: () => undefined,
      getEligibleCandidates: () => [],
      getVehicleDispatchability: () => true,
      getDriverAvailability: () => true,
      getVehicleLicenseType: () => null,
      getVehiclePassengerDisclosureProfile: () => null,
      getDriverPublicRegistrationCredential: () => null,
      listVehicles: () => [],
      listDrivers: () => [],
    } as never,
    new AuditNotificationService(),
    {
      registerRecordingAttachmentListener: () => undefined,
      registerRecordingStateChangeListener: () => undefined,
    } as never,
    new OwnedMobilityTaskEventsService(new EventEmitter() as never),
    undefined,
    repo as never,
  );
}

describe("DRIVER-REJECT-STALE-ORDER-OVERWRITE-20261226: applyDriverRejection", () => {
  it("locks DB bundle, updates order with CAS using DB fields, and omits orders from persistOrderWorkflow", async () => {
    const f = makeFixture();
    const callOrder: string[] = [];
    const tx = { query: vi.fn() };
    const repo = {
      isEnabled: () => true,
      withTransaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
      loadDriverTaskCompletionBundleForUpdate: vi.fn(async () => {
        callOrder.push("loadBundle");
        return {
          order: f.dbOrder,
          dispatchJob: f.job,
          assignment: f.dbAssignment,
          task: f.dbTask,
        };
      }),
      lockDriverTaskForUpdate: vi.fn(async () => f.dbTask),
      updateOrderWithCas: vi.fn(
        async (
          _tx: unknown,
          nextOrder: OwnedOrderRecord,
          expectedVersion: number,
        ) => {
          callOrder.push("updateOrderWithCas");
          expect(expectedVersion).toBe(3);
          expect(nextOrder.status).toBe("redispatch_required");
          expect(nextOrder.reservationWindowStart).toBe(NEW_PICKUP);
          expect(nextOrder.bookingQualification?.requestedAt).toBe(NEW_PICKUP);
          expect(nextOrder.bookingRequirements?.passengerCount).toBe(2);
          return expectedVersion + 1;
        },
      ),
      persistOrderWorkflow: vi.fn(
        async (_tx: unknown, changes: Record<string, unknown>) => {
          callOrder.push("persistOrderWorkflow");
          expect("orders" in changes).toBe(false);
          expect(changes.dispatchAssignments).toHaveLength(1);
          expect(changes.driverTasks).toHaveLength(1);
          expect(changes.dispatchAttempts).toHaveLength(1);
          expect(changes.dispatchTraceLogs).toHaveLength(1);
        },
      ),
      releaseDispatchResourceReservations: vi.fn(async () => {
        callOrder.push("releaseReservations");
        return 2;
      }),
    };
    const service = createService(repo);
    const internal = attachInMemoryState(service, f);

    const rejected = await service.applyDriverRejection(f.taskId, {
      reasonCode: "too_far",
    });

    expect(rejected.status).toBe("rejected");
    expect(callOrder).toEqual([
      "loadBundle",
      "updateOrderWithCas",
      "persistOrderWorkflow",
      "releaseReservations",
    ]);
    expect(service.getOrder(f.orderId)).toMatchObject({
      status: "redispatch_required",
      reservationWindowStart: NEW_PICKUP,
      aggregateVersion: 4,
    });
    expect(service.getOrder(f.orderId).bookingRequirements?.passengerCount).toBe(
      2,
    );
    expect(internal.dispatchAttempts).toHaveLength(1);
    expect(internal.dispatchTraceLogs).toHaveLength(1);
  });

  it.each([
    ["cancelled", "assigned"],
    ["completed", "assigned"],
    ["cancelled", "cancelled"],
    ["completed", "completed"],
  ] as const)(
    "rejects with 409 ASSIGNMENT_NOT_AWAITING_ACCEPTANCE when DB order is %s and assignment is %s",
    async (dbOrderStatus, dbAssignmentStatus) => {
      const f = makeFixture({
        dbOrder: { status: dbOrderStatus },
        dbAssignmentStatus,
        dbTaskStatus:
          dbAssignmentStatus === "assigned"
            ? "pending_acceptance"
            : dbAssignmentStatus,
      });
      const repo = {
        isEnabled: () => true,
        withTransaction: vi.fn(
          async (fn: (client: unknown) => Promise<unknown>) =>
            fn({ query: vi.fn() }),
        ),
        loadDriverTaskCompletionBundleForUpdate: vi.fn(async () => ({
          order: f.dbOrder,
          dispatchJob: f.job,
          assignment: f.dbAssignment,
          task: f.dbTask,
        })),
        lockDriverTaskForUpdate: vi.fn(async () => f.dbTask),
        updateOrderWithCas: vi.fn(),
        persistOrderWorkflow: vi.fn(),
        releaseDispatchResourceReservations: vi.fn(),
      };
      const service = createService(repo);
      const internal = attachInMemoryState(service, f);

      await expect(
        service.applyDriverRejection(f.taskId, { reasonCode: "too_far" }),
      ).rejects.toMatchObject({
        status: 409,
        code: "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
      });

      expect(repo.updateOrderWithCas).not.toHaveBeenCalled();
      expect(repo.persistOrderWorkflow).not.toHaveBeenCalled();
      expect(repo.releaseDispatchResourceReservations).not.toHaveBeenCalled();
      expect(internal.dispatchAttempts).toHaveLength(0);
      expect(internal.dispatchTraceLogs).toHaveLength(0);
    },
  );

  it("fallback partial repository locks assignment -> task -> order and preserves DB pickup time", async () => {
    const f = makeFixture();
    const callOrder: string[] = [];
    const repo = {
      isEnabled: () => true,
      withTransaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) =>
        fn({ query: vi.fn() }),
      ),
      lockDispatchAssignmentForUpdate: vi.fn(async () => {
        callOrder.push("lockAssignment");
        return f.dbAssignment;
      }),
      lockDriverTaskForUpdate: vi.fn(async () => {
        callOrder.push("lockTask");
        return f.dbTask;
      }),
      findOrderForUpdate: vi.fn(async () => {
        callOrder.push("findOrderForUpdate");
        return { order: f.dbOrder, aggregateVersion: 3 };
      }),
      persistOrderWorkflow: vi.fn(
        async (_tx: unknown, changes: { orders?: OwnedOrderRecord[] }) => {
          callOrder.push("persistOrderWorkflow");
          expect(changes.orders?.[0]?.reservationWindowStart).toBe(NEW_PICKUP);
          expect(changes.orders?.[0]?.status).toBe("redispatch_required");
        },
      ),
      releaseDispatchResourceReservations: vi.fn(async () => {
        callOrder.push("releaseReservations");
        return 2;
      }),
    };
    const service = createService(repo);
    attachInMemoryState(service, f);

    await service.applyDriverRejection(f.taskId, { reasonCode: "too_far" });

    expect(callOrder).toEqual([
      "lockAssignment",
      "lockTask",
      "findOrderForUpdate",
      "persistOrderWorkflow",
      "releaseReservations",
    ]);
    expect(service.getOrder(f.orderId).reservationWindowStart).toBe(NEW_PICKUP);
    expect(service.getOrder(f.orderId).status).toBe("redispatch_required");
  });

  it.each(["cancelled", "completed"] as const)(
    "in-memory mode refuses rejection when order is already %s",
    async (status) => {
      const f = makeFixture({ orderStatus: status });
      const service = createService();
      const internal = attachInMemoryState(service, f);

      await expect(
        service.applyDriverRejection(f.taskId, { reasonCode: "too_far" }),
      ).rejects.toMatchObject({
        status: 409,
        code: "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
      });

      expect(service.getOrder(f.orderId).status).toBe(status);
      expect(internal.dispatchAttempts).toHaveLength(0);
      expect(internal.dispatchTraceLogs).toHaveLength(0);
    },
  );
});
