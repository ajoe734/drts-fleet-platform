import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  PLATFORM_CODE_LINE_TAXI,
  type ForwardedOrderRecord,
} from "@drts/contracts";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { ForwarderController } from "../../../apps/api/src/modules/forwarder/forwarder.controller";
import { ForwarderRepository } from "../../../apps/api/src/modules/forwarder/forwarder.repository";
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

  it("rejects stale completed #2 after cancelled #3 and ACK_UNCERTAIN completed #4 across service reload, while allowing #4 retry", async () => {
    const { s: seedService, id } = await setup();
    await seedService.syncNativeStatus(id, confirm);
    await seedService.syncNativeStatus(id, cancel);
    const store = new Map<string, ForwardedOrderRecord>([
      [id, seedService.getOrder(id)],
    ]);
    let failNextCompletedWrite = true;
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
        if (failNextCompletedWrite && order?.status === "completed_synced") {
          failNextCompletedWrite = false;
          throw new Error("simulated transient completed write failure");
        }
        for (const row of changes.forwardedOrders ?? []) {
          store.set(row.mirrorOrderId, structuredClone(row));
        }
      },
    };
    const writer = create(repo);
    await writer.onModuleInit();

    const ok4 = {
      ...f.completedSync,
      payload: {
        ...f.completedSync.payload,
        providerSequence: 4,
        providerEventRef: "ok-4",
        settlementReference: "SIM-4",
      },
    };
    const stale2 = {
      ...f.completedSync,
      payload: {
        ...f.completedSync.payload,
        providerSequence: 2,
        providerEventRef: "stale-2",
        settlementReference: "SIM-2",
      },
    };

    await expect(writer.syncNativeStatus(id, ok4)).rejects.toMatchObject({
      code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
    });
    expect(store.get(id)).toMatchObject({
      status: "sync_failed",
      reconciliationJob: { status: "queued" },
      lastSyncError: {
        code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
        payload: { recordedPlatformOutcome: "cancelled_by_platform" },
      },
    });

    const reloaded = create(repo);
    await reloaded.onModuleInit();

    await expect(reloaded.syncNativeStatus(id, stale2)).rejects.toMatchObject(
      conflict,
    );
    expect(store.get(id)).toMatchObject({
      status: "sync_failed",
      reconciliationJob: { status: "queued" },
    });
    expect(store.get(id)?.authoritativeSnapshot.settlementReference).not.toBe(
      "SIM-2",
    );
    expect(reloaded.getDriverTaskView(driverId, id)).toMatchObject({
      localStatus: "sync_failed",
    });

    await expect(
      reloaded.completeReconciliation(id, {
        ...f.reconciliationComplete,
        payload: stale2.payload,
      }),
    ).rejects.toMatchObject(conflict);
    expect(store.get(id)).toMatchObject({
      status: "sync_failed",
      reconciliationJob: { status: "queued" },
    });

    const retried = await reloaded.syncNativeStatus(id, ok4);
    expect(retried.status).toBe("completed_synced");
    expect(store.get(id)).toMatchObject({
      status: "completed_synced",
      reconciliationJob: { status: "completed" },
      authoritativeSnapshot: { settlementReference: "SIM-4" },
    });
    expect(reloaded.getDriverTaskView(driverId, id)).toMatchObject({
      localStatus: "completed_synced",
      driverActionState: "completed",
    });
  });

  it("rejects stale completed #2 after completed #3 and ACK_UNCERTAIN completed #4 across reload, while allowing #4 retry", async () => {
    const { s: seedService, id } = await setup();
    await seedService.syncNativeStatus(id, confirm);
    const settlement = (seq: number) => ({
      ...f.completedSync,
      payload: {
        ...f.completedSync.payload,
        providerSequence: seq,
        providerEventRef: "event-" + seq,
        settlementReference: "SIM-SETTLE-" + seq,
      },
    });
    await seedService.syncNativeStatus(id, settlement(3), "w05-seq-3");
    const store = new Map<string, ForwardedOrderRecord>([
      [id, seedService.getOrder(id)],
    ]);
    let failNextCompletedWrite = true;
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
        if (failNextCompletedWrite && order?.status === "completed_synced") {
          failNextCompletedWrite = false;
          throw new Error("simulated transient completed write failure");
        }
        for (const row of changes.forwardedOrders ?? []) {
          store.set(row.mirrorOrderId, structuredClone(row));
        }
      },
    };
    const writer = create(repo);
    await writer.onModuleInit();

    await expect(
      writer.syncNativeStatus(id, settlement(4), "w05-seq-4"),
    ).rejects.toMatchObject({
      code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
    });

    const reloaded = create(repo);
    await reloaded.onModuleInit();

    await expect(
      reloaded.syncNativeStatus(id, settlement(2), "w05-seq-2"),
    ).rejects.toMatchObject(conflict);
    expect(store.get(id)).toMatchObject({
      status: "sync_failed",
      reconciliationJob: { status: "queued" },
    });
    expect(store.get(id)?.authoritativeSnapshot.settlementReference).not.toBe(
      "SIM-SETTLE-2",
    );

    const retried = await reloaded.syncNativeStatus(
      id,
      settlement(4),
      "w05-seq-4",
    );
    expect(retried.status).toBe("completed_synced");
    expect(store.get(id)).toMatchObject({
      status: "completed_synced",
      authoritativeSnapshot: { settlementReference: "SIM-SETTLE-4" },
    });
  });

  it("retains mixed sequence and timestamp watermarks without copying historical fields onto later payloads", async () => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, {
      nativeStatus: "completed",
      payload: {
        providerSequence: 5,
        providerOccurredAt: "2026-05-19T05:05:00Z",
        settlementReference: "SIM-5",
      },
    });
    await s.syncNativeStatus(id, {
      nativeStatus: "completed",
      payload: {
        providerSequence: 6,
        settlementReference: "SIM-6",
      },
    });
    expect(s.getOrder(id).authoritativeSnapshot).toMatchObject({
      providerSequence: 6,
      settlementReference: "SIM-6",
    });
    expect(s.getOrder(id).authoritativeSnapshot).not.toHaveProperty(
      "providerOccurredAt",
    );

    await expect(
      s.syncNativeStatus(id, {
        nativeStatus: "completed",
        payload: {
          providerOccurredAt: "2026-05-19T05:04:00Z",
          settlementReference: "SIM-4",
        },
      }),
    ).rejects.toMatchObject(conflict);
    expect(s.getOrder(id).authoritativeSnapshot.settlementReference).toBe(
      "SIM-6",
    );
  });

  it("tracks seen providerEventRefs per round, rejects superseded ref A after B, keeps B idempotent, and resets on new broadcast", async () => {
    const { s, id } = await setup();
    const refA = {
      nativeStatus: "completed",
      payload: { providerEventRef: "A", settlementReference: "SIM-A" },
    };
    const refB = {
      nativeStatus: "completed",
      payload: { providerEventRef: "B", settlementReference: "SIM-B" },
    };
    await s.syncNativeStatus(id, refA);
    await s.syncNativeStatus(id, refB);
    const afterB = s.getOrder(id);

    await expect(s.syncNativeStatus(id, refA)).rejects.toMatchObject(conflict);
    expect(s.getOrder(id).authoritativeSnapshot.settlementReference).toBe(
      "SIM-B",
    );

    await s.syncNativeStatus(id, refB);
    expect(s.getOrder(id)).toEqual(afterB);

    await s.broadcastOrder(id, { candidateDriverIds: [driverId] });
    await s.relayDriverAccept(id, { driverId });
    await s.syncNativeStatus(id, {
      nativeStatus: "completed",
      payload: {
        providerEventRef: "A",
        settlementReference: "SIM-ROUND-2-A",
      },
    });
    expect(s.getOrder(id)).toMatchObject({
      offerEpoch: 2,
      status: "completed_synced",
      authoritativeSnapshot: { settlementReference: "SIM-ROUND-2-A" },
    });
  });

  it("accepts sequence-only completion #4 after timestamp-only cancel update while rejecting sequence #2", async () => {
    const { s, id } = await setup();
    await s.syncNativeStatus(id, {
      nativeStatus: "cancelled_by_platform",
      payload: {
        providerSequence: 3,
        providerOccurredAt: "2026-05-19T05:05:00Z",
        reason: "r1",
      },
    });
    await s.syncNativeStatus(id, {
      nativeStatus: "cancelled_by_platform",
      payload: {
        providerOccurredAt: "2026-05-19T05:06:00Z",
        reason: "r2",
      },
    });
    expect(s.getOrder(id).authoritativeSnapshot).toMatchObject({
      providerOccurredAt: "2026-05-19T05:06:00Z",
      reason: "r2",
    });
    expect(s.getOrder(id).authoritativeSnapshot).not.toHaveProperty(
      "providerSequence",
    );

    await expect(
      s.syncNativeStatus(id, {
        nativeStatus: "completed",
        payload: {
          providerSequence: 2,
          settlementReference: "SIM-2",
        },
      }),
    ).rejects.toMatchObject(conflict);

    await s.syncNativeStatus(id, {
      nativeStatus: "completed",
      payload: {
        providerSequence: 4,
        settlementReference: "SIM-4",
      },
    });
    expect(s.getOrder(id)).toMatchObject({
      status: "completed_synced",
      authoritativeSnapshot: {
        providerSequence: 4,
        settlementReference: "SIM-4",
      },
    });
    expect(s.getOrder(id).authoritativeSnapshot).not.toHaveProperty("reason");
    expect(s.getOrder(id).authoritativeSnapshot).not.toHaveProperty(
      "providerOccurredAt",
    );
  });

  function createSharedSqlDouble() {
    const table = new Map<string, ForwardedOrderRecord>();
    let rejectOrderWritesRemaining = 0;

    const resolveEpoch = (record: Record<string, unknown>): number => {
      const persisted =
        typeof record.offerEpoch === "number" &&
        Number.isFinite(record.offerEpoch) &&
        record.offerEpoch > 0
          ? record.offerEpoch
          : 0;
      const audits = Array.isArray(record.driverActionAudits)
        ? (record.driverActionAudits as Array<{ offerEpoch?: unknown }>)
        : [];
      const maxAudit = audits.reduce(
        (max, entry) =>
          typeof entry?.offerEpoch === "number" && entry.offerEpoch > max
            ? entry.offerEpoch
            : max,
        0,
      );
      return Math.max(
        persisted,
        maxAudit,
        record.status !== "received" ? 1 : 0,
      );
    };

    const query = vi.fn(
      async (
        text: string,
        values?: readonly unknown[],
      ): Promise<{ rows: unknown[]; rowCount: number }> => {
        if (!text.includes("ops.phase1_forwarded_orders")) {
          return { rows: [], rowCount: 0 };
        }
        if (text.includes("INSERT")) {
          if (rejectOrderWritesRemaining > 0) {
            rejectOrderWritesRemaining -= 1;
            throw new Error("order write not acknowledged");
          }
          const [mirrorOrderId, , , , , , recordJson] = values as unknown[];
          table.set(
            mirrorOrderId as string,
            JSON.parse(recordJson as string) as ForwardedOrderRecord,
          );
          return { rows: [], rowCount: 1 };
        }
        if (text.includes("UPDATE") && text.includes("'state', 'dispatched'")) {
          const [
            mirrorOrderId,
            instanceId,
            offerEpoch,
            driverIdVal,
            claimId,
            dispatchedAt,
          ] = values as [string, string, number, string, string, string];
          const existing = table.get(String(mirrorOrderId));
          if (
            existing &&
            existing.status === "broadcasted" &&
            resolveEpoch(existing as unknown as Record<string, unknown>) ===
              Number(offerEpoch) &&
            existing.candidateDriverIds.includes(String(driverIdVal))
          ) {
            const existingClaim = existing.acceptRelayClaims?.[driverIdVal];
            if (
              existingClaim &&
              existingClaim.instanceId === instanceId &&
              Number(existingClaim.offerEpoch) === Number(offerEpoch) &&
              existingClaim.driverId === driverIdVal &&
              existingClaim.claimId === claimId &&
              (existingClaim.state ?? "claimed") !== "dispatched"
            ) {
              const updated = structuredClone(existing);
              updated.acceptRelayClaims = {
                ...(updated.acceptRelayClaims ?? {}),
                [driverIdVal]: {
                  ...existingClaim,
                  state: "dispatched",
                  dispatchedAt,
                },
              };
              table.set(String(mirrorOrderId), updated);
              return {
                rows: [{ record: structuredClone(updated) }],
                rowCount: 1,
              };
            }
          }
          return { rows: [], rowCount: 0 };
        }
        if (
          text.includes("UPDATE") &&
          text.includes("#- ARRAY['acceptRelayClaims'")
        ) {
          const [mirrorOrderId, instanceId, offerEpoch, driverIdVal, claimId] =
            values as [string, string, number, string, string];
          const existing = table.get(String(mirrorOrderId));
          const existingClaim = existing?.acceptRelayClaims?.[driverIdVal];
          if (
            existing &&
            existingClaim &&
            existingClaim.instanceId === instanceId &&
            Number(existingClaim.offerEpoch) === Number(offerEpoch) &&
            existingClaim.driverId === driverIdVal &&
            existingClaim.claimId === claimId &&
            (existingClaim.state ?? "claimed") !== "dispatched"
          ) {
            const updated = structuredClone(existing);
            const nextClaims = { ...(updated.acceptRelayClaims ?? {}) };
            delete nextClaims[driverIdVal];
            updated.acceptRelayClaims = nextClaims;
            if (updated.acceptRelayClaim?.claimId === claimId) {
              updated.acceptRelayClaim = null;
            }
            table.set(String(mirrorOrderId), updated);
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (text.includes("UPDATE") && text.includes("acceptRelayClaims")) {
          const [mirrorOrderId, claimJson, offerEpoch, driverIdVal] =
            values as [string, string, number, string, string];
          const claim = JSON.parse(String(claimJson)) as NonNullable<
            ForwardedOrderRecord["acceptRelayClaim"]
          >;
          const existing = table.get(String(mirrorOrderId));
          if (
            existing &&
            existing.status === "broadcasted" &&
            resolveEpoch(existing as unknown as Record<string, unknown>) ===
              Number(offerEpoch) &&
            existing.candidateDriverIds.includes(String(driverIdVal))
          ) {
            const updated = structuredClone(existing);
            updated.acceptRelayClaims = {
              ...(updated.acceptRelayClaims ?? {}),
              [driverIdVal]: claim,
            };
            table.set(String(mirrorOrderId), updated);
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (text.includes("SELECT") && text.includes("WHERE mirror_order_id")) {
          const found = table.get(String(values?.[0]));
          return found
            ? {
                rows: [{ record: structuredClone(found) }],
                rowCount: 1,
              }
            : { rows: [], rowCount: 0 };
        }
        if (text.includes("SELECT") && text.includes("WHERE platform_code")) {
          const [platformCode, externalOrderId] = values as [string, string];
          for (const record of table.values()) {
            if (
              record.platformCode === platformCode &&
              record.externalOrderId === externalOrderId
            ) {
              return {
                rows: [{ record: structuredClone(record) }],
                rowCount: 1,
              };
            }
          }
          return { rows: [], rowCount: 0 };
        }
        if (text.includes("SELECT")) {
          const rows = [...table.values()].map((record) => ({
            record: structuredClone(record),
          }));
          return { rows, rowCount: rows.length };
        }
        return { rows: [], rowCount: 0 };
      },
    );

    const databaseService = {
      isEnabled: () => true,
      query,
    } as unknown as DatabaseService;

    const stats = () => ({
      list: query.mock.calls.filter(
        ([sql]) =>
          sql.includes("SELECT") &&
          sql.includes("ops.phase1_forwarded_orders") &&
          !sql.includes("WHERE"),
      ).length,
      writes: query.mock.calls.filter(
        ([sql]) =>
          sql.includes("INSERT") && sql.includes("ops.phase1_forwarded_orders"),
      ).length,
    });

    const newInstance = async (owned?: unknown) => {
      const audit = new AuditNotificationService();
      const registry = new RegulatoryRegistryService(
        new OpsDispatchEventsService(new EventEmitter() as never),
        audit,
        new DriverProfileService(audit),
      );
      const repository = new ForwarderRepository(databaseService);
      const service = new ForwarderService(
        registry,
        audit,
        [new SandboxAdapter()],
        repository,
        owned as never,
      );
      const ctrl = new ForwarderController(service, audit, registry);
      await service.onModuleInit();
      return { service, ctrl, repository };
    };

    const readDurable = (id: string) => {
      const row = table.get(id);
      return row ? structuredClone(row) : undefined;
    };

    return {
      databaseService,
      stats,
      newInstance,
      readDurable,
      setRejectOrderWritesOnce: (count: number) => {
        rejectOrderWritesRemaining = count;
      },
      snapshotTable: () => new Map(structuredClone([...table.entries()])),
      restoreTable: (snap: Map<string, ForwardedOrderRecord>) => {
        table.clear();
        for (const [k, v] of snap.entries()) {
          table.set(k, structuredClone(v));
        }
      },
    };
  }

  function driverIdent(id: string): BootstrapRequestIdentity {
    return {
      authMode: "bootstrap_headers",
      actorType: "driver_user",
      actorId: id,
      realm: "driver",
      tenantId: null,
      roleFamilies: ["driver"],
      roles: ["driver"],
      scopes: ["dispatch:read", "driver:read", "driver:write"],
      requestId: null,
    };
  }

  it("reads orders and reconciliation issues directly from durable storage across isolated instances A/B/C/E", async () => {
    const db = createSharedSqlDouble();
    const A = await db.newInstance();
    const crossId = (
      await A.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-cross" },
        "req-1",
      )
    ).data.mirrorOrderId;
    await A.ctrl.broadcastOrder(
      crossId,
      { candidateDriverIds: [driverId] },
      "req-2",
    );
    await A.ctrl.acceptForwardedOrder(
      crossId,
      driverIdent(driverId),
      {},
      "req-3",
    );
    await A.ctrl.syncNativeStatus(crossId, confirm, "req-4");

    // Start independent readers B and C while cross is confirmed_by_platform
    const B = await db.newInstance();
    const C = await db.newInstance();

    // A cancels cross and creates a new order that enters sync_failed
    await A.ctrl.syncNativeStatus(crossId, cancel, "req-5");
    const newId = (
      await A.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-new" },
        "req-6",
      )
    ).data.mirrorOrderId;
    await A.ctrl.broadcastOrder(
      newId,
      { candidateDriverIds: [driverId] },
      "req-7",
    );
    await A.ctrl.reportSyncFailure(
      newId,
      { errorCode: "SIM_OBS", errorMessage: "SIM waiting", retryable: true },
      "req-8",
    );

    // Start E while newId has an open reconciliation issue
    const E = await db.newInstance();

    const beforeB = db.stats();
    const bOrders = (await B.ctrl.listForwardedOrders("req-b")).data.items;
    const afterB = db.stats();
    expect(afterB.list).toBeGreaterThan(beforeB.list);
    expect(
      bOrders
        .map((o) => ({ id: o.mirrorOrderId, status: o.status }))
        .sort((x, y) => x.id.localeCompare(y.id)),
    ).toEqual(
      [
        { id: crossId, status: "cancelled_by_platform" },
        { id: newId, status: "sync_failed" },
      ].sort((x, y) => x.id.localeCompare(y.id)),
    );

    const beforeC = db.stats();
    const cIssues = (await C.ctrl.listReconciliationIssues("req-c")).data.items;
    const afterC = db.stats();
    expect(afterC.list).toBeGreaterThan(beforeC.list);
    expect(cIssues.map((i) => i.mirrorOrderId)).toEqual([newId]);

    // A resolves the new order; E must directly observe 0 issues
    await A.ctrl.syncNativeStatus(
      newId,
      {
        ...f.cancelledSync,
        payload: { providerSequence: 4, providerEventRef: "new-cancel-4" },
      },
      "req-9",
    );
    const eIssues = (await E.ctrl.listReconciliationIssues("req-e")).data.items;
    expect(eIssues).toEqual([]);

    // Stale replay on B is rejected; driver list/detail match cancelled_by_platform
    await expect(
      B.ctrl.syncNativeStatus(crossId, done, "req-stale"),
    ).rejects.toMatchObject(conflict);
    const listView = (await B.ctrl.listDriverTaskViews(driverIdent(driverId)))
      .data.items;
    const detailView = (
      await B.ctrl.getDriverTaskView(crossId, driverIdent(driverId))
    ).data;
    expect(detailView).toMatchObject({
      localStatus: "cancelled_by_platform",
      driverActionState: "read_only",
    });
    expect(listView.find((t) => t.taskId === crossId)?.localStatus).toBe(
      "cancelled_by_platform",
    );
  });

  it("rejects in-flight dispatch POST bound to an older offerEpoch after a new round begins", async () => {
    const db = createSharedSqlDouble();
    const A = await db.newInstance();
    const id = (
      await A.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-round-guard" },
        "rg-1",
      )
    ).data.mirrorOrderId;
    await A.ctrl.broadcastOrder(id, { candidateDriverIds: [driverId] }, "rg-2");
    await A.ctrl.acceptForwardedOrder(id, driverIdent(driverId), {}, "rg-3");

    // Round 1 ends with lost_race #3, Round 2 starts and is accepted
    await A.ctrl.syncNativeStatus(id, lost, "rg-4");
    await A.ctrl.broadcastOrder(id, { candidateDriverIds: [driverId] }, "rg-5");
    await A.ctrl.acceptForwardedOrder(id, driverIdent(driverId), {}, "rg-6");
    expect(db.readDurable(id)).toMatchObject({
      offerEpoch: 2,
      status: "accept_pending",
    });

    // Late Round 1 completed POST carrying expectedOfferEpoch: 1 must be rejected
    await expect(
      A.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          expectedOfferEpoch: 1,
          payload: {
            providerSequence: 2,
            providerEventRef: "round1-2",
            settlementReference: "SIM-only-round-1",
          },
        } as never,
        "rg-late-round1",
      ),
    ).rejects.toMatchObject({ code: "FORWARDED_OFFER_SUPERSEDED" });

    // Also reject stale expectedOfferEpoch on reportSyncFailure, engageManualFallback, completeReconciliation
    await expect(
      A.ctrl.reportSyncFailure(
        id,
        {
          errorCode: "SIM_STALE",
          errorMessage: "stale round",
          retryable: true,
          expectedOfferEpoch: 1,
        } as never,
        "rg-stale-fail",
      ),
    ).rejects.toMatchObject({ code: "FORWARDED_OFFER_SUPERSEDED" });
    await expect(
      A.ctrl.engageManualFallback(
        id,
        {
          reason: "stale round",
          expectedOfferEpoch: 1,
        } as never,
        "rg-stale-fb",
      ),
    ).rejects.toMatchObject({ code: "FORWARDED_OFFER_SUPERSEDED" });
    await expect(
      A.ctrl.completeReconciliation(
        id,
        {
          nativeStatus: "completed",
          mismatchCount: 0,
          expectedOfferEpoch: 1,
        } as never,
        "rg-stale-rec",
      ),
    ).rejects.toMatchObject({ code: "FORWARDED_OFFER_SUPERSEDED" });

    // Reject invalid expectedOfferEpoch
    await expect(
      A.ctrl.syncNativeStatus(
        id,
        { nativeStatus: "completed", expectedOfferEpoch: -1 } as never,
        "rg-invalid-neg",
      ),
    ).rejects.toMatchObject({ code: "INVALID_OFFER_EPOCH" });
    await expect(
      A.ctrl.syncNativeStatus(
        id,
        { nativeStatus: "completed", expectedOfferEpoch: 1.5 } as never,
        "rg-invalid-float",
      ),
    ).rejects.toMatchObject({ code: "INVALID_OFFER_EPOCH" });

    // Round 2 remains accept_pending with no leaked settlement
    expect(db.readDurable(id)).toMatchObject({
      offerEpoch: 2,
      status: "accept_pending",
    });
    expect(db.readDurable(id)?.authoritativeSnapshot).not.toHaveProperty(
      "settlementReference",
    );
    expect(
      (await A.ctrl.getDriverTaskView(id, driverIdent(driverId))).data,
    ).toMatchObject({
      localStatus: "accept_pending",
      driverActionState: "awaiting_platform",
    });

    // Positive control: fresh Round 2 event with expectedOfferEpoch: 2 succeeds
    await A.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "completed",
        expectedOfferEpoch: 2,
        payload: {
          providerSequence: 1,
          providerEventRef: "round2-1",
          settlementReference: "SIM-round-2",
        },
      } as never,
      "rg-round2-ok",
    );
    expect(db.readDurable(id)).toMatchObject({
      offerEpoch: 2,
      status: "completed_synced",
      authoritativeSnapshot: {
        providerSequence: 1,
        settlementReference: "SIM-round-2",
      },
    });
  });

  it("does not leak settlementReference or completedAt from an ACK_UNCERTAIN #5 draft onto #4 via sync or reconciliation", async () => {
    const db = createSharedSqlDouble();
    const writer = await db.newInstance();
    const id = (
      await writer.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-uncertain-leak" },
        "ul-1",
      )
    ).data.mirrorOrderId;
    await writer.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "ul-2",
    );
    await writer.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "ul-3",
    );
    await writer.ctrl.syncNativeStatus(id, confirm, "ul-4");
    await writer.ctrl.syncNativeStatus(id, cancel, "ul-5");

    db.setRejectOrderWritesOnce(1);
    const failed5 = {
      nativeStatus: "completed",
      payload: {
        providerSequence: 5,
        providerEventRef: "evt-5",
        settlementReference: "SIM-only-5",
        completedAt: "2026-05-19T05:05:00Z",
      },
    };
    await expect(
      writer.ctrl.syncNativeStatus(id, failed5, "ul-fail-5"),
    ).rejects.toMatchObject({ code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" });
    expect(db.readDurable(id)).toMatchObject({
      status: "sync_failed",
      reconciliationJob: { status: "queued" },
    });
    expect(db.readDurable(id)?.authoritativeSnapshot).not.toHaveProperty(
      "settlementReference",
    );
    expect(db.readDurable(id)?.authoritativeSnapshot).not.toHaveProperty(
      "completedAt",
    );

    const postFailSnap = db.snapshotTable();
    const evt4 = {
      nativeStatus: "completed",
      payload: {
        providerSequence: 4,
        providerEventRef: "evt-4",
      },
    };

    // Path A: syncNativeStatus #4 after reload
    const reloadA = await db.newInstance();
    await reloadA.ctrl.syncNativeStatus(id, evt4, "ul-sync-4");
    const snapA = db.readDurable(id)?.authoritativeSnapshot ?? {};
    expect(db.readDurable(id)).toMatchObject({
      status: "completed_synced",
      authoritativeSnapshot: {
        providerSequence: 4,
        providerEventRef: "evt-4",
      },
    });
    expect(snapA).not.toHaveProperty("settlementReference");
    expect(snapA).not.toHaveProperty("completedAt");

    // Path B: completeReconciliation #4 after reload
    db.restoreTable(postFailSnap);
    const reloadB = await db.newInstance();
    await reloadB.ctrl.completeReconciliation(
      id,
      { nativeStatus: "completed", mismatchCount: 0, payload: evt4.payload },
      "ul-rec-4",
    );
    const snapB = db.readDurable(id)?.authoritativeSnapshot ?? {};
    expect(db.readDurable(id)).toMatchObject({
      status: "completed_synced",
      authoritativeSnapshot: {
        providerSequence: 4,
        providerEventRef: "evt-4",
      },
    });
    expect(snapB).not.toHaveProperty("settlementReference");
    expect(snapB).not.toHaveProperty("completedAt");

    // Path C: true retry of #5 still succeeds with its own fields
    db.restoreTable(postFailSnap);
    const reloadC = await db.newInstance();
    await reloadC.ctrl.syncNativeStatus(id, failed5, "ul-retry-5");
    expect(db.readDurable(id)).toMatchObject({
      status: "completed_synced",
      authoritativeSnapshot: {
        providerSequence: 5,
        providerEventRef: "evt-5",
        settlementReference: "SIM-only-5",
        completedAt: "2026-05-19T05:05:00Z",
      },
    });

    // Path D: committed #3 retained (not polluted by failed #5) when #4 arrives
    const db2 = createSharedSqlDouble();
    const w2 = await db2.newInstance();
    const id2 = (
      await w2.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-uncertain-keep-3" },
        "uk-1",
      )
    ).data.mirrorOrderId;
    await w2.ctrl.broadcastOrder(
      id2,
      { candidateDriverIds: [driverId] },
      "uk-2",
    );
    await w2.ctrl.acceptForwardedOrder(id2, driverIdent(driverId), {}, "uk-3");
    await w2.ctrl.syncNativeStatus(
      id2,
      {
        nativeStatus: "completed",
        payload: {
          providerSequence: 3,
          providerEventRef: "evt-3",
          settlementReference: "SIM-3",
          completedAt: "2026-05-19T05:03:00Z",
        },
      },
      "uk-done-3",
    );
    db2.setRejectOrderWritesOnce(1);
    await expect(
      w2.ctrl.syncNativeStatus(id2, failed5, "uk-fail-5"),
    ).rejects.toMatchObject({ code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" });
    expect(db2.readDurable(id2)?.authoritativeSnapshot).toMatchObject({
      settlementReference: "SIM-3",
      completedAt: "2026-05-19T05:03:00Z",
    });
    const reloadD = await db2.newInstance();
    await reloadD.ctrl.syncNativeStatus(id2, evt4, "uk-sync-4");
    expect(db2.readDurable(id2)?.authoritativeSnapshot).toMatchObject({
      providerSequence: 4,
      providerEventRef: "evt-4",
      settlementReference: "SIM-3",
      completedAt: "2026-05-19T05:03:00Z",
    });
  });

  it("aligns SC-017 unbroadcasted order effective offerEpoch across reload and preserves monotonic ordering", async () => {
    const db = createSharedSqlDouble();
    const writer = await db.newInstance();
    const cancelId = (
      await writer.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-sc017-cancel" },
        "sc-1",
      )
    ).data.mirrorOrderId;
    await writer.ctrl.syncNativeStatus(cancelId, cancel, "sc-2");
    const afterCancel = db.readDurable(cancelId)!;
    expect(afterCancel.offerEpoch).toBeGreaterThanOrEqual(1);

    const reloaded = await db.newInstance();
    await expect(
      reloaded.ctrl.syncNativeStatus(
        cancelId,
        {
          nativeStatus: "lost_race",
          payload: { providerSequence: 2, providerEventRef: "stale-2" },
        },
        "sc-stale-2",
      ),
    ).rejects.toMatchObject(conflict);
    expect(db.readDurable(cancelId)).toEqual(afterCancel);

    // Replaying #3 does not change updatedAt
    const writesBeforeReplay = db.stats().writes;
    await reloaded.ctrl.syncNativeStatus(cancelId, cancel, "sc-replay-3");
    expect(db.readDurable(cancelId)?.updatedAt).toBe(afterCancel.updatedAt);
    expect(db.stats().writes).toBe(writesBeforeReplay);

    // Legal #4 succeeds
    await reloaded.ctrl.syncNativeStatus(
      cancelId,
      {
        nativeStatus: "completed",
        payload: { providerSequence: 4, providerEventRef: "ok-4" },
      },
      "sc-ok-4",
    );
    expect(db.readDurable(cancelId)).toMatchObject({
      status: "completed_synced",
      authoritativeSnapshot: { providerSequence: 4 },
    });

    // Direct completed #3 must not roll back settlement on #2 or confirm
    const doneId = (
      await writer.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-sc017-done" },
        "sc-d1",
      )
    ).data.mirrorOrderId;
    await writer.ctrl.syncNativeStatus(
      doneId,
      {
        ...f.completedSync,
        payload: {
          ...f.completedSync.payload,
          providerSequence: 3,
          settlementReference: "SBX-STL-001",
        },
      },
      "sc-d2",
    );
    const reloadedDone = await db.newInstance();
    await expect(
      reloadedDone.ctrl.syncNativeStatus(
        doneId,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 2, settlementReference: "SIM-2" },
        },
        "sc-d-stale-2",
      ),
    ).rejects.toMatchObject(conflict);
    expect(
      db.readDurable(doneId)?.authoritativeSnapshot.settlementReference,
    ).toBe("SBX-STL-001");
    await expect(
      reloadedDone.ctrl.syncNativeStatus(doneId, f.confirmedSync, "sc-d-conf"),
    ).rejects.toMatchObject(conflict);
    expect(db.readDurable(doneId)?.status).toBe("completed_synced");
  });

  it("returns existing state without rewriting on completed reconciliation replay while still retrying unfinished task closure", async () => {
    const db = createSharedSqlDouble();
    const writer = await db.newInstance();
    const id = (
      await writer.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-rec-replay" },
        "rr-1",
      )
    ).data.mirrorOrderId;
    await writer.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "rr-2",
    );
    await writer.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "rr-3",
    );
    await writer.ctrl.reportSyncFailure(
      id,
      { errorCode: "SIM", errorMessage: "pending", retryable: true },
      "rr-4",
    );
    await writer.ctrl.completeReconciliation(
      id,
      {
        nativeStatus: "completed",
        mismatchCount: 1,
        notes: "first",
        payload: { providerSequence: 5, settlementReference: "SIM-5" },
      },
      "rec-req-1",
    );
    await writer.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "completed",
        payload: {
          providerEventRef: "later",
          settlementReference: "SIM-later",
        },
      },
      "sync-later",
    );
    const afterLater = db.readDurable(id)!;
    const writesBefore = db.stats().writes;

    const reloaded = await db.newInstance();
    const replayed = (
      await reloaded.ctrl.completeReconciliation(
        id,
        {
          nativeStatus: "completed",
          mismatchCount: 1,
          notes: "first",
          payload: { providerSequence: 5, settlementReference: "SIM-5" },
        },
        "rec-req-1",
      )
    ).data;
    expect(replayed.authoritativeSnapshot).toMatchObject({
      settlementReference: "SIM-later",
      providerEventRef: "later",
    });
    expect(replayed.updatedAt).toBe(afterLater.updatedAt);
    expect(db.readDurable(id)).toEqual(afterLater);
    expect(db.stats().writes).toBe(writesBefore);

    // Unsequenced completed reconciliation replay also preserves newer state with zero writes
    const unseqReplayed = (
      await reloaded.ctrl.completeReconciliation(
        id,
        { nativeStatus: "completed", mismatchCount: 1, notes: "first" },
        "rec-req-unseq",
      )
    ).data;
    expect(unseqReplayed.authoritativeSnapshot).toMatchObject({
      settlementReference: "SIM-later",
      providerEventRef: "later",
    });
    expect(db.stats().writes).toBe(writesBefore);

    // Unfinished terminal closure retry via completeReconciliation still calls cancelForwarderTasks
    const close = vi
      .fn()
      .mockRejectedValueOnce(new Error("retry closure"))
      .mockResolvedValue(undefined);
    const db2 = createSharedSqlDouble();
    const instance = await db2.newInstance({
      registerForwarderSource: vi.fn(),
      cancelForwarderTasks: close,
    });
    const cancelId = (
      await instance.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-rec-closure-retry" },
        "rc-1",
      )
    ).data.mirrorOrderId;
    await instance.ctrl.reportSyncFailure(
      cancelId,
      { errorCode: "SIM", errorMessage: "pending", retryable: true },
      "rc-2",
    );
    await expect(
      instance.ctrl.completeReconciliation(
        cancelId,
        {
          nativeStatus: "cancelled_by_platform",
          mismatchCount: 0,
          payload: { providerSequence: 3, providerEventRef: "cancel-3" },
        },
        "rc-3",
      ),
    ).rejects.toThrow("retry closure");
    const writesAfterCommit = db2.stats().writes;
    await instance.ctrl.completeReconciliation(
      cancelId,
      {
        nativeStatus: "cancelled_by_platform",
        mismatchCount: 0,
        payload: { providerSequence: 3, providerEventRef: "cancel-3" },
      },
      "rc-3",
    );
    expect(close).toHaveBeenCalledTimes(2);
    expect(db2.stats().writes).toBe(writesAfterCommit);
  });
});
