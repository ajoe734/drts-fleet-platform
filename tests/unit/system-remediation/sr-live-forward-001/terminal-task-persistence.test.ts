import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { DispatchAssignmentRecord, DriverTaskRecord, DispatchTraceLogRecord } from "../../../../packages/contracts/src/index";
import { PLATFORM_CODE_UBER } from "../../../../packages/contracts/src/platform-codes";
import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../../apps/api/src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { ForwarderService } from "../../../../apps/api/src/modules/forwarder/forwarder.service";
import { OwnedMobilityTaskEventsService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import type { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { RegulatoryRegistryService } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";

// Contract double for the production repository methods; no PostgreSQL is started here.
// The service's real cancellation method must supply the assignment/task/trace
// in one workflow write, followed by a fenced reservation release.
function harness() {
  const assignments = new Map<string, DispatchAssignmentRecord>();
  const tasks = new Map<string, DriverTaskRecord>();
  const traces = new Map<string, DispatchTraceLogRecord>();
  const reservations = new Map<string, "held" | "released">();
  let fail = false;
  const writes: Array<{ assignments: string[]; tasks: string[]; traces: string[] }> = [];
  const repository = {
    isEnabled: () => true,
    withTransaction: async (work: (tx: object) => Promise<unknown>) => {
      // Copy-on-write transaction simulation, including rollback of reservation state.
      const before = new Map(reservations);
      try { return await work({}); }
      catch (error) { reservations.clear(); for (const [id, value] of before) reservations.set(id, value); throw error; }
    },
    persistOrderWorkflow: async (_tx: object, changes: {
      dispatchAssignments?: DispatchAssignmentRecord[];
      driverTasks?: DriverTaskRecord[];
      dispatchTraceLogs?: DispatchTraceLogRecord[];
    }) => {
      if (fail) throw new Error("workflow write failed");
      writes.push({
        assignments: (changes.dispatchAssignments ?? []).map((a) => a.assignmentId),
        tasks: (changes.driverTasks ?? []).map((t) => t.taskId),
        traces: (changes.dispatchTraceLogs ?? []).map((t) => t.traceId),
      });
      for (const a of changes.dispatchAssignments ?? []) assignments.set(a.assignmentId, structuredClone(a));
      for (const t of changes.driverTasks ?? []) tasks.set(t.taskId, structuredClone(t));
      for (const t of changes.dispatchTraceLogs ?? []) traces.set(t.traceId, structuredClone(t));
    },
    releaseDispatchResourceReservations: async (id: string) => { reservations.set(id, "released"); return 1; },
    reportPersistenceFailure: vi.fn(),
  };
  const audit = new AuditNotificationService();
  const registry = new RegulatoryRegistryService(new OpsDispatchEventsService(new EventEmitter() as never), audit, new DriverProfileService(audit));
  const owned = new OwnedMobilityService(registry, audit, new CallcenterService(audit), new OwnedMobilityTaskEventsService(new EventEmitter() as never), new OpsDispatchEventsService(new EventEmitter() as never), repository as unknown as OwnedMobilityRepository);
  const forwarder = new ForwarderService(registry, audit, [], undefined, owned);
  function seed(orderId: string, id: string) {
    const task: DriverTaskRecord = {
      taskId: `task-${id}`, orderId, dispatchJobId: `job-${id}`, assignmentId: `assignment-${id}`,
      driverId: `driver-${id}`, vehicleId: `vehicle-${id}`, sourcePlatform: PLATFORM_CODE_UBER,
      routeProvided: false, waypoints: [], status: "accepted", acceptedAt: "2026-01-01T00:00:00Z",
      departedAt: null, arrivedPickupAt: null, startedAt: null, completedAt: null,
      actualDistanceKm: null, actualDurationSec: null, fare: null, proof: null,
    };
    const assignment: DispatchAssignmentRecord = {
      assignmentId: task.assignmentId, dispatchJobId: task.dispatchJobId, orderId,
      taskId: task.taskId, vehicleId: task.vehicleId, driverId: task.driverId,
      assignmentType: "metered", status: "accepted", acceptedAt: task.acceptedAt,
      rejectedAt: null, rejectReasonCode: null, createdAt: task.acceptedAt!, updatedAt: task.acceptedAt!,
    };
    const state = owned as unknown as { driverTasks: DriverTaskRecord[]; dispatchAssignments: DispatchAssignmentRecord[] };
    state.driverTasks.push(structuredClone(task));
    state.dispatchAssignments.push(structuredClone(assignment));
    tasks.set(task.taskId, structuredClone(task));
    assignments.set(assignment.assignmentId, structuredClone(assignment));
    reservations.set(assignment.assignmentId, "held");
    return { task, assignment };
  }
  return { owned, forwarder, seed, assignments, tasks, traces, reservations, writes, repository, setFail: (value: boolean) => { fail = value; } };
}

// Mirror-linked owned assignments are a synthetic initial state: forwarder
// ingest registers only source metadata and projects a virtual task; it does
// not create an owned order, dispatch job or assignment.
describe("terminal mirror cancellation repository contract (offline, synthetic linkage)", () => {
  it.each(["lost_race", "cancelled_by_platform"] as const)("sync %s persists only matching cancellation and releases its reservation", async (status) => {
    const h = harness();
    const mirror = await h.forwarder.ingestExternalOrder({ platformCode: PLATFORM_CODE_UBER, externalOrderId: `sync-${status}`, payload: {} });
    const other = await h.forwarder.ingestExternalOrder({ platformCode: PLATFORM_CODE_UBER, externalOrderId: `other-${status}`, payload: {} });
    const matched = h.seed(mirror.mirrorOrderId, "matched");
    const unrelated = h.seed(other.mirrorOrderId, "unrelated");
    await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, { nativeStatus: status });
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0]).toMatchObject({ assignments: [matched.assignment.assignmentId], tasks: [matched.task.taskId] });
    expect(h.writes[0].traces).toHaveLength(1);
    expect(h.assignments.get(matched.assignment.assignmentId)?.status).toBe("cancelled");
    expect(h.tasks.get(matched.task.taskId)?.status).toBe("cancelled");
    expect([...h.traces.values()][0]).toMatchObject({ orderId: mirror.mirrorOrderId, eventType: "forwarder.terminal_state" });
    expect(h.reservations.get(matched.assignment.assignmentId)).toBe("released");
    expect(h.reservations.get(unrelated.assignment.assignmentId)).toBe("held");
    expect(h.assignments.get(unrelated.assignment.assignmentId)?.status).toBe("accepted");
    expect(h.tasks.get(unrelated.task.taskId)?.status).toBe("accepted");
    await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, { nativeStatus: status });
    expect(h.writes).toHaveLength(1);
  });

  it("reconciliation retries after workflow failure without mutating memory or releasing resources", async () => {
    const h = harness();
    const mirror = await h.forwarder.ingestExternalOrder({ platformCode: PLATFORM_CODE_UBER, externalOrderId: "reconcile", payload: {} });
    const matched = h.seed(mirror.mirrorOrderId, "retry");
    const state = h.forwarder as unknown as { forwardedOrders: Array<{ reconciliationJob: unknown }> };
    state.forwardedOrders[0].reconciliationJob = {
      reconciliationJobId: "job-reconcile", mirrorOrderId: mirror.mirrorOrderId,
      status: "queued", reason: "sync_error", createdAt: new Date().toISOString(),
      completedAt: null, mismatchCount: null, notes: null,
    };
    h.setFail(true);
    await expect(h.forwarder.completeReconciliation(mirror.mirrorOrderId, { nativeStatus: "cancelled_by_platform", mismatchCount: 0 })).rejects.toThrow("workflow write failed");
    expect(h.owned.getReportingSnapshot().driverTasks.find((t) => t.taskId === matched.task.taskId)?.status).toBe("accepted");
    expect(h.owned.getReportingSnapshot().dispatchAssignments.find((a) => a.assignmentId === matched.assignment.assignmentId)?.status).toBe("accepted");
    expect(h.owned.getReportingSnapshot().dispatchTraceLogs).toHaveLength(0);
    expect(h.reservations.get(matched.assignment.assignmentId)).toBe("held");
    h.setFail(false);
    await h.forwarder.completeReconciliation(mirror.mirrorOrderId, { nativeStatus: "cancelled_by_platform", mismatchCount: 0 });
    expect(h.writes).toHaveLength(1);
    expect(h.assignments.get(matched.assignment.assignmentId)?.status).toBe("cancelled");
    expect(h.reservations.get(matched.assignment.assignmentId)).toBe("released");
  });
});
