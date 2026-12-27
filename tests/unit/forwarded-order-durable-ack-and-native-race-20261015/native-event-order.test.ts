import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  PLATFORM_CODE_LINE_TAXI,
  type ForwardedOrderRecord,
} from "@drts/contracts";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { ForwarderService } from "../../../apps/api/src/modules/forwarder/forwarder.service";
import { SandboxAdapter } from "../../../apps/api/src/modules/forwarder/sandbox.adapter";
import { FORWARDER_SANDBOX_FIXTURES as f } from "../../../apps/api/src/modules/forwarder/sandbox.fixtures";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";

const driverId = "drv-demo-001";
const confirm = {
  ...f.confirmedSync,
  payload: { providerSequence: 1, providerEventRef: "confirm" },
};
const cancel = {
  ...f.cancelledSync,
  payload: {
    ...f.cancelledSync.payload,
    providerSequence: 3,
    providerEventRef: "cancel",
  },
};
const done = {
  ...f.completedSync,
  payload: {
    ...f.completedSync.payload,
    providerSequence: 2,
    providerEventRef: "complete",
  },
};
const lost = {
  ...f.lostRaceSync,
  payload: { externalWinner: "SIM-other", providerSequence: 3 },
};
const conflict = { code: "FORWARDED_ORDER_ALREADY_RESOLVED" };

class LineTaxiSandboxAdapter extends SandboxAdapter {
  override readonly platformCode = PLATFORM_CODE_LINE_TAXI;
}

function create(
  repository?: unknown,
  owned?: unknown,
  extraAdapters: SandboxAdapter[] = [],
) {
  const audit = new AuditNotificationService();
  const registry = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    audit,
    new DriverProfileService(audit),
  );
  return new ForwarderService(
    registry,
    audit,
    [new SandboxAdapter(), ...extraAdapters],
    repository as never,
    owned as never,
  );
}

async function setup() {
  const s = create();
  const { mirrorOrderId: id } = await s.ingestExternalOrder(f.inboundOrder);
  await s.broadcastOrder(id, { candidateDriverIds: [driverId] });
  await s.relayDriverAccept(id, { driverId });
  return { s, id };
}

describe("C034 ordered platform outcomes in a forwarded offer", () => {
  it.each([
    ["replayed confirmation", confirm],
    ["late completion", done],
  ] as const)("keeps a cancelled offer closed after %s", async (_, late) => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, confirm, "first");
    await s.syncNativeStatus(id, cancel, "stop");
    const before = s.getOrder(id);
    await expect(s.syncNativeStatus(id, late, "first")).rejects.toMatchObject(
      conflict,
    );
    expect(s.getOrder(id)).toEqual(before);
    expect(s.getDriverTaskView(driverId, id)).toMatchObject({
      localStatus: "cancelled_by_platform",
      driverActionState: "read_only",
    });
  });

  it("does not assign an external winner's completion to the local driver", async () => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, lost);
    await expect(s.syncNativeStatus(id, done)).rejects.toMatchObject(conflict);
    expect(s.getOrder(id)).toMatchObject({
      status: "lost_race",
      authoritativeSnapshot: { externalWinner: "SIM-other" },
    });
    expect(s.getOrder(id).authoritativeSnapshot).not.toHaveProperty(
      "settlementReference",
    );
  });

  it("replays an identified event without a second mirror update and accepts a later correction", async () => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, cancel, "same");
    const before = s.getOrder(id);
    await s.syncNativeStatus(id, cancel, "same");
    expect(s.getOrder(id)).toEqual(before);
    await s.syncNativeStatus(id, {
      ...f.completedSync,
      payload: { ...f.completedSync.payload, providerSequence: 4 },
    });
    expect(s.getOrder(id)).toMatchObject({
      status: "completed_synced",
      authoritativeSnapshot: {
        providerSequence: 4,
        settlementReference: "SBX-STL-001",
      },
    });
    expect(s.getOrder(id).authoritativeSnapshot).not.toHaveProperty("reason");
  });

  it("orders UTC events within one millisecond and accepts later settlement details", async () => {
    const { s, id } = await setup();
    const timed = (n: number) => ({
      nativeStatus: "completed",
      payload: {
        providerOccurredAt: "2026-05-19T05:00:00.00000000" + n + "Z",
        settlementReference: "SIM-" + n,
      },
    });
    await s.syncNativeStatus(id, timed(2));
    await expect(s.syncNativeStatus(id, timed(1))).rejects.toMatchObject(
      conflict,
    );
    await s.syncNativeStatus(id, timed(3));
    expect(s.getOrder(id).authoritativeSnapshot.settlementReference).toBe(
      "SIM-3",
    );
  });

  it("starts a new broadcast round without keeping the old result or sequence", async () => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, lost);
    await s.broadcastOrder(id, { candidateDriverIds: [driverId] });
    await s.relayDriverAccept(id, { driverId });
    await s.syncNativeStatus(id, confirm);
    await s.syncNativeStatus(id, done);
    const row = s.getOrder(id);
    expect(row).toMatchObject({ offerEpoch: 2, status: "completed_synced" });
    expect(row.authoritativeSnapshot).not.toHaveProperty("externalWinner");
  });

  it("does not let an unsequenced callback reopen a closed offer but permits explicit reconciliation", async () => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, f.confirmedSync, "initial");
    await s.syncNativeStatus(id, f.cancelledSync);
    await expect(
      s.syncNativeStatus(id, f.confirmedSync, "initial"),
    ).rejects.toMatchObject(conflict);
    await s.reportSyncFailure(id, {
      errorCode: "SIM",
      errorMessage: "Correction pending",
      retryable: true,
    });
    await s.completeReconciliation(id, f.reconciliationComplete);
    expect(s.getOrder(id)).toMatchObject({
      status: "completed_synced",
      reconciliationJob: { status: "completed" },
    });
  });

  it("rejects an older ordered correction even when a sync failure masks cancellation", async () => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, cancel);
    await s.reportSyncFailure(id, {
      errorCode: "SIM",
      errorMessage: "Correction pending",
      retryable: true,
    });
    await expect(
      s.completeReconciliation(id, {
        ...f.reconciliationComplete,
        payload: done.payload,
      }),
    ).rejects.toMatchObject(conflict);
    expect(s.getOrder(id).reconciliationJob?.status).toBe("queued");
    await s.completeReconciliation(id, {
      ...f.reconciliationComplete,
      payload: { ...done.payload, providerSequence: 4 },
    });
    expect(s.getOrder(id).status).toBe("completed_synced");
  });

  it("uses a later sequence within the same clock tick and clears superseded completion details", async () => {
    const { s, id } = await setup();
    const providerOccurredAt = "2026-05-19T05:00:00Z";
    await s.syncNativeStatus(id, {
      ...done,
      payload: { ...done.payload, providerOccurredAt },
    });
    await s.syncNativeStatus(id, {
      ...cancel,
      payload: { ...cancel.payload, providerOccurredAt },
    });
    const snapshot = s.getOrder(id).authoritativeSnapshot;
    expect(snapshot).toMatchObject({
      nativeStatus: "cancelled_by_platform",
      providerSequence: 3,
    });
    expect(snapshot).not.toHaveProperty("settlementReference");
    expect(snapshot).not.toHaveProperty("completedAt");
  });

  it("keeps the last comparable sequence for extra details about the same result", async () => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, cancel);
    await s.syncNativeStatus(id, {
      nativeStatus: "cancelled_by_platform",
      payload: { reason: "provider-updated" },
    });
    await expect(s.syncNativeStatus(id, done)).rejects.toMatchObject(conflict);
    await s.syncNativeStatus(id, {
      ...f.completedSync,
      payload: { ...f.completedSync.payload, providerSequence: 4 },
    });
    expect(s.getOrder(id).status).toBe("completed_synced");
  });

  it("compares the locked row and retries closure of an acknowledged cancellation", async () => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, confirm);
    const outdated = s.getOrder(id);
    await s.syncNativeStatus(id, cancel);
    const current = s.getOrder(id);
    const close = vi
      .fn()
      .mockRejectedValueOnce(new Error("retry closure"))
      .mockResolvedValue(undefined);
    const persistChanges = vi.fn();
    const repo = {
      isEnabled: () => true,
      loadState: async () => ({
        forwardedOrders: [outdated],
        adapterHealth: [],
      }),
      findOrderByMirrorId: async (_: string, _tx: unknown, locked: boolean) =>
        structuredClone(locked ? current : outdated),
      withTransaction: async (
        fn: (client: { query: () => Promise<unknown> }) => Promise<unknown>,
      ) => ({
        executed: true,
        value: await fn({ query: async () => ({ rows: [] }) }),
      }),
      persistChanges,
    };
    const other = create(repo, {
      registerForwarderSource: vi.fn(),
      cancelForwarderTasks: close,
    });
    await other.onModuleInit();
    persistChanges.mockClear();
    await expect(other.syncNativeStatus(id, done)).rejects.toMatchObject(
      conflict,
    );
    await expect(other.syncNativeStatus(id, cancel)).rejects.toThrow(
      "retry closure",
    );
    await other.syncNativeStatus(id, cancel);
    expect(close).toHaveBeenCalledTimes(2);
    expect(persistChanges).not.toHaveBeenCalled();
    expect(other.getOrder(id)).toMatchObject({
      status: "cancelled_by_platform",
      updatedAt: current.updatedAt,
    } satisfies Partial<ForwardedOrderRecord>);
  });

  it("isolates outcome, sequence, and settlement across distinct orders sharing the same externalOrderId", async () => {
    const s = create(undefined, undefined, [new LineTaxiSandboxAdapter()]);
    const { mirrorOrderId: idA } = await s.ingestExternalOrder(f.inboundOrder);
    const { mirrorOrderId: idB } = await s.ingestExternalOrder({
      ...f.inboundOrder,
      platformCode: PLATFORM_CODE_LINE_TAXI,
    });
    expect(idA).not.toBe(idB);

    await s.broadcastOrder(idA, { candidateDriverIds: [driverId] });
    await s.relayDriverAccept(idA, { driverId });
    await s.broadcastOrder(idB, { candidateDriverIds: [driverId] });
    await s.relayDriverAccept(idB, { driverId });

    await s.syncNativeStatus(idA, {
      nativeStatus: "completed",
      payload: {
        providerSequence: 9,
        providerEventRef: "order-a-complete",
        settlementReference: "SIM-only-for-A",
      },
    });

    expect(s.getOrder(idA)).toMatchObject({
      status: "completed_synced",
      authoritativeSnapshot: {
        providerSequence: 9,
        settlementReference: "SIM-only-for-A",
      },
    });
    expect(s.getOrder(idB)).toMatchObject({
      status: "accept_pending",
      lastNativeStatus: null,
    });
    expect(s.getOrder(idB).authoritativeSnapshot).not.toHaveProperty(
      "settlementReference",
    );
    expect(s.getOrder(idB).authoritativeSnapshot).not.toHaveProperty(
      "providerSequence",
    );
    expect(s.getDriverTaskView(driverId, idB)).toMatchObject({
      localStatus: "accept_pending",
      driverActionState: "awaiting_platform",
    });

    await s.syncNativeStatus(idB, confirm);
    await s.syncNativeStatus(idB, {
      nativeStatus: "completed",
      payload: {
        providerSequence: 2,
        providerEventRef: "order-b-complete",
        settlementReference: "SIM-only-for-B",
      },
    });

    const listView = s.listDriverTaskViews(driverId);
    const taskA = listView.find((t) => t.taskId === idA);
    const taskB = listView.find((t) => t.taskId === idB);
    expect(taskA).toMatchObject({
      localStatus: "completed_synced",
      driverActionState: "completed",
    });
    expect(taskB).toMatchObject({
      localStatus: "completed_synced",
      driverActionState: "completed",
    });
    expect(s.getDriverTaskView(driverId, idB)).toMatchObject({
      localStatus: "completed_synced",
      driverActionState: "completed",
    });
    expect(s.getOrder(idA).authoritativeSnapshot.settlementReference).toBe(
      "SIM-only-for-A",
    );
    expect(s.getOrder(idB).authoritativeSnapshot.settlementReference).toBe(
      "SIM-only-for-B",
    );
  });

  it("retries a failed persistence write for the same status while rejecting an older event", async () => {
    const { s: seedService, id } = await setup();
    await seedService.syncNativeStatus(id, confirm);
    const store = new Map<string, ForwardedOrderRecord>([
      [id, seedService.getOrder(id)],
    ]);
    let failNextCancelWrite = true;
    const repo = {
      isEnabled: () => true,
      reportPersistenceFailure: vi.fn(),
      loadState: async () => ({
        forwardedOrders: [...store.values()].map((o) => structuredClone(o)),
        adapterHealth: [],
      }),
      findOrderByMirrorId: async (mirrorId: string) => {
        const row = store.get(mirrorId);
        return row ? structuredClone(row) : null;
      },
      withTransaction: async (
        fn: (client: { query: () => Promise<unknown> }) => Promise<unknown>,
      ) => ({
        executed: true,
        value: await fn({ query: async () => ({ rows: [] }) }),
      }),
      persistChanges: async (changes: {
        forwardedOrders?: ForwardedOrderRecord[];
      }) => {
        const order = changes.forwardedOrders?.[0];
        if (failNextCancelWrite && order?.status === "cancelled_by_platform") {
          failNextCancelWrite = false;
          throw new Error("simulated transient write failure");
        }
        for (const row of changes.forwardedOrders ?? []) {
          store.set(row.mirrorOrderId, structuredClone(row));
        }
      },
    };
    const s = create(repo);
    await s.onModuleInit();

    await expect(s.syncNativeStatus(id, cancel)).rejects.toMatchObject({
      code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
    });
    expect(s.getOrder(id)).toMatchObject({
      status: "sync_failed",
      lastNativeStatus: "cancelled_by_platform",
      lastSyncError: { code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" },
    });

    await expect(s.syncNativeStatus(id, confirm)).rejects.toMatchObject(
      conflict,
    );

    const retried = await s.syncNativeStatus(id, cancel);
    expect(retried.status).toBe("cancelled_by_platform");
    expect(s.getOrder(id)).toMatchObject({
      status: "cancelled_by_platform",
      lastNativeStatus: "cancelled_by_platform",
      lastSyncError: null,
    });
    expect(s.getDriverTaskView(driverId, id)).toMatchObject({
      localStatus: "cancelled_by_platform",
      driverActionState: "read_only",
    });
  });

  it("rejects an unsequenced confirmation rollback after completion", async () => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, f.confirmedSync);
    await s.syncNativeStatus(id, f.completedSync);
    const before = s.getOrder(id);
    await expect(s.syncNativeStatus(id, f.confirmedSync)).rejects.toMatchObject(
      conflict,
    );
    expect(s.getOrder(id)).toEqual(before);
    expect(s.getDriverTaskView(driverId, id)).toMatchObject({
      localStatus: "completed_synced",
      driverActionState: "completed",
    });
  });
});
