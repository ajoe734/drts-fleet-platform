import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type {
  DispatchAssignmentRecord,
  DriverTaskRecord,
  DispatchTraceLogRecord,
} from "../../../../packages/contracts/src/index";
import { PLATFORM_CODE_UBER } from "../../../../packages/contracts/src/platform-codes";
import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../../apps/api/src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { ForwarderService } from "../../../../apps/api/src/modules/forwarder/forwarder.service";
import { OwnedMobilityTaskEventsService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { RegulatoryRegistryService } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";

// SQL executor double only: production repository and service methods are real.
// This exercises the repository's actual upsert and loadState SQL, but does
// not simulate PG FKs, triggers or isolation (those require hosted PG CI).
function harness() {
  const assignments = new Map<string, DispatchAssignmentRecord>();
  const tasks = new Map<string, DriverTaskRecord>();
  const traces = new Map<string, DispatchTraceLogRecord>();
  const reservations = new Map<string, "held" | "released">();
  let fail = false;
  let loseCommitAck = false;
  let failRelease = false;
  let failTaskReadOnce = false;
  const writes: Array<{
    assignments: string[];
    tasks: string[];
    traces: string[];
  }> = [];
  const tables = {
    phase1_dispatch_assignments: assignments,
    phase1_driver_tasks: tasks,
    phase1_dispatch_trace_logs: traces,
  };
  let prior: {
    assignments: Map<string, DispatchAssignmentRecord>;
    tasks: Map<string, DriverTaskRecord>;
    traces: Map<string, DispatchTraceLogRecord>;
    reservations: Map<string, "held" | "released">;
  } | null = null;
  let transactionWrite: {
    assignments: string[];
    tasks: string[];
    traces: string[];
  } | null = null;
  const query = async (sql: string, args: unknown[] = []) => {
    if (sql === "BEGIN") {
      prior = {
        assignments: new Map(assignments),
        tasks: new Map(tasks),
        traces: new Map(traces),
        reservations: new Map(reservations),
      };
      transactionWrite = { assignments: [], tasks: [], traces: [] };
    } else if (sql === "ROLLBACK" && prior) {
      transactionWrite = null;
      function restore<T>(target: Map<string, T>, snapshot: Map<string, T>) {
        target.clear();
        for (const [key, value] of snapshot) target.set(key, value);
      }
      restore(assignments, prior.assignments);
      restore(tasks, prior.tasks);
      restore(traces, prior.traces);
      restore(reservations, prior.reservations);
    } else if (sql === "COMMIT") {
      if (transactionWrite) writes.push(transactionWrite);
      transactionWrite = null;
      prior = null;
      if (loseCommitAck) {
        loseCommitAck = false;
        throw new Error("commit ACK lost");
      }
    }
    const table = /ops\.(phase1_\w+)/.exec(sql)?.[1] as
      | keyof typeof tables
      | undefined;
    if (sql.includes("INSERT INTO ops.phase1_") && table && table in tables) {
      if (fail) throw new Error("workflow write failed");
      const record = JSON.parse(args.at(-1) as string);
      if (table === "phase1_dispatch_assignments") {
        assignments.set(record.assignmentId, record);
        transactionWrite!.assignments.push(record.assignmentId);
      } else if (table === "phase1_driver_tasks") {
        tasks.set(record.taskId, record);
        transactionWrite!.tasks.push(record.taskId);
      } else {
        traces.set(record.traceId, record);
        transactionWrite!.traces.push(record.traceId);
      }
    } else if (sql.includes("UPDATE ops.dispatch_resource_reservations")) {
      if (reservations.get(args[0] as string) === "held")
        reservations.set(args[0] as string, "released");
      if (failRelease) throw new Error("release failed");
      return { rows: [], rowCount: 1 };
    } else if (sql.includes("SELECT record") && table && table in tables) {
      if (table === "phase1_driver_tasks" && failTaskReadOnce) {
        failTaskReadOnce = false;
        throw new Error("task read failed");
      }
      const records = tables[table] as Map<string, unknown>;
      if (sql.includes("FOR UPDATE")) {
        const record = records.get(args[0] as string);
        return {
          rows: record ? [{ record: structuredClone(record) }] : [],
          rowCount: record ? 1 : 0,
        };
      }
      return {
        rows: [...records.values()].map((record) => ({
          record: structuredClone(record),
        })),
        rowCount: records.size,
      };
    }
    return { rows: [], rowCount: 0 };
  };
  const repository = new OwnedMobilityRepository({
    isEnabled: () => true,
    query,
    connect: async () => ({ query, release: () => undefined }),
  } as never);
  const audit = new AuditNotificationService();
  const registry = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    audit,
    new DriverProfileService(audit),
  );
  const newOwned = () =>
    new OwnedMobilityService(
      registry,
      audit,
      new CallcenterService(audit),
      new OwnedMobilityTaskEventsService(new EventEmitter() as never),
      new OpsDispatchEventsService(new EventEmitter() as never),
      repository,
    );
  const owned = newOwned();
  const newForwarder = (instance: OwnedMobilityService) =>
    new ForwarderService(registry, audit, [], undefined, instance);
  const forwarder = newForwarder(owned);
  function seed(orderId: string, id: string) {
    const task: DriverTaskRecord = {
      taskId: `task-${id}`,
      orderId,
      dispatchJobId: `job-${id}`,
      assignmentId: `assignment-${id}`,
      driverId: `driver-${id}`,
      vehicleId: `vehicle-${id}`,
      sourcePlatform: PLATFORM_CODE_UBER,
      routeProvided: false,
      waypoints: [],
      status: "accepted",
      acceptedAt: "2026-01-01T00:00:00Z",
      departedAt: null,
      arrivedPickupAt: null,
      startedAt: null,
      completedAt: null,
      actualDistanceKm: null,
      actualDurationSec: null,
      fare: null,
      proof: null,
    };
    const assignment: DispatchAssignmentRecord = {
      assignmentId: task.assignmentId,
      dispatchJobId: task.dispatchJobId,
      orderId,
      taskId: task.taskId,
      vehicleId: task.vehicleId,
      driverId: task.driverId,
      assignmentType: "metered",
      status: "accepted",
      acceptedAt: task.acceptedAt,
      rejectedAt: null,
      rejectReasonCode: null,
      createdAt: task.acceptedAt!,
      updatedAt: task.acceptedAt!,
    };
    const state = owned as unknown as {
      driverTasks: DriverTaskRecord[];
      dispatchAssignments: DispatchAssignmentRecord[];
    };
    state.driverTasks.push(structuredClone(task));
    state.dispatchAssignments.push(structuredClone(assignment));
    tasks.set(task.taskId, structuredClone(task));
    assignments.set(assignment.assignmentId, structuredClone(assignment));
    reservations.set(assignment.assignmentId, "held");
    return { task, assignment };
  }
  return {
    owned,
    newOwned,
    newForwarder,
    forwarder,
    seed,
    assignments,
    tasks,
    traces,
    reservations,
    writes,
    repository,
    setFail: (value: boolean) => {
      fail = value;
    },
    loseCommitAck: () => {
      loseCommitAck = true;
    },
    setFailRelease: (value: boolean) => {
      failRelease = value;
    },
    failTaskReadOnce: () => {
      failTaskReadOnce = true;
    },
  };
}

// Mirror-linked owned assignments are a synthetic initial state: forwarder
// ingest registers only source metadata and projects a virtual task; it does
// not create an owned order, dispatch job or assignment.
describe("terminal mirror cancellation repository contract (offline, synthetic linkage)", () => {
  it("formal ingest/broadcast projects a virtual task, not a mirror-linked owned assignment", async () => {
    const h = harness();
    const mirror = await h.forwarder.ingestExternalOrder({
      platformCode: PLATFORM_CODE_UBER,
      externalOrderId: "official-virtual",
      payload: { serviceBucket: "standard_taxi" },
    });
    await h.forwarder.broadcastOrder(mirror.mirrorOrderId, {
      candidateDriverIds: ["drv-demo-001"],
    });
    expect(h.forwarder.listDriverTaskViews("drv-demo-001")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ orderId: mirror.mirrorOrderId }),
      ]),
    );
    expect(h.owned.listOrders()).toHaveLength(0);
    expect(h.owned.getReportingSnapshot().driverTasks).toHaveLength(0);
    expect(h.owned.getReportingSnapshot().dispatchAssignments).toHaveLength(0);
    await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
      nativeStatus: "lost_race",
    });
    expect(h.writes).toHaveLength(0);
    expect((await h.repository.loadState()).dispatchAssignments).toHaveLength(
      0,
    );
  });

  it.each(["lost_race", "cancelled_by_platform"] as const)(
    "sync %s persists only matching cancellation and releases its reservation",
    async (status) => {
      const h = harness();
      const mirror = await h.forwarder.ingestExternalOrder({
        platformCode: PLATFORM_CODE_UBER,
        externalOrderId: `sync-${status}`,
        payload: {},
      });
      const other = await h.forwarder.ingestExternalOrder({
        platformCode: PLATFORM_CODE_UBER,
        externalOrderId: `other-${status}`,
        payload: {},
      });
      const matched = h.seed(mirror.mirrorOrderId, "matched");
      const unrelated = h.seed(other.mirrorOrderId, "unrelated");
      await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
        nativeStatus: status,
      });
      expect(h.writes).toHaveLength(1);
      expect(h.writes[0]).toMatchObject({
        assignments: [matched.assignment.assignmentId],
        tasks: [matched.task.taskId],
      });
      expect(h.writes[0]?.traces).toHaveLength(1);
      expect(h.assignments.get(matched.assignment.assignmentId)?.status).toBe(
        "cancelled",
      );
      expect(h.tasks.get(matched.task.taskId)?.status).toBe("cancelled");
      const reloaded = await h.repository.loadState();
      expect(
        reloaded.dispatchAssignments.find(
          (a) => a.assignmentId === matched.assignment.assignmentId,
        )?.status,
      ).toBe("cancelled");
      expect(
        reloaded.driverTasks.find((t) => t.taskId === matched.task.taskId)
          ?.status,
      ).toBe("cancelled");
      expect(reloaded.dispatchTraceLogs).toHaveLength(1);
      expect([...h.traces.values()][0]).toMatchObject({
        orderId: mirror.mirrorOrderId,
        eventType: "forwarder.terminal_state",
      });
      expect(h.reservations.get(matched.assignment.assignmentId)).toBe(
        "released",
      );
      expect(h.reservations.get(unrelated.assignment.assignmentId)).toBe(
        "held",
      );
      expect(h.assignments.get(unrelated.assignment.assignmentId)?.status).toBe(
        "accepted",
      );
      expect(h.tasks.get(unrelated.task.taskId)?.status).toBe("accepted");
      await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
        nativeStatus: status,
      });
      expect(h.writes).toHaveLength(1);
    },
  );

  it.each(["lost_race", "cancelled_by_platform"] as const)(
    "reconciliation %s retries after workflow failure without mutating memory or releasing resources",
    async (status) => {
      const h = harness();
      const mirror = await h.forwarder.ingestExternalOrder({
        platformCode: PLATFORM_CODE_UBER,
        externalOrderId: "reconcile",
        payload: {},
      });
      const matched = h.seed(mirror.mirrorOrderId, "retry");
      await h.forwarder.engageManualFallback(mirror.mirrorOrderId, {
        reason: "test-reconciliation",
      });
      h.setFail(true);
      await expect(
        h.forwarder.completeReconciliation(mirror.mirrorOrderId, {
          nativeStatus: status,
          mismatchCount: 0,
        }),
      ).rejects.toThrow("workflow write failed");
      // The mirror ACK precedes owned cancellation; retry the same terminal event.
      expect(h.forwarder.getOrder(mirror.mirrorOrderId).status).toBe(status);
      expect(
        h.owned
          .getReportingSnapshot()
          .driverTasks.find((t) => t.taskId === matched.task.taskId)?.status,
      ).toBe("accepted");
      expect(
        h.owned
          .getReportingSnapshot()
          .dispatchAssignments.find(
            (a) => a.assignmentId === matched.assignment.assignmentId,
          )?.status,
      ).toBe("accepted");
      expect(h.owned.getReportingSnapshot().dispatchTraceLogs).toHaveLength(0);
      expect(h.reservations.get(matched.assignment.assignmentId)).toBe("held");
      h.setFail(false);
      await h.forwarder.completeReconciliation(mirror.mirrorOrderId, {
        nativeStatus: status,
        mismatchCount: 0,
      });
      expect(h.writes).toHaveLength(1);
      expect(h.assignments.get(matched.assignment.assignmentId)?.status).toBe(
        "cancelled",
      );
      expect(h.reservations.get(matched.assignment.assignmentId)).toBe(
        "released",
      );
      const reloaded = await h.repository.loadState();
      expect(
        reloaded.dispatchAssignments.find(
          (a) => a.assignmentId === matched.assignment.assignmentId,
        )?.status,
      ).toBe("cancelled");
      expect(reloaded.dispatchTraceLogs[0]?.details).toMatchObject({
        terminalStatus: status,
      });
    },
  );

  it.each(["sync", "reconciliation"] as const)(
    "%s rejects mismatched linked resources for both terminal statuses",
    async (entry) => {
      for (const status of ["lost_race", "cancelled_by_platform"] as const) {
        for (const mismatch of [
          "driverId",
          "vehicleId",
          "dispatchJobId",
          "status",
        ] as const) {
          const h = harness();
          const mirror = await h.forwarder.ingestExternalOrder({
            platformCode: PLATFORM_CODE_UBER,
            externalOrderId: `${entry}-${status}-${mismatch}`,
            payload: {},
          });
          const { assignment, task } = h.seed(mirror.mirrorOrderId, mismatch);
          const stored = h.tasks.get(task.taskId);
          if (!stored) throw new Error("missing seeded task");
          if (mismatch === "status") stored.status = "pending_acceptance";
          else stored[mismatch] = `different-${mismatch}`;
          // Force a fresh projection, so the mismatch is not masked by a stale cache.
          await h.owned.onModuleInit();
          if (entry === "reconciliation") {
            await h.forwarder.engageManualFallback(mirror.mirrorOrderId, {
              reason: "test",
            });
            await h.forwarder.completeReconciliation(mirror.mirrorOrderId, {
              nativeStatus: status,
              mismatchCount: 0,
            });
          } else {
            await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
              nativeStatus: status,
            });
          }
          expect(h.assignments.get(assignment.assignmentId)?.status).toBe(
            "accepted",
          );
          expect(h.reservations.get(assignment.assignmentId)).toBe("held");
          expect(
            (await h.repository.loadState()).dispatchAssignments.find(
              (item) => item.assignmentId === assignment.assignmentId,
            )?.status,
          ).toBe("accepted");
        }
      }
    },
  );

  it.each(["sync", "reconciliation"] as const)(
    "%s fences stale completed rows and deduplicates committed retries",
    async (entry) => {
      for (const status of ["lost_race", "cancelled_by_platform"] as const) {
        const h = harness();
        const mirror = await h.forwarder.ingestExternalOrder({
          platformCode: PLATFORM_CODE_UBER,
          externalOrderId: `${entry}-${status}-stale`,
          payload: {},
        });
        const { assignment, task } = h.seed(mirror.mirrorOrderId, "stale");
        await h.owned.onModuleInit();
        const storedAssignment = h.assignments.get(assignment.assignmentId);
        const storedTask = h.tasks.get(task.taskId);
        if (!storedAssignment || !storedTask) throw new Error("missing rows");
        storedAssignment.status = "completed";
        storedTask.status = "completed";
        h.reservations.set(assignment.assignmentId, "released");
        if (entry === "reconciliation") {
          await h.forwarder.engageManualFallback(mirror.mirrorOrderId, {
            reason: "test",
          });
          await h.forwarder.completeReconciliation(mirror.mirrorOrderId, {
            nativeStatus: status,
            mismatchCount: 0,
          });
        } else
          await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
            nativeStatus: status,
          });
        expect(h.assignments.get(assignment.assignmentId)?.status).toBe(
          "completed",
        );
        expect(h.tasks.get(task.taskId)?.status).toBe("completed");
        expect(h.traces.size).toBe(0);
        expect(h.writes.every((write) => write.traces.length === 0)).toBe(true);
        expect(
          h.owned.getActiveDispatchAssignmentForOrder(mirror.mirrorOrderId),
        ).toBeNull();
        expect(
          h.owned.getActiveDriverTaskForAssignment(assignment.assignmentId),
        ).toBeNull();
      }
    },
  );

  it.each(["sync", "reconciliation"] as const)(
    "%s does not duplicate trace after lost COMMIT ACK",
    async (entry) => {
      const h = harness();
      const mirror = await h.forwarder.ingestExternalOrder({
        platformCode: PLATFORM_CODE_UBER,
        externalOrderId: `${entry}-ack`,
        payload: {},
      });
      const { assignment } = h.seed(mirror.mirrorOrderId, "ack");
      if (entry === "reconciliation")
        await h.forwarder.engageManualFallback(mirror.mirrorOrderId, {
          reason: "test",
        });
      h.loseCommitAck();
      if (entry === "reconciliation") {
        await expect(
          h.forwarder.completeReconciliation(mirror.mirrorOrderId, {
            nativeStatus: "lost_race",
            mismatchCount: 0,
          }),
        ).rejects.toThrow("commit ACK lost");
        await h.forwarder.completeReconciliation(mirror.mirrorOrderId, {
          nativeStatus: "lost_race",
          mismatchCount: 0,
        });
      } else {
        await expect(
          h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
            nativeStatus: "lost_race",
          }),
        ).rejects.toThrow("commit ACK lost");
        await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
          nativeStatus: "lost_race",
        });
      }
      expect(h.traces.size).toBe(1);
      expect(h.assignments.get(assignment.assignmentId)?.status).toBe(
        "cancelled",
      );
    },
  );

  it.each(["lost_race", "cancelled_by_platform"] as const)(
    "two service instances loaded before %s only persist one closure/trace",
    async (status) => {
      const h = harness();
      const mirror = await h.forwarder.ingestExternalOrder({
        platformCode: PLATFORM_CODE_UBER,
        externalOrderId: `two-${status}`,
        payload: {},
      });
      const { assignment } = h.seed(mirror.mirrorOrderId, "two");
      const second = h.newOwned();
      await h.owned.onModuleInit();
      await second.onModuleInit();
      await h.owned.cancelForwarderTasks(mirror.mirrorOrderId, status);
      await second.cancelForwarderTasks(mirror.mirrorOrderId, status);
      expect(h.traces.size).toBe(1);
      expect(h.writes.filter((write) => write.traces.length > 0)).toHaveLength(
        1,
      );
      expect(h.reservations.get(assignment.assignmentId)).toBe("released");
    },
  );

  it("release failure rolls back the workflow and a retry closes exactly once", async () => {
    const h = harness();
    const mirror = await h.forwarder.ingestExternalOrder({
      platformCode: PLATFORM_CODE_UBER,
      externalOrderId: "release-rollback",
      payload: {},
    });
    const { assignment, task } = h.seed(mirror.mirrorOrderId, "release");
    h.setFailRelease(true);
    await expect(
      h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
        nativeStatus: "lost_race",
      }),
    ).rejects.toThrow("release failed");
    expect(h.traces.size).toBe(0);
    expect(h.assignments.get(assignment.assignmentId)?.status).toBe("accepted");
    expect(h.tasks.get(task.taskId)?.status).toBe("accepted");
    expect(h.reservations.get(assignment.assignmentId)).toBe("held");
    expect(
      h.owned.getActiveDispatchAssignmentForOrder(mirror.mirrorOrderId)?.status,
    ).toBe("accepted");
    expect(
      h.owned.getActiveDriverTaskForAssignment(assignment.assignmentId)?.status,
    ).toBe("accepted");
    h.setFailRelease(false);
    await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
      nativeStatus: "lost_race",
    });
    expect(h.traces.size).toBe(1);
    expect(h.reservations.get(assignment.assignmentId)).toBe("released");
  });

  it("nonterminal sync leaves owned task, assignment and reservation untouched", async () => {
    const h = harness();
    const mirror = await h.forwarder.ingestExternalOrder({
      platformCode: PLATFORM_CODE_UBER,
      externalOrderId: "nonterminal",
      payload: {},
    });
    const matched = h.seed(mirror.mirrorOrderId, "nonterminal");
    await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
      nativeStatus: "confirmed_by_platform",
    });
    expect(h.writes).toHaveLength(0);
    expect(h.reservations.get(matched.assignment.assignmentId)).toBe("held");
    expect(
      (await h.repository.loadState()).driverTasks.find(
        (t) => t.taskId === matched.task.taskId,
      )?.status,
    ).toBe("accepted");
  });

  it.each(["sync", "reconciliation"] as const)(
    "%s discovers durable tasks after an init read failure, and retries a failed discovery",
    async (entry) => {
      for (const status of ["lost_race", "cancelled_by_platform"] as const) {
        const h = harness();
        const fresh = h.newOwned();
        const forwarder = h.newForwarder(fresh);
        const mirror = await forwarder.ingestExternalOrder({
          platformCode: PLATFORM_CODE_UBER,
          externalOrderId: `init-${entry}-${status}`,
          payload: {},
        });
        const { assignment, task } = h.seed(mirror.mirrorOrderId, "init");
        h.failTaskReadOnce();
        await fresh.onModuleInit();
        if (entry === "reconciliation")
          await forwarder.engageManualFallback(mirror.mirrorOrderId, {
            reason: "test",
          });
        h.failTaskReadOnce();
        if (entry === "reconciliation")
          await expect(
            forwarder.completeReconciliation(mirror.mirrorOrderId, {
              nativeStatus: status,
              mismatchCount: 0,
            }),
          ).rejects.toThrow("task read failed");
        else
          await expect(
            forwarder.syncNativeStatus(mirror.mirrorOrderId, {
              nativeStatus: status,
            }),
          ).rejects.toThrow("task read failed");
        expect(h.writes).toHaveLength(0);
        if (entry === "reconciliation")
          await forwarder.completeReconciliation(mirror.mirrorOrderId, {
            nativeStatus: status,
            mismatchCount: 0,
          });
        else
          await forwarder.syncNativeStatus(mirror.mirrorOrderId, {
            nativeStatus: status,
          });
        expect(h.tasks.get(task.taskId)?.status).toBe("cancelled");
        expect(h.assignments.get(assignment.assignmentId)?.status).toBe(
          "cancelled",
        );
        expect(h.reservations.get(assignment.assignmentId)).toBe("released");
        expect(h.traces.size).toBe(1);
        expect(h.writes).toHaveLength(1);
        if (entry === "reconciliation")
          await forwarder.completeReconciliation(mirror.mirrorOrderId, {
            nativeStatus: status,
            mismatchCount: 0,
          });
        else
          await forwarder.syncNativeStatus(mirror.mirrorOrderId, {
            nativeStatus: status,
          });
        expect(h.traces.size).toBe(1);
        expect(h.writes).toHaveLength(1);
        expect(
          fresh.getActiveDispatchAssignmentForOrder(mirror.mirrorOrderId),
        ).toBeNull();
        expect(
          fresh.getActiveDriverTaskForAssignment(assignment.assignmentId),
        ).toBeNull();
      }
    },
  );

  it.each(["sync", "reconciliation"] as const)(
    "%s refreshes stale active getters only after committed closure",
    async (entry) => {
      for (const status of ["lost_race", "cancelled_by_platform"] as const) {
        for (const mode of ["ack", "other-instance"] as const) {
          const h = harness();
          const mirror = await h.forwarder.ingestExternalOrder({
            platformCode: PLATFORM_CODE_UBER,
            externalOrderId: `refresh-${entry}-${status}-${mode}`,
            payload: {},
          });
          const { assignment, task } = h.seed(mirror.mirrorOrderId, "refresh");
          const second = h.newOwned();
          await second.onModuleInit();
          if (entry === "reconciliation")
            await h.forwarder.engageManualFallback(mirror.mirrorOrderId, {
              reason: "test",
            });
          if (mode === "ack") {
            h.loseCommitAck();
            await expect(
              entry === "sync"
                ? h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
                    nativeStatus: status,
                  })
                : h.forwarder.completeReconciliation(mirror.mirrorOrderId, {
                    nativeStatus: status,
                    mismatchCount: 0,
                  }),
            ).rejects.toThrow("commit ACK lost");
          } else {
            await second.cancelForwarderTasks(mirror.mirrorOrderId, status);
          }
          expect(
            h.owned.getActiveDispatchAssignmentForOrder(mirror.mirrorOrderId)
              ?.status,
          ).toBe("accepted");
          if (entry === "sync")
            await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
              nativeStatus: status,
            });
          else
            await h.forwarder.completeReconciliation(mirror.mirrorOrderId, {
              nativeStatus: status,
              mismatchCount: 0,
            });
          expect(
            h.owned.getActiveDispatchAssignmentForOrder(mirror.mirrorOrderId),
          ).toBeNull();
          expect(
            h.owned.getActiveDriverTaskForAssignment(assignment.assignmentId),
          ).toBeNull();
          expect(
            h.owned
              .getReportingSnapshot()
              .driverTasks.find((t) => t.taskId === task.taskId)?.status,
          ).toBe("cancelled");
          expect(
            h.owned
              .getReportingSnapshot()
              .dispatchAssignments.find(
                (a) => a.assignmentId === assignment.assignmentId,
              )?.status,
          ).toBe("cancelled");
          expect(h.traces.size).toBe(1);
          expect(h.reservations.get(assignment.assignmentId)).toBe("released");
          expect(
            h.writes.filter((write) => write.traces.length > 0),
          ).toHaveLength(1);
          expect(
            h.writes.every(
              (write) => write.assignments.length === write.tasks.length,
            ),
          ).toBe(true);
        }
      }
    },
  );

  it.each(["sync", "reconciliation"] as const)(
    "%s closes own active task even when a cross-order assignment is terminal",
    async (entry) => {
      for (const status of ["lost_race", "cancelled_by_platform"] as const) {
        for (const foreignStatus of ["accepted", "completed"] as const) {
          const h = harness();
          const a = await h.forwarder.ingestExternalOrder({
            platformCode: PLATFORM_CODE_UBER,
            externalOrderId: `cross-a-${entry}-${status}-${foreignStatus}`,
            payload: {},
          });
          const b = await h.forwarder.ingestExternalOrder({
            platformCode: PLATFORM_CODE_UBER,
            externalOrderId: `cross-b-${entry}-${status}-${foreignStatus}`,
            payload: {},
          });
          const own = h.seed(a.mirrorOrderId, "A");
          const foreign = h.seed(b.mirrorOrderId, "B");
          h.assignments.delete(own.assignment.assignmentId);
          h.reservations.delete(own.assignment.assignmentId);
          const task = h.tasks.get(own.task.taskId);
          const foreignAssignment = h.assignments.get(
            foreign.assignment.assignmentId,
          );
          if (!task || !foreignAssignment)
            throw new Error("missing seeded rows");
          task.assignmentId = foreign.assignment.assignmentId;
          foreignAssignment.status = foreignStatus;
          if (foreignStatus === "completed")
            h.reservations.set(foreign.assignment.assignmentId, "released");
          await h.owned.onModuleInit();
          if (entry === "reconciliation") {
            await h.forwarder.engageManualFallback(a.mirrorOrderId, {
              reason: "test",
            });
            await h.forwarder.completeReconciliation(a.mirrorOrderId, {
              nativeStatus: status,
              mismatchCount: 0,
            });
          } else
            await h.forwarder.syncNativeStatus(a.mirrorOrderId, {
              nativeStatus: status,
            });
          expect(h.tasks.get(own.task.taskId)?.status).toBe("cancelled");
          expect(h.traces.size).toBe(1);
          expect(
            h.assignments.get(foreign.assignment.assignmentId)?.status,
          ).toBe(foreignStatus);
          expect(h.reservations.get(foreign.assignment.assignmentId)).toBe(
            foreignStatus === "accepted" ? "held" : "released",
          );
          expect(h.tasks.get(foreign.task.taskId)?.status).toBe("accepted");
          if (entry === "reconciliation")
            await h.forwarder.completeReconciliation(a.mirrorOrderId, {
              nativeStatus: status,
              mismatchCount: 0,
            });
          else
            await h.forwarder.syncNativeStatus(a.mirrorOrderId, {
              nativeStatus: status,
            });
          expect(h.traces.size).toBe(1);
          expect(
            h.assignments.get(foreign.assignment.assignmentId)?.status,
          ).toBe(foreignStatus);
        }
      }
    },
  );

  it("a task with an unrelated assignment ID cannot close or release that assignment", async () => {
    const h = harness();
    const mirror = await h.forwarder.ingestExternalOrder({
      platformCode: PLATFORM_CODE_UBER,
      externalOrderId: "mismatch",
      payload: {},
    });
    const matched = h.seed(mirror.mirrorOrderId, "mismatch");
    const stored = h.assignments.get(matched.assignment.assignmentId);
    if (!stored) throw new Error("missing seeded assignment");
    stored.taskId = "some-other-task";
    await h.forwarder.syncNativeStatus(mirror.mirrorOrderId, {
      nativeStatus: "lost_race",
    });
    expect(h.writes[0]).toMatchObject({
      assignments: [],
      tasks: [matched.task.taskId],
    });
    expect(h.reservations.get(matched.assignment.assignmentId)).toBe("held");
    expect(
      (await h.repository.loadState()).dispatchAssignments[0]?.status,
    ).toBe("accepted");
  });
});
