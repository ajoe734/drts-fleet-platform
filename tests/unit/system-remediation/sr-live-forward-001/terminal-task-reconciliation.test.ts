import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DispatchAssignmentRecord,
  DriverTaskRecord,
} from "../../../../packages/contracts/src/index";
import { PLATFORM_CODE_UBER } from "../../../../packages/contracts/src/platform-codes";
import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../../apps/api/src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { ForwarderService } from "../../../../apps/api/src/modules/forwarder/forwarder.service";
import { OwnedMobilityTaskEventsService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { RegulatoryRegistryService } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";

// Synthetic in-memory fixtures only: no provider, PostgreSQL, or live-gate evidence.
// Existing forwarder.test.ts SC-016/017 sync an empty owned task list; the
// durable-ACK race suite tests mirror persistence and E2E-002 tests sandbox
// visibility. Here the real OwnedMobilityService owns observable task and
// assignment state, with only its initial mirror-linked records seeded.
function createHarness() {
  const audit = new AuditNotificationService();
  const registry = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    audit,
    new DriverProfileService(audit),
  );
  const owned = new OwnedMobilityService(
    registry,
    audit,
    new CallcenterService(audit),
    new OwnedMobilityTaskEventsService(new EventEmitter() as never),
    new OpsDispatchEventsService(new EventEmitter() as never),
  );
  const forwarder = new ForwarderService(registry, audit, [], undefined, owned);
  return { owned, forwarder };
}

const createdAt = "2026-01-01T00:00:00.000Z";
function seedTask(
  orderId: string,
  suffix: string,
  status: DriverTaskRecord["status"],
) {
  const assignmentId = `assignment-${suffix}`;
  const task: DriverTaskRecord = {
    taskId: `task-${suffix}`,
    orderId,
    dispatchJobId: `job-${suffix}`,
    assignmentId,
    driverId: `driver-${suffix}`,
    vehicleId: `vehicle-${suffix}`,
    sourcePlatform: PLATFORM_CODE_UBER,
    routeProvided: false,
    waypoints: [],
    status,
    acceptedAt: status === "accepted" ? createdAt : null,
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: status === "completed" ? createdAt : null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
  };
  const assignment: DispatchAssignmentRecord = {
    assignmentId,
    dispatchJobId: task.dispatchJobId,
    orderId,
    taskId: task.taskId,
    vehicleId: task.vehicleId,
    driverId: task.driverId,
    assignmentType: "metered",
    status:
      status === "completed"
        ? "completed"
        : status === "accepted"
          ? "accepted"
          : "assigned",
    acceptedAt: status === "accepted" ? createdAt : null,
    rejectedAt: null,
    rejectReasonCode: null,
    createdAt,
    updatedAt: createdAt,
  };
  return { task, assignment };
}

// Initial state injection is deliberately limited to the synthetic fixture;
// syncNativeStatus and cancellation/trace/assignment mutation are real methods.
function seedOwnedState(
  owned: OwnedMobilityService,
  records: ReturnType<typeof seedTask>[],
) {
  const state = owned as unknown as {
    driverTasks: DriverTaskRecord[];
    dispatchAssignments: DispatchAssignmentRecord[];
  };
  state.driverTasks = records.map(({ task }) => structuredClone(task));
  state.dispatchAssignments = records.map(({ assignment }) =>
    structuredClone(assignment),
  );
}

function snapshot(owned: OwnedMobilityService) {
  return owned.getReportingSnapshot();
}

afterEach(() => vi.useRealTimers());

describe("SR-LIVE-FORWARD-001-DEV-2: mirror terminal task reconciliation (offline)", () => {
  it.each(["lost_race", "cancelled_by_platform"] as const)(
    "%s closes only its active tasks and related assignments, once",
    async (terminalStatus) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
      const { forwarder, owned } = createHarness();
      const target = await forwarder.ingestExternalOrder({
        platformCode: PLATFORM_CODE_UBER,
        externalOrderId: `synthetic-${terminalStatus}`,
        payload: { serviceBucket: "standard_taxi" },
      });
      const other = await forwarder.ingestExternalOrder({
        platformCode: PLATFORM_CODE_UBER,
        externalOrderId: `synthetic-other-${terminalStatus}`,
        payload: { serviceBucket: "standard_taxi" },
      });
      const active = seedTask(
        target.mirrorOrderId,
        "target-active",
        "accepted",
      );
      const pending = seedTask(
        target.mirrorOrderId,
        "target-pending",
        "pending_acceptance",
      );
      const finished = seedTask(
        target.mirrorOrderId,
        "target-finished",
        "completed",
      );
      const unrelated = seedTask(
        other.mirrorOrderId,
        "other-active",
        "accepted",
      );
      seedOwnedState(owned, [active, pending, finished, unrelated]);

      const before = snapshot(owned);
      for (const record of [active, pending]) {
        expect(
          before.driverTasks.find((task) => task.taskId === record.task.taskId),
        ).toMatchObject({
          orderId: target.mirrorOrderId,
          status: record.task.status,
          completedAt: null,
        });
        expect(
          before.dispatchAssignments.find(
            (assignment) =>
              assignment.assignmentId === record.assignment.assignmentId,
          ),
        ).toMatchObject({
          orderId: target.mirrorOrderId,
          status: record.assignment.status,
        });
      }
      const synced = await forwarder.syncNativeStatus(target.mirrorOrderId, {
        nativeStatus: terminalStatus,
        payload: { externalResolution: "synthetic-test" },
      });
      expect(synced.status).toBe(terminalStatus);
      expect(synced.authoritativeSnapshot).toMatchObject({
        nativeStatus: terminalStatus,
        externalResolution: "synthetic-test",
      });
      expect(forwarder.getOrder(target.mirrorOrderId)).toMatchObject({
        status: terminalStatus,
        lastNativeStatus: terminalStatus,
      });
      const after = snapshot(owned);
      const closedAt = new Date().toISOString();
      for (const record of [active, pending]) {
        expect(
          after.driverTasks.find((task) => task.taskId === record.task.taskId),
        ).toMatchObject({
          status: "cancelled",
          completedAt: closedAt,
        });
        expect(
          after.dispatchAssignments.find(
            (assignment) =>
              assignment.assignmentId === record.assignment.assignmentId,
          ),
        ).toMatchObject({
          status: "cancelled",
          updatedAt: closedAt,
        });
        expect(after.dispatchTraceLogs).toContainEqual(
          expect.objectContaining({
            orderId: target.mirrorOrderId,
            eventType: "forwarder.terminal_state",
            details: expect.objectContaining({
              terminalStatus,
              taskId: record.task.taskId,
              driverId: record.task.driverId,
            }),
          }),
        );
      }
      expect(
        after.dispatchTraceLogs.filter(
          (trace) => trace.eventType === "forwarder.terminal_state",
        ),
      ).toHaveLength(2);
      expect(
        after.driverTasks.find((task) => task.taskId === finished.task.taskId),
      ).toMatchObject(finished.task);
      expect(
        after.dispatchAssignments.find(
          (assignment) =>
            assignment.assignmentId === finished.assignment.assignmentId,
        ),
      ).toEqual(finished.assignment);
      expect(
        after.driverTasks.find((task) => task.taskId === unrelated.task.taskId),
      ).toMatchObject(unrelated.task);
      expect(
        after.dispatchAssignments.find(
          (assignment) =>
            assignment.assignmentId === unrelated.assignment.assignmentId,
        ),
      ).toEqual(unrelated.assignment);
      expect(forwarder.getOrder(other.mirrorOrderId).status).toBe("received");

      vi.setSystemTime(new Date("2026-01-03T00:00:00.000Z"));
      await forwarder.syncNativeStatus(target.mirrorOrderId, {
        nativeStatus: terminalStatus,
      });
      const repeated = snapshot(owned);
      expect(repeated.driverTasks).toEqual(after.driverTasks);
      expect(repeated.dispatchAssignments).toEqual(after.dispatchAssignments);
      expect(repeated.dispatchTraceLogs).toEqual(after.dispatchTraceLogs);
    },
  );

  it("confirmed_by_platform is non-terminal: retains active task, assignment and trace", async () => {
    const { owned, forwarder } = createHarness();
    const mirror = await forwarder.ingestExternalOrder({
      platformCode: PLATFORM_CODE_UBER,
      externalOrderId: "synthetic-confirmed",
      payload: { serviceBucket: "standard_taxi" },
    });
    seedOwnedState(owned, [
      seedTask(mirror.mirrorOrderId, "confirmed", "accepted"),
    ]);
    const before = snapshot(owned);
    const synced = await forwarder.syncNativeStatus(mirror.mirrorOrderId, {
      nativeStatus: "confirmed_by_platform",
    });
    expect(synced.status).toBe("confirmed_by_platform");
    const after = snapshot(owned);
    expect(after.driverTasks).toEqual(before.driverTasks);
    expect(after.dispatchAssignments).toEqual(before.dispatchAssignments);
    expect(after.dispatchTraceLogs).toEqual(before.dispatchTraceLogs);
  });
});
