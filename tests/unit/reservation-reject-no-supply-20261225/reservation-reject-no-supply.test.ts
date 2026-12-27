/**
 * DEV-FIX-42B616105B5429B3: a reservation whose driver rejects or lets the
 * offer lapse, with nobody else to offer it to, must land in the redispatch
 * queue or in exception hold. It used to throw INVALID_HOLD_TRANSITION because
 * assignment had already moved the hold to `released`.
 *
 * Real OwnedMobilityService and autonomous executor in memory mode. Only the
 * supply lookup and the audit/callcenter collaborators are stubs. The same
 * outcomes on PostgreSQL are covered by
 * tests/integration/voice-customer-service/r03-reservation-reject-no-supply.integration.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RESERVATION_HOLD_VALID_TRANSITIONS,
  type OwnedOrderRecord,
} from "@drts/contracts";
import { OwnedAutonomousDispatchExecutorService } from "../../../apps/api/src/modules/owned-mobility/owned-autonomous-dispatch-executor.service";
import { VoiceDispatchProjectionService } from "../../../apps/api/src/modules/voice-booking/voice-dispatch-projection.service";
import {
  buildOwnedMobilityServiceForTest,
  type CandidateFixture,
} from "../system-remediation/sr-qa-dispatch-001/test-support";

const NOW = new Date("2026-12-25T02:00:00.000Z");
// enterprise_dispatch confirms 30 minutes before pickup.
const BEFORE_WINDOW = "2026-12-25T05:00:00.000Z";
const INSIDE_WINDOW = "2026-12-25T02:20:00.000Z";
const ACCEPTANCE_LAPSE_MS = 60 * 60_000;
const PROOF_PHOTO = Buffer.from("proof").toString("base64");

const driverA: CandidateFixture = {
  driverId: "driver-a",
  vehicleId: "vehicle-a",
  etaMinutes: 5,
  operatingArea: "taipei",
  serviceBuckets: ["business_dispatch"],
};
const driverB: CandidateFixture = {
  ...driverA,
  driverId: "driver-b",
  vehicleId: "vehicle-b",
};

function setup() {
  const supply: CandidateFixture[] = [driverA];
  const built = buildOwnedMobilityServiceForTest({
    getEligibleCandidates: () => [...supply],
  });
  // Booking needs a published tariff and a route. Pricing is not under test.
  vi.spyOn(
    built.service as unknown as {
      resolveTenantBookingFareQuote(): unknown;
    },
    "resolveTenantBookingFareQuote",
  ).mockReturnValue({
    quotedFare: { currency: "TWD", amountMinor: 50_000 },
    quotedFareRuleVersion: "test-tariff",
  });
  return { ...built, supply };
}
type Service = ReturnType<typeof setup>["service"];

async function book(service: Service, reservationWindowStart: string) {
  const booking = await service.createTenantBooking(
    {
      businessDispatchSubtype: "enterprise_dispatch",
      reservationWindowStart,
      reservationWindowEnd: new Date(
        Date.parse(reservationWindowStart) + 30 * 60_000,
      ).toISOString(),
      pickup: { address: "Pickup" },
      dropoff: { address: "Dropoff" },
      passenger: { name: "Rider", phone: "0912000000" },
    } as never,
    "tenant-demo-001",
  );
  return booking.orderId;
}

/** Autonomous offer to the only driver. */
async function offer(service: Service, orderId: string) {
  const result = await service.executeAutoDispatch(orderId);
  expect(result.status).toBe("offered");
  expect(service.getOrder(orderId)).toMatchObject({
    status: "assigned",
    reservationHoldStatus: "released",
  });
  return { taskId: result.taskId!, assignmentId: result.assignmentId! };
}

/** Operator picks the driver by hand. */
async function assignByHand(service: Service, orderId: string) {
  const job = await service.dispatchOrder(orderId, { mode: "auto" });
  const assignment = await service.assignDispatch({
    dispatchJobId: job.dispatchJobId,
    driverId: driverA.driverId,
    vehicleId: driverA.vehicleId,
  });
  expect(service.getOrder(orderId)).toMatchObject({
    status: "assigned",
    reservationHoldStatus: "released",
  });
  return assignment as { taskId: string; assignmentId: string };
}

function events(service: Service, orderId: string) {
  return service.listDispatchTrace(orderId).map((row) => row.eventType);
}
const count = (rows: string[], name: string) =>
  rows.filter((row) => row === name).length;

function rows(service: Service, orderId: string) {
  const snapshot = service.getReportingSnapshot();
  const own = <T extends { orderId: string }>(list: readonly T[]) =>
    structuredClone(list.filter((row) => row.orderId === orderId));
  return {
    order: structuredClone(service.requireOrder(orderId)),
    jobs: own(service.listDispatchJobs()),
    assignments: own(snapshot.dispatchAssignments),
    tasks: own(snapshot.driverTasks),
    attempts: own(
      (
        service as unknown as {
          dispatchAttempts: { orderId: string; outcome: string }[];
        }
      ).dispatchAttempts,
    ),
    traces: own(service.listDispatchTrace(orderId)),
  };
}

async function expectQueued(service: Service, orderId: string) {
  const order = service.getOrder(orderId);
  expect(order).toMatchObject({
    status: "redispatch_required",
    reservationHoldStatus: "redispatch_queue",
    exceptionHold: null,
    // What the operations board reads.
    queueFamily: "redispatch_priority_queue",
    queueEntryReason: "redispatch_retry_required",
  });
  const job = service.getLatestDispatchJobForOrder(orderId)!;
  expect(job.status).toBe("queued");
  const failed = service
    .listDispatchTrace(orderId)
    .filter((row) => row.eventType === "dispatch.failed");
  expect(failed).toHaveLength(1);
  expect(failed[0]!.details).toMatchObject({
    dispatchJobId: job.dispatchJobId,
    reasonCode: "no_eligible_supply",
  });
  expect(count(events(service, orderId), "queue.entry.created")).toBe(1);
  expect(service.getActiveDispatchAssignmentForOrder(orderId)).toBeNull();
  await expect(
    new VoiceDispatchProjectionService(service).projectDispatch(orderId),
  ).resolves.toMatchObject({
    projection: "retrying",
    announcement: "仍在找車或重新安排",
    driverId: null,
  });
}

async function expectHeld(service: Service, orderId: string) {
  const order = service.getOrder(orderId);
  const job = service.getLatestDispatchJobForOrder(orderId)!;
  expect(job.status).toBe("failed");
  expect(order).toMatchObject({
    status: "exception_hold",
    reservationHoldStatus: "exception_hold",
    queueFamily: "exception_hold_queue",
    queueEntryReason: "exception_hold_no_eligible_supply",
    exceptionHold: {
      reasonCode: "no_eligible_supply",
      dispatchJobId: job.dispatchJobId,
      criteria: {
        isReservation: true,
        isWithinConfirmationWindow: true,
        hasEligibleSupply: false,
      },
      resolution: null,
    },
  });
  expect(count(events(service, orderId), "dispatch.failed")).toBe(1);
  expect(count(events(service, orderId), "order.exception_hold")).toBe(1);
  expect(service.getActiveDispatchAssignmentForOrder(orderId)).toBeNull();
  await expect(
    new VoiceDispatchProjectionService(service).projectDispatch(orderId),
  ).resolves.toMatchObject({
    projection: "manual_intervention",
    reasonCode: "no_eligible_supply",
    driverId: null,
  });
}

const windows = [
  ["before the confirmation window", BEFORE_WINDOW, expectQueued],
  ["inside the confirmation window", INSIDE_WINDOW, expectHeld],
] as const;

describe("reservation left without a driver after its hold was released", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe.each(windows)("%s", (_label, pickupAt, expectOutcome) => {
    it("autonomous: the only driver rejects", async () => {
      const { service } = setup();
      const orderId = await book(service, pickupAt);
      const { taskId } = await offer(service, orderId);

      await service.rejectDriverTask(taskId, { reasonCode: "too_far" });

      expect(service.getDriverTask(taskId).status).toBe("rejected");
      await expectOutcome(service, orderId);
      expect(count(events(service, orderId), "driver.rejected")).toBe(1);
    });

    it("autonomous: the only offer lapses and the sweep retries", async () => {
      const { service } = setup();
      const orderId = await book(
        service,
        new Date(Date.parse(pickupAt) + ACCEPTANCE_LAPSE_MS).toISOString(),
      );
      const { taskId } = await offer(service, orderId);

      const later = new Date(NOW.getTime() + ACCEPTANCE_LAPSE_MS);
      vi.setSystemTime(later);
      await expect(
        service.runDispatchSchedulerSweep(later),
      ).resolves.toMatchObject({ acceptanceTimeouts: 1, failures: 0 });

      expect(service.getDriverTask(taskId).status).toBe("cancelled");
      await expectOutcome(service, orderId);
      expect(count(events(service, orderId), "dispatch.timeout")).toBe(1);
    });

    it("operator: hand-picked driver rejects, then manual redispatch", async () => {
      const { service, supply } = setup();
      const orderId = await book(service, pickupAt);
      const { taskId } = await assignByHand(service, orderId);
      await service.rejectDriverTask(taskId, { reasonCode: "too_far" });
      supply.length = 0;

      await service.redispatchOrder(orderId, {
        reasonCode: "operator_redispatch",
        operatorId: "ops-1",
      });

      await expectOutcome(service, orderId);
    });

    it("operator: hand-picked offer lapses, then manual redispatch", async () => {
      const { service, supply } = setup();
      const orderId = await book(
        service,
        new Date(Date.parse(pickupAt) + ACCEPTANCE_LAPSE_MS).toISOString(),
      );
      const { assignmentId } = await assignByHand(service, orderId);
      vi.setSystemTime(NOW.getTime() + ACCEPTANCE_LAPSE_MS);
      await expect(
        service.handleDispatchTimeout(
          orderId,
          "acceptance_timeout",
          undefined,
          { targetAssignmentId: assignmentId },
        ),
      ).resolves.toMatchObject({ status: "dispatch_timeout" });
      expect(service.getOrder(orderId).reservationHoldStatus).toBe("released");
      supply.length = 0;

      await service.redispatchOrder(orderId, {
        reasonCode: "operator_redispatch",
        operatorId: "ops-1",
      });

      await expectOutcome(service, orderId);
    });

    it("recovers an order that was stuck before the repair", async () => {
      const { service, supply } = setup();
      const orderId = await book(service, pickupAt);
      const { taskId } = await offer(service, orderId);
      // The rejection committed and the following round threw, so production
      // left exactly this: the job still assigned and the hold released.
      await service.applyDriverRejection(taskId, { reasonCode: "too_far" });
      supply.length = 0;
      expect(rows(service, orderId)).toMatchObject({
        order: {
          status: "redispatch_required",
          reservationHoldStatus: "released",
        },
        jobs: [{ status: "assigned" }],
      });

      await service.redispatchOrder(orderId, {
        reasonCode: "operator_redispatch",
      });

      await expectOutcome(service, orderId);
    });
  });

  it("offers the next driver at once and leaves the hold released", async () => {
    const { service, supply } = setup();
    supply.push(driverB);
    const orderId = await book(service, INSIDE_WINDOW);
    const { taskId } = await offer(service, orderId);
    await service.rejectDriverTask(taskId, { reasonCode: "too_far" });

    expect(service.getActiveDispatchAssignmentForOrder(orderId)).toMatchObject({
      driverId: driverB.driverId,
      status: "assigned",
    });
    expect(service.getOrder(orderId)).toMatchObject({
      status: "assigned",
      reservationHoldStatus: "released",
      exceptionHold: null,
    });
    expect(count(events(service, orderId), "dispatch.failed")).toBe(0);
  });

  it("assigns the next driver after the queue and releases the hold again", async () => {
    const { service, supply } = setup();
    const orderId = await book(service, BEFORE_WINDOW);
    const { taskId } = await offer(service, orderId);
    await service.rejectDriverTask(taskId, { reasonCode: "too_far" });
    await expectQueued(service, orderId);

    supply.splice(0, supply.length, driverB);
    const job = await service.redispatchOrder(orderId, {
      reasonCode: "operator_redispatch",
    });
    expect(service.getOrder(orderId)).toMatchObject({
      status: "preassigned",
      reservationHoldStatus: "requested",
    });
    const next = await service.assignDispatch({
      dispatchJobId: job.dispatchJobId,
      driverId: driverB.driverId,
      vehicleId: driverB.vehicleId,
    });

    expect(service.getOrder(orderId)).toMatchObject({
      status: "assigned",
      reservationHoldStatus: "released",
    });
    expect(service.getDriverTask(next.taskId)).toMatchObject({
      driverId: driverB.driverId,
      status: "pending_acceptance",
    });
    expect(count(events(service, orderId), "reservation.hold.released")).toBe(
      2,
    );
  });

  it("moves a queued reservation to exception hold once the window opens", async () => {
    const { service, supply } = setup();
    const orderId = await book(service, BEFORE_WINDOW);
    const { taskId } = await offer(service, orderId);
    await service.rejectDriverTask(taskId, { reasonCode: "too_far" });
    supply.length = 0;
    // Assignment stamped the hold's expiry. Nothing may treat the queued
    // reservation as expired because of it: only the window decides.
    expect(
      Date.parse(service.getOrder(orderId).reservationHoldExpiresAt!),
    ).toBeLessThanOrEqual(NOW.getTime());
    const early = new Date(NOW.getTime() + 60 * 60_000);
    vi.setSystemTime(early);
    await expect(
      service.runDispatchSchedulerSweep(early),
    ).resolves.toMatchObject({ reservationHoldEscalations: 0, failures: 0 });
    await expectQueued(service, orderId);

    const inWindow = new Date(Date.parse(BEFORE_WINDOW) - 20 * 60_000);
    vi.setSystemTime(inWindow);
    await expect(
      service.runDispatchSchedulerSweep(inWindow),
    ).resolves.toMatchObject({ reservationHoldEscalations: 1, failures: 0 });
    expect(service.getOrder(orderId)).toMatchObject({
      status: "exception_hold",
      reservationHoldStatus: "exception_hold",
      exceptionHold: { reasonCode: "confirmation_window_expired" },
    });
  });

  it.each(windows)(
    "replaying the exhausted round %s writes nothing",
    async (_label, pickupAt) => {
      const { service, auditNotificationService } = setup();
      const orderId = await book(service, pickupAt);
      const { taskId } = await offer(service, orderId);
      await service.rejectDriverTask(taskId, { reasonCode: "too_far" });
      const before = rows(service, orderId);
      expect(before.attempts.map((row) => row.outcome).sort()).toEqual([
        "assigned",
        "candidate_found",
        "rejected",
      ]);
      const notices =
        auditNotificationService.recordNotification.mock.calls.length;

      const later = new Date(NOW.getTime() + 1_000);
      vi.setSystemTime(later);
      await service.rejectDriverTask(taskId, { reasonCode: "too_far" });
      await service.completeAutonomousNoSupply(
        orderId,
        before.jobs[0]!.dispatchJobId,
        "no_eligible_candidate",
      );
      // A restarted process has no receipts to stop the replay.
      const replay = await new OwnedAutonomousDispatchExecutorService(
        service,
      ).executeOfferRound(orderId, {
        round: 2,
        excludedDriverIds: [driverA.driverId],
      });

      expect(replay.status).toBe("no_supply");
      expect(rows(service, orderId)).toEqual(before);
      expect(
        auditNotificationService.recordNotification.mock.calls,
      ).toHaveLength(notices);
    },
  );

  describe("finished orders stay finished", () => {
    async function finish(
      service: Service,
      status: "cancelled" | "completed" | "proof_pending",
      pickupAt: string,
    ) {
      const orderId = await book(service, pickupAt);
      const { taskId } = await offer(service, orderId);
      if (status === "cancelled") {
        await service.cancelOwnedOrder(
          orderId,
          { reason: "passenger_requested" },
          undefined,
          { systemBypassCancelableCheck: true },
        );
      } else {
        const at = NOW.toISOString();
        await service.acceptDriverTask(taskId, { acceptedAt: at });
        await service.departDriverTask(taskId, { departedAt: at });
        await service.arrivedPickup(taskId, { arrivedAt: at });
        await service.startDriverTask(taskId, { startedAt: at });
        // This product needs one photo; without it the trip waits for proof.
        const completing = service.completeDriverTask(taskId, {
          completedAt: at,
          actualDistanceKm: 1,
          actualDurationSec: 60,
          ...(status === "completed"
            ? { proof: { photos: [PROOF_PHOTO] } }
            : {}),
        });
        if (status === "proof_pending")
          await expect(completing).rejects.toMatchObject({
            code: "MIN_PHOTO_COUNT_NOT_MET",
          });
        else await completing;
      }
      expect(service.getOrder(orderId)).toMatchObject({
        status,
        reservationHoldStatus: "released",
      });
      return { orderId, taskId };
    }

    it.each(
      windows.flatMap(([label, pickupAt]) =>
        (["cancelled", "completed", "proof_pending"] as const).map(
          (status) => [status, label, pickupAt] as const,
        ),
      ),
    )("%s, %s", async (status, _label, pickupAt) => {
      const { service, supply } = setup();
      const { orderId, taskId } = await finish(service, status, pickupAt);
      supply.length = 0;
      const before = rows(service, orderId);
      const jobId = before.jobs[0]!.dispatchJobId;
      const refused = async (run: () => unknown) => {
        const error = await Promise.resolve()
          .then(run)
          .then(
            () => null,
            (caught: unknown) => caught as { code?: string },
          );
        expect(error, "must be refused").not.toBeNull();
        expect(rows(service, orderId)).toEqual(before);
        return error!.code;
      };

      expect(
        await refused(() =>
          service.redispatchOrder(orderId, { reasonCode: "operator" }),
        ),
      ).toBe("ORDER_NOT_READY_FOR_DISPATCH");
      expect(
        await refused(() => service.dispatchOrder(orderId, { mode: "auto" })),
      ).toBe("ORDER_NOT_READY_FOR_DISPATCH");
      expect(
        await refused(() =>
          service.completeAutonomousNoSupply(
            orderId,
            jobId,
            "no_eligible_candidate",
          ),
        ),
      ).toBe("DISPATCH_ROUND_SUPERSEDED");
      await refused(() =>
        service.applyDriverRejection(taskId, { reasonCode: "too_far" }),
      );
      await expect(
        service.handleDispatchTimeout(orderId, "matching_timeout"),
      ).resolves.toMatchObject({ escalationAction: "superseded" });
      const later = new Date(NOW.getTime() + ACCEPTANCE_LAPSE_MS);
      await expect(
        service.runDispatchSchedulerSweep(later),
      ).resolves.toMatchObject({ reservationHoldEscalations: 0, failures: 0 });
      expect(rows(service, orderId)).toEqual(before);
    });
  });

  describe("active-trip reservations refuse no-supply redispatch", () => {
    const activeStatuses = [
      "driver_accepted",
      "enroute_pickup",
      "arrived_pickup",
      "on_trip",
    ] as const;

    async function advanceTo(
      service: Service,
      taskId: string,
      status: (typeof activeStatuses)[number],
    ) {
      const at = NOW.toISOString();
      await service.acceptDriverTask(taskId, { acceptedAt: at });
      if (status !== "driver_accepted") {
        await service.departDriverTask(taskId, { departedAt: at });
      }
      if (status === "arrived_pickup" || status === "on_trip") {
        await service.arrivedPickup(taskId, { arrivedAt: at });
      }
      if (status === "on_trip") {
        await service.startDriverTask(taskId, { startedAt: at });
      }
    }

    it.each(
      windows.flatMap(([label, pickupAt]) =>
        activeStatuses.map((status) => [status, label, pickupAt] as const),
      ),
    )("%s, %s", async (status, _label, pickupAt) => {
      const { service, supply, auditNotificationService } = setup();
      const orderId = await book(service, pickupAt);
      const { taskId } = await offer(service, orderId);
      await advanceTo(service, taskId, status);
      expect(service.getOrder(orderId)).toMatchObject({
        status,
        reservationHoldStatus: "released",
      });

      supply.length = 0;
      const before = rows(service, orderId);
      const auditCalls = auditNotificationService.recordAuditLog.mock.calls.length;
      const noticeCalls =
        auditNotificationService.recordNotification.mock.calls.length;

      const error = await Promise.resolve()
        .then(() =>
          service.redispatchOrder(orderId, { reasonCode: "operator" }),
        )
        .then(
          () => null,
          (caught: unknown) => caught as { code?: string },
        );

      expect(error).toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
      expect(rows(service, orderId)).toEqual(before);
      expect(service.getDriverTask(taskId).status).not.toBe("cancelled");
      expect(service.getActiveDispatchAssignmentForOrder(orderId)?.status).toBe(
        "accepted",
      );
      expect(auditNotificationService.recordAuditLog.mock.calls).toHaveLength(
        auditCalls,
      );
      expect(
        auditNotificationService.recordNotification.mock.calls,
      ).toHaveLength(noticeCalls);
    });

    it("still redispatches an on_trip reservation when another driver is eligible", async () => {
      const { service, supply } = setup();
      const orderId = await book(service, INSIDE_WINDOW);
      const { taskId } = await offer(service, orderId);
      await advanceTo(service, taskId, "on_trip");
      expect(service.getOrder(orderId)).toMatchObject({
        status: "on_trip",
        reservationHoldStatus: "released",
      });

      supply.splice(0, supply.length, driverB);
      const job = await service.redispatchOrder(orderId, {
        reasonCode: "operator",
      });

      expect(job.status).toBe("reserved");
      expect(service.getOrder(orderId)).toMatchObject({
        status: "preassigned",
        reservationHoldStatus: "released",
      });
      expect(service.getDriverTask(taskId).status).toBe("cancelled");
    });

    it.each(
      windows.flatMap(([label, pickupAt]) =>
        activeStatuses.map((status) => [status, label, pickupAt] as const),
      ),
    )("%s, %s (only current driver eligible)", async (status, _label, pickupAt) => {
      const { service, supply, auditNotificationService } = setup();
      const orderId = await book(service, pickupAt);
      const { taskId } = await offer(service, orderId);
      await advanceTo(service, taskId, status);
      expect(service.getOrder(orderId)).toMatchObject({
        status,
        reservationHoldStatus: "released",
      });

      supply.splice(0, supply.length, driverA);
      const before = rows(service, orderId);
      const auditCalls = auditNotificationService.recordAuditLog.mock.calls.length;
      const noticeCalls =
        auditNotificationService.recordNotification.mock.calls.length;

      const error = await Promise.resolve()
        .then(() =>
          service.redispatchOrder(orderId, { reasonCode: "operator" }),
        )
        .then(
          () => null,
          (caught: unknown) => caught as { code?: string },
        );

      expect(error).toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
      expect(rows(service, orderId)).toEqual(before);
      expect(service.getDriverTask(taskId).status).not.toBe("cancelled");
      expect(service.getActiveDispatchAssignmentForOrder(orderId)?.status).toBe(
        "accepted",
      );
      expect(auditNotificationService.recordAuditLog.mock.calls).toHaveLength(
        auditCalls,
      );
      expect(
        auditNotificationService.recordNotification.mock.calls,
      ).toHaveLength(noticeCalls);
    });

    it("still redispatches an on_trip reservation when both the current driver and another driver are eligible", async () => {
      const { service, supply } = setup();
      const orderId = await book(service, INSIDE_WINDOW);
      const { taskId } = await offer(service, orderId);
      await advanceTo(service, taskId, "on_trip");
      expect(service.getOrder(orderId)).toMatchObject({
        status: "on_trip",
        reservationHoldStatus: "released",
      });

      supply.splice(0, supply.length, driverA, driverB);
      const job = await service.redispatchOrder(orderId, {
        reasonCode: "operator",
      });

      expect(job.status).toBe("reserved");
      expect(service.getOrder(orderId)).toMatchObject({
        status: "preassigned",
        reservationHoldStatus: "released",
      });
      expect(service.getDriverTask(taskId).status).toBe("cancelled");
    });
  });
});

describe("reservation hold transition table", () => {
  it("lets a released hold go only to the two no-supply outcomes", () => {
    expect(RESERVATION_HOLD_VALID_TRANSITIONS).toEqual({
      none: ["requested"],
      requested: ["released", "redispatch_queue", "exception_hold"],
      released: ["redispatch_queue", "exception_hold"],
      redispatch_queue: ["requested", "released", "exception_hold"],
      exception_hold: ["requested", "released"],
    });
  });

  it("still refuses to reopen a released hold as requested", () => {
    const { service } = setup();
    const order = {
      orderId: "order-direct",
      reservationHoldStatus: "released",
    } as OwnedOrderRecord;
    expect(() =>
      (
        service as unknown as {
          transitionReservationHold(
            target: OwnedOrderRecord,
            next: OwnedOrderRecord["reservationHoldStatus"],
          ): void;
        }
      ).transitionReservationHold(order, "requested"),
    ).toThrowError(
      expect.objectContaining({ code: "INVALID_HOLD_TRANSITION" }),
    );
    expect(order.reservationHoldStatus).toBe("released");
  });
});
