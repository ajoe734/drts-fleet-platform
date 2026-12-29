import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLATFORM_CODE_LINE_TAXI,
  type DriverTaskRecord,
  type ForwardedOrderRecord,
  type UnifiedDriverTaskView,
} from "@drts/contracts";
import { EventEmitter2 } from "../../../apps/api/node_modules/eventemitter2";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { DriverSettingsService } from "../../../apps/api/src/modules/driver-settings/driver-settings.service";
import { ForwarderController } from "../../../apps/api/src/modules/forwarder/forwarder.controller";
import {
  blocksOwnedAcceptance,
  ForwarderRepository,
  lockAndCheckForwardedTrip,
} from "../../../apps/api/src/modules/forwarder/forwarder.repository";
import { ForwarderService } from "../../../apps/api/src/modules/forwarder/forwarder.service";
import { SandboxAdapter } from "../../../apps/api/src/modules/forwarder/sandbox.adapter";
import { FORWARDER_SANDBOX_FIXTURES as f } from "../../../apps/api/src/modules/forwarder/sandbox.fixtures";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { PlatformPresenceService } from "../../../apps/api/src/modules/platform-presence/platform-presence.service";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ShiftAttendanceService } from "../../../apps/api/src/modules/shift-attendance/shift-attendance.service";

function createInlineFareRepositoryStub() {
  return {
    publishedTariff: vi.fn(async () => ({
      version: "enterprise-quote-unit-v1",
      effectiveAt: "2020-01-01T00:00:00Z",
      effectiveUntil: null,
      baseFare: 100,
      baseDistanceMeters: 1,
      distanceRate: 20,
      distanceIncrementMeters: 1000,
      delayRate: 5,
      delayIncrementSeconds: 60,
      nightSurchargeAmount: 30,
      nightSurchargeWindowStart: "22:00",
      nightSurchargeWindowEnd: "06:00",
      additionalFees: {},
      distanceRounding: "ceil",
      delayRounding: "ceil",
      totalRounding: "ceil",
      totalIncrement: 1,
      nightApplication: "pickup",
      sourceReference: "unit-enterprise-quote-tariff",
    })),
  };
}

function createInlineGeoServiceStub() {
  return {
    resolve: vi.fn(
      async ({
        addressText,
        selectedByActorId,
      }: {
        addressText: string;
        selectedByActorId?: string | null;
      }) => ({
        address: {
          address: addressText,
          lat: 25.03,
          lng: 121.56,
          coordinateSource: "google_geocoding",
          selectedByActorId,
          resolvedAt: new Date().toISOString(),
        },
      }),
    ),
    route: vi.fn(async () => ({
      distanceMeters: 50_000,
      durationSeconds: 3600,
      provider: "unit-test-route-provider",
      generatedAt: new Date().toISOString(),
    })),
  };
}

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
      lastNativeStatus: "confirmed_by_platform",
      lastSyncError: {
        code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
        nativeStatus: "cancelled_by_platform",
      },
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

  function createTransactionalSqlDouble() {
    const table = new Map<string, ForwardedOrderRecord>();
    let rejectPersistRemaining = 0;
    let loseCommitAckRemaining = 0;
    let findIdentityHook:
      | ((
          platformCode: string,
          externalOrderId: string,
          defaultRead: () => Promise<{ rows: unknown[]; rowCount: number }>,
        ) => Promise<{ rows: unknown[]; rowCount: number }>)
      | null = null;
    let txChain = Promise.resolve();

    const makeQuery = (
      txStore: Map<string, ForwardedOrderRecord> | null,
      inTx: boolean,
    ) => {
      const active = txStore ?? table;
      return async (
        text: string,
        values?: readonly unknown[],
      ): Promise<{ rows: unknown[]; rowCount: number }> => {
        if (!text.includes("ops.phase1_forwarded_orders")) {
          return { rows: [], rowCount: 0 };
        }
        if (text.includes("INSERT")) {
          if (rejectPersistRemaining > 0) {
            rejectPersistRemaining -= 1;
            throw new Error("order write not acknowledged");
          }
          const [mirrorOrderId, , , , , , recordJson] = values as unknown[];
          active.set(
            mirrorOrderId as string,
            JSON.parse(recordJson as string) as ForwardedOrderRecord,
          );
          return { rows: [], rowCount: 1 };
        }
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
        if (text.includes("UPDATE") && text.includes("'state', 'dispatched'")) {
          const [
            mirrorOrderId,
            instanceId,
            offerEpoch,
            driverIdVal,
            claimId,
            dispatchedAt,
          ] = values as [string, string, number, string, string, string];
          const existing = active.get(String(mirrorOrderId));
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
              active.set(String(mirrorOrderId), updated);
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
          const existing = active.get(String(mirrorOrderId));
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
            active.set(String(mirrorOrderId), updated);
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
          const existing = active.get(String(mirrorOrderId));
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
            active.set(String(mirrorOrderId), updated);
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (text.includes("SELECT") && text.includes("WHERE mirror_order_id")) {
          const found = active.get(String(values?.[0]));
          return found
            ? { rows: [{ record: structuredClone(found) }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (text.includes("SELECT") && text.includes("WHERE platform_code")) {
          const [platformCode, externalOrderId] = values as [string, string];
          const defaultRead = async () => {
            for (const record of active.values()) {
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
          };
          if (!inTx && findIdentityHook) {
            return findIdentityHook(platformCode, externalOrderId, defaultRead);
          }
          return defaultRead();
        }
        if (text.includes("SELECT")) {
          const rows = [...active.values()].map((record) => ({
            record: structuredClone(record),
          }));
          return { rows, rowCount: rows.length };
        }
        return { rows: [], rowCount: 0 };
      };
    };

    const databaseService = {
      isEnabled: () => true,
      query: makeQuery(null, false),
      withTransaction: async <T>(
        fn: (client: {
          query: (
            text: string,
            values?: readonly unknown[],
          ) => Promise<{ rows: unknown[]; rowCount: number }>;
        }) => Promise<T>,
      ): Promise<T> => {
        const previous = txChain;
        let release!: () => void;
        txChain = new Promise<void>((res) => {
          release = res;
        });
        await previous;
        const txStore = new Map<string, ForwardedOrderRecord>();
        for (const [k, v] of table.entries()) {
          txStore.set(k, structuredClone(v));
        }
        try {
          const result = await fn({ query: makeQuery(txStore, true) });
          table.clear();
          for (const [k, v] of txStore.entries()) {
            table.set(k, v);
          }
          if (loseCommitAckRemaining > 0) {
            loseCommitAckRemaining -= 1;
            throw new Error("simulated lost COMMIT response");
          }
          return result;
        } finally {
          release();
        }
      },
    } as unknown as DatabaseService;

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

    return {
      table,
      newInstance,
      readDurable: (id: string) =>
        table.has(id) ? structuredClone(table.get(id)!) : undefined,
      rejectNextPersist: (count: number) => {
        rejectPersistRemaining = count;
      },
      loseNextCommitAck: (count: number) => {
        loseCommitAckRemaining = count;
      },
      setFindIdentityHook: (hook: typeof findIdentityHook) => {
        findIdentityHook = hook;
      },
    };
  }

  it("enforces same-round expectedUpdatedAt and expectedReconciliationJobId without blocking unsequenced provider updates (Codex2 Round 4 #1)", async () => {
    const db = createTransactionalSqlDouble();
    const inst = await db.newInstance();
    const fromId = (
      await inst.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r4-rev-from" },
        "r4-1a-1",
      )
    ).data.mirrorOrderId;
    await inst.ctrl.broadcastOrder(
      fromId,
      { candidateDriverIds: [driverId] },
      "r4-1a-2",
    );
    await inst.ctrl.acceptForwardedOrder(
      fromId,
      driverIdent(driverId),
      {},
      "r4-1a-3",
    );
    const staleFrom = inst.service.getOrder(fromId);

    // API commits newer #5 completed with SIM-new
    await inst.ctrl.syncNativeStatus(
      fromId,
      {
        nativeStatus: "completed",
        payload: {
          providerSequence: 5,
          providerEventRef: "done-5",
          settlementReference: "SIM-new",
          completedAt: "2026-05-19T05:05:00Z",
        },
      },
      "r4-1a-new",
    );

    // Stale board POST with old expectedUpdatedAt is rejected with 409
    await expect(
      inst.ctrl.syncNativeStatus(
        fromId,
        {
          nativeStatus: "completed",
          expectedOfferEpoch: staleFrom.offerEpoch ?? 1,
          expectedUpdatedAt: staleFrom.updatedAt,
          payload: { settlementReference: "SIM-before" },
        } as never,
        "r4-1a-stale",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_ORDER_REVISION_CONFLICT" } },
    });
    expect(db.readDurable(fromId)?.authoritativeSnapshot).toMatchObject({
      providerSequence: 5,
      providerEventRef: "done-5",
      settlementReference: "SIM-new",
      completedAt: "2026-05-19T05:05:00Z",
    });

    // Invalid expectedUpdatedAt / expectedReconciliationJobId -> 400
    await expect(
      inst.ctrl.syncNativeStatus(
        fromId,
        { nativeStatus: "completed", expectedUpdatedAt: "   " } as never,
        "r4-1a-bad",
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: { code: "INVALID_EXPECTED_UPDATED_AT" } },
    });
    await expect(
      inst.ctrl.completeReconciliation(
        fromId,
        {
          nativeStatus: "completed",
          mismatchCount: 0,
          expectedReconciliationJobId: "",
        } as never,
        "r4-1b-bad",
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { error: { code: "INVALID_RECONCILIATION_JOB_ID" } },
    });

    // 1b: reconciliation bound to old job J1 must not close newly opened job J2
    const adjId = (
      await inst.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r4-rev-adj" },
        "r4-1b-1",
      )
    ).data.mirrorOrderId;
    await inst.ctrl.broadcastOrder(
      adjId,
      { candidateDriverIds: [driverId] },
      "r4-1b-2",
    );
    await inst.ctrl.acceptForwardedOrder(
      adjId,
      driverIdent(driverId),
      {},
      "r4-1b-3",
    );
    await inst.ctrl.reportSyncFailure(
      adjId,
      { errorCode: "SIM", errorMessage: "first job", retryable: true },
      "r4-1b-4",
    );
    const firstSnap = inst.service.getOrder(adjId);
    const firstJobId = firstSnap.reconciliationJob!.reconciliationJobId;

    await inst.ctrl.syncNativeStatus(
      adjId,
      {
        nativeStatus: "cancelled_by_platform",
        payload: { providerSequence: 3, providerEventRef: "cancel-3" },
      },
      "r4-1b-5",
    );
    await inst.ctrl.reportSyncFailure(
      adjId,
      { errorCode: "SIM", errorMessage: "second job", retryable: true },
      "r4-1b-6",
    );
    const secondJobId =
      inst.service.getOrder(adjId).reconciliationJob!.reconciliationJobId;
    expect(secondJobId).not.toBe(firstJobId);

    await expect(
      inst.ctrl.completeReconciliation(
        adjId,
        {
          nativeStatus: "completed",
          mismatchCount: 0,
          expectedOfferEpoch: firstSnap.offerEpoch ?? 1,
          expectedUpdatedAt: firstSnap.updatedAt,
          expectedReconciliationJobId: firstJobId,
          payload: { settlementReference: "SIM-first-job" },
        } as never,
        "r4-1b-stale",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_ORDER_REVISION_CONFLICT" } },
    });
    const durableAdj = db.readDurable(adjId)!;
    expect(durableAdj.status).toBe("sync_failed");
    expect(durableAdj.reconciliationJob).toMatchObject({
      reconciliationJobId: secondJobId,
      status: "queued",
    });
    expect(
      durableAdj.authoritativeSnapshot.settlementReference,
    ).toBeUndefined();

    // Positive control: fresh unsequenced correction on J2 with matching revision succeeds
    await inst.ctrl.completeReconciliation(
      adjId,
      {
        nativeStatus: "completed",
        mismatchCount: 0,
        expectedOfferEpoch: durableAdj.offerEpoch ?? 1,
        expectedUpdatedAt: durableAdj.updatedAt,
        expectedReconciliationJobId: secondJobId,
        payload: { settlementReference: "SIM-second-job" },
      } as never,
      "r4-1b-fresh",
    );
    expect(db.readDurable(adjId)).toMatchObject({
      status: "completed_synced",
      reconciliationJob: {
        reconciliationJobId: secondJobId,
        status: "completed",
      },
      authoritativeSnapshot: { settlementReference: "SIM-second-job" },
    });

    // Also unsequenced provider callback (no expectedUpdatedAt) still works
    await inst.ctrl.syncNativeStatus(
      fromId,
      {
        nativeStatus: "completed",
        payload: { settlementReference: "SIM-provider-update" },
      },
      "r4-1a-provider",
    );
    expect(
      db.readDurable(fromId)?.authoritativeSnapshot.settlementReference,
    ).toBe("SIM-provider-update");
  });

  it("isolates already-processed sequenced and unsequenced reconciliations from newly opened queued jobs (Codex2 Round 4 #2)", async () => {
    const db = createTransactionalSqlDouble();
    const writer = await db.newInstance();
    const id = (
      await writer.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r4-rec-iso" },
        "r4-2-1",
      )
    ).data.mirrorOrderId;
    await writer.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r4-2-2",
    );
    await writer.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r4-2-3",
    );
    await writer.ctrl.reportSyncFailure(
      id,
      { errorCode: "SIM", errorMessage: "j1", retryable: true },
      "r4-2-4",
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
    await writer.ctrl.reportSyncFailure(
      id,
      { errorCode: "SIM", errorMessage: "j2", retryable: true },
      "r4-2-5",
    );
    const j2Id = db.readDurable(id)!.reconciliationJob!.reconciliationJobId;

    const reloaded = await db.newInstance();
    await expect(
      reloaded.ctrl.completeReconciliation(
        id,
        {
          nativeStatus: "completed",
          mismatchCount: 1,
          notes: "first",
          payload: { providerSequence: 5, settlementReference: "SIM-5" },
        },
        "rec-req-1",
      ),
    ).rejects.toMatchObject(conflict);
    // Even a new requestId carrying the old sequence 5 must not close J2
    await expect(
      reloaded.ctrl.completeReconciliation(
        id,
        {
          nativeStatus: "completed",
          mismatchCount: 1,
          notes: "stale-seq",
          payload: { providerSequence: 5, settlementReference: "SIM-5" },
        },
        "rec-req-1-newid",
      ),
    ).rejects.toMatchObject(conflict);
    expect(db.readDurable(id)).toMatchObject({
      status: "sync_failed",
      reconciliationJob: { reconciliationJobId: j2Id, status: "queued" },
      authoritativeSnapshot: {
        settlementReference: "SIM-later",
        providerEventRef: "later",
      },
    });

    // Unsequenced completed reconciliation replay after cancel #3 and new queued job
    const id2 = (
      await writer.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r4-rec-unseq-iso" },
        "r4-2b-1",
      )
    ).data.mirrorOrderId;
    await writer.ctrl.reportSyncFailure(
      id2,
      { errorCode: "SIM", errorMessage: "j1", retryable: true },
      "r4-2b-2",
    );
    await writer.ctrl.completeReconciliation(
      id2,
      {
        nativeStatus: "completed",
        mismatchCount: 0,
        notes: "first-unseq",
        payload: { settlementReference: "SIM-first-unseq" },
      },
      "rec-req-unseq-1",
    );
    await writer.ctrl.syncNativeStatus(
      id2,
      {
        nativeStatus: "cancelled_by_platform",
        payload: { providerSequence: 3, providerEventRef: "cancel-3" },
      },
      "r4-2b-3",
    );
    await writer.ctrl.reportSyncFailure(
      id2,
      { errorCode: "SIM", errorMessage: "j2", retryable: true },
      "r4-2b-4",
    );
    const j2bId = db.readDurable(id2)!.reconciliationJob!.reconciliationJobId;
    await expect(
      reloaded.ctrl.completeReconciliation(
        id2,
        {
          nativeStatus: "completed",
          mismatchCount: 0,
          notes: "first-unseq",
          payload: { settlementReference: "SIM-first-unseq" },
        },
        "rec-req-unseq-1",
      ),
    ).rejects.toMatchObject(conflict);
    expect(db.readDurable(id2)).toMatchObject({
      status: "sync_failed",
      reconciliationJob: { reconciliationJobId: j2bId, status: "queued" },
    });

    // Positive control: genuinely new manual reconciliation on J2 succeeds
    await reloaded.ctrl.completeReconciliation(
      id2,
      {
        nativeStatus: "completed",
        mismatchCount: 0,
        notes: "operator-override",
        payload: { settlementReference: "SIM-manual-override" },
      },
      "rec-req-new-manual",
    );
    expect(db.readDurable(id2)).toMatchObject({
      status: "completed_synced",
      reconciliationJob: { reconciliationJobId: j2bId, status: "completed" },
      authoritativeSnapshot: { settlementReference: "SIM-manual-override" },
    });
  });

  it("preserves committed cancel #3 under stale reportSyncFailure read and lost COMMIT ACK, without adopting rolled-back drafts (Codex2 Round 4 #3)", async () => {
    const db = createTransactionalSqlDouble();
    const instA = await db.newInstance();
    const instB = await db.newInstance();

    const id = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r4-race-syncfail" },
        "r4-3-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r4-3-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r4-3-3",
    );
    await instA.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "confirmed_by_platform",
        payload: { providerSequence: 1, providerEventRef: "conf-1" },
      },
      "r4-3-4",
    );
    // Warm B with #1
    await instB.ctrl.listForwardedOrders();

    // Delay B.reportSyncFailure's non-tx findOrderByIdentity until after A commits cancel #3
    let hookFired = false;
    db.setFindIdentityHook(async (_p, extId, defaultRead) => {
      if (!hookFired && extId === "F09-r4-race-syncfail") {
        hookFired = true;
        const staleRow = await defaultRead();
        await instA.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "cancelled_by_platform",
            payload: { providerSequence: 3, providerEventRef: "cancel-3" },
          },
          "r4-3-cancel-a",
        );
        return staleRow;
      }
      return defaultRead();
    });
    await instB.ctrl.reportSyncFailure(
      id,
      { errorCode: "SIM_B", errorMessage: "stale B", retryable: true },
      "r4-3-b-fail",
    );
    db.setFindIdentityHook(null);
    expect(hookFired).toBe(true);
    expect(db.readDurable(id)?.lastSyncError?.payload).toMatchObject({
      recordedPlatformOutcome: "cancelled_by_platform",
    });

    const instC = await db.newInstance();
    await expect(
      instC.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 2, settlementReference: "SIM-2" },
        },
        "r4-3-c-stale-2",
      ),
    ).rejects.toMatchObject(conflict);
    await instC.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "completed",
        payload: { providerSequence: 4, settlementReference: "SIM-4" },
      },
      "r4-3-c-ok-4",
    );
    expect(db.readDurable(id)?.status).toBe("completed_synced");

    // Lost COMMIT ACK on syncNativeStatus & completeReconciliation preserves committed #3
    const idLost = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r4-lost-commit" },
        "r4-3b-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      idLost,
      { candidateDriverIds: [driverId] },
      "r4-3b-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      idLost,
      driverIdent(driverId),
      {},
      "r4-3b-3",
    );
    await instA.ctrl.syncNativeStatus(
      idLost,
      {
        nativeStatus: "confirmed_by_platform",
        payload: { providerSequence: 1, providerEventRef: "conf-1" },
      },
      "r4-3b-4",
    );
    db.loseNextCommitAck(1);
    await expect(
      instB.ctrl.syncNativeStatus(
        idLost,
        {
          nativeStatus: "cancelled_by_platform",
          payload: { providerSequence: 3, providerEventRef: "cancel-3" },
        },
        "r4-3b-lost-3",
      ),
    ).rejects.toMatchObject({
      response: { error: { code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" } },
    });
    expect(db.readDurable(idLost)?.lastSyncError?.payload).toMatchObject({
      recordedPlatformOutcome: "cancelled_by_platform",
    });
    await expect(
      instC.ctrl.syncNativeStatus(
        idLost,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 2, settlementReference: "SIM-2" },
        },
        "r4-3b-reject-2",
      ),
    ).rejects.toMatchObject(conflict);

    // Lost COMMIT ACK on completeReconciliation also preserves committed #5
    db.loseNextCommitAck(1);
    await expect(
      instB.ctrl.completeReconciliation(
        idLost,
        {
          nativeStatus: "completed",
          mismatchCount: 0,
          payload: {
            providerSequence: 5,
            providerEventRef: "done-5",
            settlementReference: "SIM-5",
          },
        },
        "r4-3b-rec-lost-5",
      ),
    ).rejects.toMatchObject({
      response: { error: { code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" } },
    });
    expect(db.readDurable(idLost)?.lastSyncError?.payload).toMatchObject({
      recordedPlatformOutcome: "completed_synced",
    });
    await expect(
      instC.ctrl.syncNativeStatus(
        idLost,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 4, settlementReference: "SIM-4" },
        },
        "r4-3b-reject-4",
      ),
    ).rejects.toMatchObject(conflict);
  });

  it("lets B adopt newer committed cancel #3 after double write failure ACK_UNCERTAIN (Codex2 Round 4 #4)", async () => {
    const db = createTransactionalSqlDouble();
    const instA = await db.newInstance();
    const instB = await db.newInstance();
    const id = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r4-uncertain-adopt" },
        "r4-4-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r4-4-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r4-4-3",
    );
    await instA.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "confirmed_by_platform",
        payload: { providerSequence: 1, providerEventRef: "conf-1" },
      },
      "r4-4-4",
    );
    await instB.ctrl.listForwardedOrders();

    // Fail both the primary write and markSyncFailed fallback write on B
    db.rejectNextPersist(2);
    await expect(
      instB.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: {
            providerSequence: 4,
            providerEventRef: "done-4",
            settlementReference: "SIM-4",
          },
        },
        "r4-4-b-fail",
      ),
    ).rejects.toMatchObject({
      response: { error: { code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" } },
    });

    // A cancels #3 durably
    await instA.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "cancelled_by_platform",
        payload: { providerSequence: 3, providerEventRef: "cancel-3" },
      },
      "r4-4-a-cancel",
    );

    // B's GET and write check must adopt A's newer committed #3
    const bRow = (await instB.ctrl.listForwardedOrders()).data.items.find(
      (r) => r.mirrorOrderId === id,
    )!;
    expect(bRow.status).toBe("cancelled_by_platform");
    expect(bRow.authoritativeSnapshot.providerSequence).toBe(3);

    await expect(
      instB.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 2, settlementReference: "SIM-2" },
        },
        "r4-4-b-stale-2",
      ),
    ).rejects.toMatchObject(conflict);
    expect(db.readDurable(id)?.status).toBe("cancelled_by_platform");

    // Genuine #4 retry succeeds
    await instB.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "completed",
        payload: {
          providerSequence: 4,
          providerEventRef: "done-4",
          settlementReference: "SIM-4",
        },
      },
      "r4-4-b-retry-4",
    );
    expect(db.readDurable(id)).toMatchObject({
      status: "completed_synced",
      authoritativeSnapshot: { settlementReference: "SIM-4" },
    });
  });

  it("allows SC-017 pre-broadcast cancel retry with expectedOfferEpoch: 0 across replay, closure retry, and fallback retry while rejecting after broadcast (Codex2 Round 4 #5)", async () => {
    // 5a & 5b: replay + cancelForwarderTasks retry with expectedOfferEpoch: 0
    const close = vi
      .fn()
      .mockRejectedValueOnce(new Error("close failed once"))
      .mockResolvedValue(undefined);
    const db = createTransactionalSqlDouble();
    const inst = await db.newInstance({
      registerForwarderSource: vi.fn(),
      cancelForwarderTasks: close,
    });
    const id = (
      await inst.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r4-sc017-0" },
        "r4-5-1",
      )
    ).data.mirrorOrderId;
    const cancelCmd = {
      nativeStatus: "cancelled_by_platform",
      expectedOfferEpoch: 0,
      payload: { providerSequence: 3, providerEventRef: "cancel-3" },
    };
    await expect(
      inst.ctrl.syncNativeStatus(id, cancelCmd as never, "r4-5-req"),
    ).rejects.toThrow("close failed once");
    expect(close).toHaveBeenCalledTimes(1);

    // Original body + requestId retries task closure cleanly
    const retried = await inst.ctrl.syncNativeStatus(
      id,
      cancelCmd as never,
      "r4-5-req",
    );
    expect(retried.data.status).toBe("cancelled_by_platform");
    expect(close).toHaveBeenCalledTimes(2);

    // Post-commit idempotent replay also succeeds
    const replayed = await inst.ctrl.syncNativeStatus(
      id,
      cancelCmd as never,
      "r4-5-req",
    );
    expect(replayed.data.status).toBe("cancelled_by_platform");

    // 5c: first order write fails, fallback succeeds -> retry with expectedOfferEpoch: 0 succeeds
    const id2 = (
      await inst.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r4-sc017-fb" },
        "r4-5c-1",
      )
    ).data.mirrorOrderId;
    db.rejectNextPersist(1);
    await expect(
      inst.ctrl.syncNativeStatus(id2, cancelCmd as never, "r4-5c-req"),
    ).rejects.toMatchObject({
      response: { error: { code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" } },
    });
    expect(db.readDurable(id2)?.status).toBe("sync_failed");
    const recovered = await inst.ctrl.syncNativeStatus(
      id2,
      cancelCmd as never,
      "r4-5c-req",
    );
    expect(recovered.data.status).toBe("cancelled_by_platform");
    expect(db.readDurable(id2)?.reconciliationJob?.status).toBe("completed");

    // 5d: negative control — after broadcastOrder, expectedOfferEpoch: 0 is rejected as superseded
    const id3 = (
      await inst.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r4-sc017-bcast" },
        "r4-5d-1",
      )
    ).data.mirrorOrderId;
    await inst.ctrl.broadcastOrder(
      id3,
      { candidateDriverIds: [driverId] },
      "r4-5d-2",
    );
    await expect(
      inst.ctrl.syncNativeStatus(id3, cancelCmd as never, "r4-5d-req"),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_OFFER_SUPERSEDED" } },
    });
  });

  it("rejects stale engageManualFallback under delayed read race without overwriting committed cancel #3 (Codex2 Round 5 #1)", async () => {
    const db = createTransactionalSqlDouble();
    const instA = await db.newInstance();
    const instB = await db.newInstance();

    const id = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-manual-race" },
        "r5-1-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r5-1-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r5-1-3",
    );
    await instA.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "confirmed_by_platform",
        payload: { providerSequence: 1, providerEventRef: "conf-1" },
      },
      "r5-1-4",
    );
    const failed = (
      await instA.ctrl.reportSyncFailure(
        id,
        {
          errorCode: "SIM_ERR",
          errorMessage: "before manual",
          retryable: true,
        },
        "r5-1-5",
      )
    ).data;
    // Warm B with sync_failed / confirmed #1
    await instB.ctrl.listForwardedOrders();

    // Subcase 1a: delayed findOrderByIdentity WITH expectedOfferEpoch: 1 and expectedUpdatedAt
    let hookFired = false;
    db.setFindIdentityHook(async (_p, extId, defaultRead) => {
      if (!hookFired && extId === "F09-r5-manual-race") {
        hookFired = true;
        const staleRow = await defaultRead();
        await instA.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "cancelled_by_platform",
            payload: { providerSequence: 3, providerEventRef: "cancel-3" },
          },
          "r5-1-a-cancel-3",
        );
        return staleRow;
      }
      return defaultRead();
    });

    await expect(
      instB.ctrl.engageManualFallback(
        id,
        {
          reason: "SIM-manual",
          expectedOfferEpoch: 1,
          expectedUpdatedAt: failed.updatedAt,
        },
        "r5-1-b-manual",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_ORDER_REVISION_CONFLICT" } },
    });
    db.setFindIdentityHook(null);
    expect(hookFired).toBe(true);
    expect(db.readDurable(id)).toMatchObject({
      status: "cancelled_by_platform",
      manualFallback: { required: false },
      reconciliationJob: { status: "completed" },
    });

    const instC = await db.newInstance();
    await expect(
      instC.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 2, settlementReference: "SIM-2" },
        },
        "r5-1-c-stale-2",
      ),
    ).rejects.toMatchObject(conflict);
    expect(db.readDurable(id)?.status).toBe("cancelled_by_platform");
    const driverViews = await instC.ctrl.listDriverTaskViews(
      driverIdent(driverId),
      undefined,
      "r5-1-view",
    );
    expect(
      driverViews.data.items.find((v) => v.taskId === id)?.driverActionState,
    ).toBe("read_only");

    // Subcase 1b: delayed engageManualFallback WITHOUT expectedUpdatedAt still rejects 409 ALREADY_RESOLVED
    const idNoVer = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-manual-race-nover" },
        "r5-1b-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      idNoVer,
      { candidateDriverIds: [driverId] },
      "r5-1b-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      idNoVer,
      driverIdent(driverId),
      {},
      "r5-1b-3",
    );
    await instA.ctrl.syncNativeStatus(
      idNoVer,
      {
        nativeStatus: "confirmed_by_platform",
        payload: { providerSequence: 1, providerEventRef: "conf-1b" },
      },
      "r5-1b-4",
    );
    await instA.ctrl.reportSyncFailure(
      idNoVer,
      {
        errorCode: "SIM_ERR",
        errorMessage: "before manual b",
        retryable: true,
      },
      "r5-1b-5",
    );
    await instB.ctrl.listForwardedOrders();

    let hookFiredB = false;
    db.setFindIdentityHook(async (_p, extId, defaultRead) => {
      if (!hookFiredB && extId === "F09-r5-manual-race-nover") {
        hookFiredB = true;
        const staleRow = await defaultRead();
        await instA.ctrl.syncNativeStatus(
          idNoVer,
          {
            nativeStatus: "cancelled_by_platform",
            payload: { providerSequence: 3, providerEventRef: "cancel-3b" },
          },
          "r5-1b-a-cancel-3",
        );
        return staleRow;
      }
      return defaultRead();
    });
    await expect(
      instB.ctrl.engageManualFallback(
        idNoVer,
        { reason: "SIM-manual-nover" },
        "r5-1b-b-manual",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_ORDER_ALREADY_RESOLVED" } },
    });
    db.setFindIdentityHook(null);
    expect(hookFiredB).toBe(true);
    expect(db.readDurable(idNoVer)).toMatchObject({
      status: "cancelled_by_platform",
      manualFallback: { required: false },
      reconciliationJob: { status: "completed" },
    });
  });

  it("allows same-event expectedUpdatedAt retry for SC-017, epoch 1 sync, and queued reconciliation closure/fallback while rejecting changed or superseded drafts (Codex2 Round 5 #2)", async () => {
    const ownedDouble = (closeMock: ReturnType<typeof vi.fn>) => ({
      registerForwarderSource: vi.fn(),
      cancelForwarderTasks: closeMock,
      findDriverTaskForRead: vi.fn(async () => null),
      listDriverTasksForRead: vi.fn(async () => []),
      listOrdersForRead: vi.fn(async () => []),
    });

    // 2a: SC-017 cancelForwarderTasks throws once -> retry with expectedOfferEpoch: 0 & expectedUpdatedAt: ingest.updatedAt (same AND new requestId)
    const closeSc017 = vi
      .fn()
      .mockRejectedValueOnce(new Error("sc017 close failed once"))
      .mockResolvedValue(undefined);
    const db = createTransactionalSqlDouble();
    const inst = await db.newInstance(ownedDouble(closeSc017));
    const ingest = (
      await inst.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-sc017-ver" },
        "r5-2a-1",
      )
    ).data;
    const sc017CancelCmd = {
      nativeStatus: "cancelled_by_platform",
      expectedOfferEpoch: 0,
      expectedUpdatedAt: ingest.updatedAt,
      payload: { providerSequence: 3, providerEventRef: "sc017-c3" },
    };
    await expect(
      inst.ctrl.syncNativeStatus(
        ingest.mirrorOrderId,
        sc017CancelCmd as never,
        "r5-2a-req",
      ),
    ).rejects.toThrow("sc017 close failed once");
    const afterCommitSc017 = db.readDurable(ingest.mirrorOrderId)!;
    expect(closeSc017).toHaveBeenCalledTimes(1);

    // Retry with SAME requestId
    const retriedSame = await inst.ctrl.syncNativeStatus(
      ingest.mirrorOrderId,
      sc017CancelCmd as never,
      "r5-2a-req",
    );
    expect(retriedSame.data.status).toBe("cancelled_by_platform");
    expect(closeSc017).toHaveBeenCalledTimes(2);
    expect(db.readDurable(ingest.mirrorOrderId)?.updatedAt).toBe(
      afterCommitSc017.updatedAt,
    );

    // Retry with NEW requestId (board resubmit)
    const retriedNew = await inst.ctrl.syncNativeStatus(
      ingest.mirrorOrderId,
      sc017CancelCmd as never,
      "r5-2a-req-resubmit",
    );
    expect(retriedNew.data.status).toBe("cancelled_by_platform");
    expect(closeSc017).toHaveBeenCalledTimes(3);
    expect(db.readDurable(ingest.mirrorOrderId)?.updatedAt).toBe(
      afterCommitSc017.updatedAt,
    );

    // Negative controls on SC-017: changed payload / changed nativeStatus / strictly older expectedUpdatedAt
    await expect(
      inst.ctrl.syncNativeStatus(
        ingest.mirrorOrderId,
        {
          ...sc017CancelCmd,
          payload: { providerSequence: 3, providerEventRef: "sc017-other" },
        } as never,
        "r5-2a-neg-payload",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_OFFER_SUPERSEDED" } },
    });
    await expect(
      inst.ctrl.syncNativeStatus(
        ingest.mirrorOrderId,
        {
          ...sc017CancelCmd,
          nativeStatus: "lost_race",
        } as never,
        "r5-2a-neg-status",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_OFFER_SUPERSEDED" } },
    });
    await expect(
      inst.ctrl.syncNativeStatus(
        ingest.mirrorOrderId,
        {
          ...sc017CancelCmd,
          expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
        } as never,
        "r5-2a-neg-old-ts",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_ORDER_REVISION_CONFLICT" } },
    });

    // 2b: SC-017 first persistChanges throws, fallback succeeds -> retry with expectedUpdatedAt: ingest.updatedAt recovers
    const closeSc017Fb = vi.fn().mockResolvedValue(undefined);
    const instFb = await db.newInstance(ownedDouble(closeSc017Fb));
    const ingestFb = (
      await instFb.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-sc017-fb-ver" },
        "r5-2b-1",
      )
    ).data;
    const sc017FbCmd = {
      nativeStatus: "cancelled_by_platform",
      expectedOfferEpoch: 0,
      expectedUpdatedAt: ingestFb.updatedAt,
      payload: { providerSequence: 3, providerEventRef: "sc017-c3" },
    };
    db.rejectNextPersist(1);
    await expect(
      instFb.ctrl.syncNativeStatus(
        ingestFb.mirrorOrderId,
        sc017FbCmd as never,
        "r5-2b-req",
      ),
    ).rejects.toMatchObject({
      status: 502,
      response: { error: { code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" } },
    });
    expect(db.readDurable(ingestFb.mirrorOrderId)?.status).toBe("sync_failed");
    expect(
      db.readDurable(ingestFb.mirrorOrderId)?.reconciliationJob?.status,
    ).toBe("queued");
    const recoveredFb = await instFb.ctrl.syncNativeStatus(
      ingestFb.mirrorOrderId,
      sc017FbCmd as never,
      "r5-2b-req",
    );
    expect(recoveredFb.data.status).toBe("cancelled_by_platform");
    expect(
      db.readDurable(ingestFb.mirrorOrderId)?.reconciliationJob?.status,
    ).toBe("completed");
    expect(closeSc017Fb).toHaveBeenCalledTimes(1);

    // 2c: Epoch 1 accepted order syncNativeStatus cancel closure retry with expectedUpdatedAt
    const closeEpoch1 = vi
      .fn()
      .mockRejectedValueOnce(new Error("e1 close failed once"))
      .mockResolvedValue(undefined);
    const instNormal = await db.newInstance();
    const idE1 = (
      await instNormal.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-e1-retry" },
        "r5-2c-1",
      )
    ).data.mirrorOrderId;
    await instNormal.ctrl.broadcastOrder(
      idE1,
      { candidateDriverIds: [driverId] },
      "r5-2c-2",
    );
    await instNormal.ctrl.acceptForwardedOrder(
      idE1,
      driverIdent(driverId),
      {},
      "r5-2c-3",
    );
    const acceptUpdatedAt = db.readDurable(idE1)!.updatedAt;
    const instE1 = await db.newInstance(ownedDouble(closeEpoch1));
    const e1Cmd = {
      nativeStatus: "cancelled_by_platform",
      expectedOfferEpoch: 1,
      expectedUpdatedAt: acceptUpdatedAt,
      payload: { providerSequence: 3, providerEventRef: "e1-c3" },
    };
    await expect(
      instE1.ctrl.syncNativeStatus(idE1, e1Cmd as never, "r5-2c-req"),
    ).rejects.toThrow("e1 close failed once");
    expect(closeEpoch1).toHaveBeenCalledTimes(1);
    const e1UpdatedAt = db.readDurable(idE1)!.updatedAt;
    await instE1.ctrl.syncNativeStatus(idE1, e1Cmd as never, "r5-2c-req");
    expect(closeEpoch1).toHaveBeenCalledTimes(2);
    await instE1.ctrl.syncNativeStatus(
      idE1,
      e1Cmd as never,
      "r5-2c-req-resubmit",
    );
    expect(closeEpoch1).toHaveBeenCalledTimes(3);
    expect(db.readDurable(idE1)!.updatedAt).toBe(e1UpdatedAt);

    // 2d: Queued reconciliation cancel closure retry with expectedUpdatedAt & expectedReconciliationJobId
    const closeRec = vi
      .fn()
      .mockRejectedValueOnce(new Error("rec close failed once"))
      .mockResolvedValue(undefined);
    const idRec = (
      await instNormal.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-rec-retry" },
        "r5-2d-1",
      )
    ).data.mirrorOrderId;
    await instNormal.ctrl.broadcastOrder(
      idRec,
      { candidateDriverIds: [driverId] },
      "r5-2d-2",
    );
    await instNormal.ctrl.acceptForwardedOrder(
      idRec,
      driverIdent(driverId),
      {},
      "r5-2d-3",
    );
    const failRec = (
      await instNormal.ctrl.reportSyncFailure(
        idRec,
        { errorCode: "SIM_ERR", errorMessage: "open job", retryable: true },
        "r5-2d-4",
      )
    ).data;
    const j1 = failRec.reconciliationJob!.reconciliationJobId;
    const recCmd = {
      nativeStatus: "cancelled_by_platform",
      mismatchCount: 0,
      expectedOfferEpoch: 1,
      expectedUpdatedAt: failRec.updatedAt,
      expectedReconciliationJobId: j1,
      payload: { providerSequence: 3, providerEventRef: "rec-c3" },
    };
    const instRec = await db.newInstance(ownedDouble(closeRec));
    await expect(
      instRec.ctrl.completeReconciliation(idRec, recCmd as never, "r5-2d-req"),
    ).rejects.toThrow("rec close failed once");
    expect(closeRec).toHaveBeenCalledTimes(1);
    const recUpdatedAt = db.readDurable(idRec)!.updatedAt;
    await instRec.ctrl.completeReconciliation(
      idRec,
      recCmd as never,
      "r5-2d-req",
    );
    expect(closeRec).toHaveBeenCalledTimes(2);
    await instRec.ctrl.completeReconciliation(
      idRec,
      recCmd as never,
      "r5-2d-req-resubmit",
    );
    expect(closeRec).toHaveBeenCalledTimes(3);
    expect(db.readDurable(idRec)!.updatedAt).toBe(recUpdatedAt);

    // Negative control: after a new reportSyncFailure opens J2, old recCmd must be rejected
    await instRec.ctrl.reportSyncFailure(
      idRec,
      { errorCode: "SIM_J2", errorMessage: "new job", retryable: true },
      "r5-2d-5",
    );
    await expect(
      instRec.ctrl.completeReconciliation(
        idRec,
        recCmd as never,
        "r5-2d-req-resubmit",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_ORDER_REVISION_CONFLICT" } },
    });

    // Negative control: after broadcastOrder, expectedOfferEpoch: 0 is rejected
    const idBc = (
      await instNormal.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-sc017-after-bcast" },
        "r5-2e-1",
      )
    ).data;
    await instNormal.ctrl.broadcastOrder(
      idBc.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "r5-2e-2",
    );
    await expect(
      instNormal.ctrl.syncNativeStatus(
        idBc.mirrorOrderId,
        {
          ...sc017CancelCmd,
          expectedUpdatedAt: idBc.updatedAt,
        } as never,
        "r5-2e-3",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_OFFER_SUPERSEDED" } },
    });
  });

  it("recovers terminal cancel and task closure after lost COMMIT ACK without reopening later independent queued jobs (Codex2 Round 5 #3)", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const db = createTransactionalSqlDouble();
    const instNormal = await db.newInstance();
    const instClose = await db.newInstance({
      registerForwarderSource: vi.fn(),
      cancelForwarderTasks: close,
      findDriverTaskForRead: vi.fn(async () => null),
      listDriverTasksForRead: vi.fn(async () => []),
      listOrdersForRead: vi.fn(async () => []),
    });

    const id = (
      await instNormal.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-lost-commit-recover" },
        "r5-3-1",
      )
    ).data.mirrorOrderId;
    await instNormal.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r5-3-2",
    );
    await instNormal.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r5-3-3",
    );

    const cancelBody = {
      nativeStatus: "cancelled_by_platform",
      payload: { providerSequence: 3, providerEventRef: "lost-c3" },
    };
    db.loseNextCommitAck(1);
    await expect(
      instClose.ctrl.syncNativeStatus(id, cancelBody as never, "r5-3-c3"),
    ).rejects.toMatchObject({
      status: 502,
      response: { error: { code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" } },
    });
    expect(close).toHaveBeenCalledTimes(0);
    expect(db.readDurable(id)).toMatchObject({
      status: "sync_failed",
      lastSyncError: {
        payload: { recordedPlatformOutcome: "cancelled_by_platform" },
      },
      reconciliationJob: { status: "queued" },
    });

    // Older #2 must still reject 409
    await expect(
      instClose.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 2, settlementReference: "SIM-2" },
        },
        "r5-3-stale-2",
      ),
    ).rejects.toMatchObject(conflict);

    // First retry recovers terminal cancel + closes task + completes queued job
    const retry1 = await instClose.ctrl.syncNativeStatus(
      id,
      cancelBody as never,
      "r5-3-c3",
    );
    expect(retry1.data.status).toBe("cancelled_by_platform");
    expect(close).toHaveBeenCalledTimes(1);
    expect(db.readDurable(id)).toMatchObject({
      status: "cancelled_by_platform",
      reconciliationJob: { status: "completed" },
    });
    const updatedAfterRecovery = db.readDurable(id)!.updatedAt;

    // Second retry is idempotent replay
    const retry2 = await instClose.ctrl.syncNativeStatus(
      id,
      cancelBody as never,
      "r5-3-c3",
    );
    expect(retry2.data.status).toBe("cancelled_by_platform");
    expect(close).toHaveBeenCalledTimes(2);
    expect(db.readDurable(id)!.updatedAt).toBe(updatedAfterRecovery);

    // Independent reportSyncFailure opened AFTER lost COMMIT ACK blocks replay of #3
    const idIndep = (
      await instNormal.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-lost-commit-indep" },
        "r5-3b-1",
      )
    ).data.mirrorOrderId;
    await instNormal.ctrl.broadcastOrder(
      idIndep,
      { candidateDriverIds: [driverId] },
      "r5-3b-2",
    );
    await instNormal.ctrl.acceptForwardedOrder(
      idIndep,
      driverIdent(driverId),
      {},
      "r5-3b-3",
    );
    db.loseNextCommitAck(1);
    await expect(
      instClose.ctrl.syncNativeStatus(idIndep, cancelBody as never, "r5-3b-c3"),
    ).rejects.toMatchObject({
      status: 502,
      response: { error: { code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN" } },
    });
    await instNormal.ctrl.reportSyncFailure(
      idIndep,
      { errorCode: "SIM_INDEP", errorMessage: "independent", retryable: true },
      "r5-3b-indep-fail",
    );
    await expect(
      instClose.ctrl.syncNativeStatus(idIndep, cancelBody as never, "r5-3b-c3"),
    ).rejects.toMatchObject(conflict);
  });

  it("isolates manual fallback and reconciliation jobs across broadcast rounds while preserving job history (Codex2 Round 5 #4)", async () => {
    const db = createTransactionalSqlDouble();
    const instA = await db.newInstance();
    const instB = await db.newInstance();

    const id = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-cross-round-mf" },
        "r5-4-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r5-4-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r5-4-3",
    );
    await instA.ctrl.reportSyncFailure(
      id,
      { errorCode: "SIM_R1", errorMessage: "round 1 fail", retryable: true },
      "r5-4-4",
    );
    const r1Done = (
      await instA.ctrl.completeReconciliation(
        id,
        {
          nativeStatus: "lost_race",
          mismatchCount: 1,
          notes: "SIM-round-1",
          payload: { providerSequence: 3, providerEventRef: "r1-lost-3" },
        },
        "r5-4-5",
      )
    ).data;
    const r1JobId = r1Done.reconciliationJob!.reconciliationJobId;

    // Round 2 broadcast + accept clears active manualFallback/lastSyncError/reconciliationJob but keeps history
    await instA.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r5-4-6",
    );
    await instA.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r5-4-7",
    );
    const r2Before = db.readDurable(id)!;
    expect(r2Before.offerEpoch).toBe(2);
    expect(r2Before.manualFallback).toEqual({
      required: false,
      reason: null,
      requestedAt: null,
      requestedBy: null,
      notes: null,
    });
    expect(r2Before.lastSyncError).toBeNull();
    expect(r2Before.reconciliationJob).toBeNull();
    expect(
      (await instB.ctrl.listReconciliationJobs()).data.items.some(
        (j) => j.reconciliationJobId === r1JobId && j.status === "completed",
      ),
    ).toBe(true);

    // Round 2 manual fallback creates a fresh queued job visible in both GETs
    const r2Fb = (
      await instA.ctrl.engageManualFallback(
        id,
        {
          reason: "SIM-round2",
          expectedOfferEpoch: 2,
          expectedUpdatedAt: r2Before.updatedAt,
          notes: null,
        },
        "r5-4-8",
      )
    ).data;
    expect(r2Fb.manualFallback.required).toBe(true);
    expect(r2Fb.manualFallback.notes).toBeNull();
    const r2JobId = r2Fb.reconciliationJob!.reconciliationJobId;
    expect(r2JobId).not.toBe(r1JobId);
    expect(r2Fb.reconciliationJob!.status).toBe("queued");

    const bOrders = (await instB.ctrl.listForwardedOrders()).data.items.filter(
      (o) => o.mirrorOrderId === id,
    );
    const bIssues = (
      await instB.ctrl.listReconciliationIssues()
    ).data.items.filter((i) => i.mirrorOrderId === id);
    expect(bOrders).toHaveLength(1);
    expect(bIssues).toHaveLength(1);
    expect(bIssues[0]!.reconciliationJob.reconciliationJobId).toBe(r2JobId);

    // Completing Round 2 job drops open issues to 0 and keeps both jobs in history
    await instA.ctrl.completeReconciliation(
      id,
      {
        nativeStatus: "cancelled_by_platform",
        mismatchCount: 0,
        expectedOfferEpoch: 2,
        expectedUpdatedAt: r2Fb.updatedAt,
        expectedReconciliationJobId: r2JobId,
        notes: "SIM-round2-done",
      },
      "r5-4-9",
    );
    expect(
      (await instB.ctrl.listReconciliationIssues()).data.items.filter(
        (i) => i.mirrorOrderId === id,
      ),
    ).toHaveLength(0);
    const allJobs = (await instB.ctrl.listReconciliationJobs()).data.items
      .filter((j) => j.mirrorOrderId === id)
      .map((j) => j.reconciliationJobId);
    expect(allJobs).toContain(r1JobId);
    expect(allJobs).toContain(r2JobId);

    // Unclosed Round 1 queued job cannot be resolved against Round 2
    const idOpen = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-cross-round-open-j1" },
        "r5-4b-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      idOpen,
      { candidateDriverIds: [driverId] },
      "r5-4b-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      idOpen,
      driverIdent(driverId),
      {},
      "r5-4b-3",
    );
    const openFail = (
      await instA.ctrl.reportSyncFailure(
        idOpen,
        { errorCode: "SIM_OPEN", errorMessage: "r1 queued", retryable: true },
        "r5-4b-4",
      )
    ).data;
    const openR1JobId = openFail.reconciliationJob!.reconciliationJobId;
    await instA.ctrl.broadcastOrder(
      idOpen,
      { candidateDriverIds: [driverId] },
      "r5-4b-5",
    );
    await instA.ctrl.acceptForwardedOrder(
      idOpen,
      driverIdent(driverId),
      {},
      "r5-4b-6",
    );
    await expect(
      instA.ctrl.completeReconciliation(
        idOpen,
        {
          expectedReconciliationJobId: openR1JobId,
          nativeStatus: "completed",
          mismatchCount: 0,
          notes: "SIM-round-1",
          payload: { providerSequence: 5 },
        },
        "r5-4b-stale",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDER_RECONCILIATION_NOT_FOUND" } },
    });
    const openDriverViews = await instA.ctrl.listDriverTaskViews(
      driverIdent(driverId),
      undefined,
      "r5-4b-view",
    );
    expect(
      openDriverViews.data.items.find((v) => v.taskId === idOpen)
        ?.driverActionState,
    ).toBe("awaiting_platform");

    // Same-round positive control: reportSyncFailure -> engageManualFallback keeps active queued job
    const sameRoundFail = (
      await instA.ctrl.reportSyncFailure(
        idOpen,
        { errorCode: "SIM_R2", errorMessage: "r2 queued", retryable: true },
        "r5-4b-7",
      )
    ).data;
    const sameRoundJobId = sameRoundFail.reconciliationJob!.reconciliationJobId;
    const sameRoundFb = (
      await instA.ctrl.engageManualFallback(
        idOpen,
        {
          reason: "SIM-r2-manual",
          expectedOfferEpoch: 2,
          expectedUpdatedAt: sameRoundFail.updatedAt,
        },
        "r5-4b-8",
      )
    ).data;
    expect(sameRoundFb.reconciliationJob!.reconciliationJobId).toBe(
      sameRoundJobId,
    );
  });

  it("isolates identifiable unsequenced sync replays so they cannot overwrite later settlement while permitting new unsequenced updates and new rounds (Codex2 Round 5 #5)", async () => {
    const db = createTransactionalSqlDouble();
    const instA = await db.newInstance();
    const id = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r5-unseq-replay" },
        "r5-5-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r5-5-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r5-5-3",
    );
    await instA.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "completed",
        payload: { settlementReference: "SIM-first" },
      },
      "unseq-original",
    );
    await instA.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "completed",
        payload: { providerSequence: 5, settlementReference: "SIM-new" },
      },
      "seq-5",
    );
    const beforeReplay = db.readDurable(id)!;

    // Rebuild B and replay original unsequenced requestId + body
    const instB = await db.newInstance();
    await expect(
      instB.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: { settlementReference: "SIM-first" },
        },
        "unseq-original",
      ),
    ).rejects.toMatchObject(conflict);
    const afterReplay = db.readDurable(id)!;
    expect(afterReplay.authoritativeSnapshot.settlementReference).toBe(
      "SIM-new",
    );
    expect(afterReplay.updatedAt).toBe(beforeReplay.updatedAt);

    // Positive control: a new unsequenced requestId can still amend settlement
    await instB.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "completed",
        payload: { settlementReference: "SIM-amended" },
      },
      "unseq-amend",
    );
    expect(db.readDurable(id)?.authoritativeSnapshot.settlementReference).toBe(
      "SIM-amended",
    );

    // Positive control: after a new broadcast round, reusing unseq-original succeeds
    await instB.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r5-5-bcast-2",
    );
    await instB.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r5-5-acc-2",
    );
    await instB.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "completed",
        payload: { settlementReference: "SIM-round2" },
      },
      "unseq-original",
    );
    expect(db.readDurable(id)?.authoritativeSnapshot.settlementReference).toBe(
      "SIM-round2",
    );
  });

  it("prevents delayed rollback sync_failed fallback from overwriting committed cancellation, re-broadcast round, or independent new job (Codex2 Round 6 #1)", async () => {
    const db = createTransactionalSqlDouble();
    const instA = await db.newInstance();
    const instB = await db.newInstance();
    const instC = await db.newInstance();

    // 1a: syncNativeStatus completed #2 rolls back, then A commits cancel #3 before B's fallback runs
    const id = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d1-sync" },
        "r6-1a-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r6-1a-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r6-1a-3",
    );
    const confirmed = (
      await instA.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1, providerEventRef: "r6-1a-c1" },
        },
        "r6-1a-4",
      )
    ).data;
    const confirmedDurable = db.readDurable(id)!;
    await instB.ctrl.listForwardedOrders();

    const origPersistB = instB.repository.persistChanges.bind(instB.repository);
    const origTxB = instB.repository.withTransaction.bind(instB.repository);
    const origFindB = instB.repository.findOrderByMirrorId.bind(
      instB.repository,
    );
    let threwCompleted = false;
    let txCountB = 0;
    let nonTxFallbackReadCalled = false;
    instB.repository.persistChanges = async (changes, executor) => {
      const order = changes.forwardedOrders?.[0];
      if (!threwCompleted && order?.status === "completed_synced") {
        threwCompleted = true;
        throw new Error("simulated completed write rollback");
      }
      return origPersistB(changes, executor);
    };
    instB.repository.withTransaction = async (fn) => {
      txCountB += 1;
      if (txCountB === 2) {
        // Commit A's cancellation #3 after B's rollback and before B's fallback tx locks the row
        await instA.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "cancelled_by_platform",
            payload: { providerSequence: 3, providerEventRef: "r6-1a-c3" },
          },
          "r6-1a-a-cancel",
        );
      }
      return origTxB(fn);
    };
    instB.repository.findOrderByMirrorId = async (
      mirrorId,
      executor,
      forUpdate,
    ) => {
      if (threwCompleted && mirrorId === id && !executor) {
        nonTxFallbackReadCalled = true;
      }
      return origFindB(mirrorId, executor, forUpdate);
    };

    const staleCompletedCmd = {
      nativeStatus: "completed" as const,
      expectedOfferEpoch: 1,
      expectedUpdatedAt: confirmedDurable.updatedAt,
      payload: { providerSequence: 2, settlementReference: "SIM-stale2" },
    };
    await expect(
      instB.ctrl.syncNativeStatus(id, staleCompletedCmd, "r6-1a-b-complete"),
    ).rejects.toMatchObject({
      status: 502,
      response: {
        error: {
          code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          details: { persisted: false },
        },
      },
    });
    instB.repository.persistChanges = origPersistB;
    instB.repository.withTransaction = origTxB;
    instB.repository.findOrderByMirrorId = origFindB;
    expect(threwCompleted).toBe(true);
    expect(txCountB).toBe(2);
    expect(nonTxFallbackReadCalled).toBe(false);
    expect(confirmed.status).toBe("confirmed_by_platform");

    // Durable state must remain cancelled_by_platform #3, NOT sync_failed #1
    const durableAfterB = db.readDurable(id)!;
    expect(durableAfterB.status).toBe("cancelled_by_platform");
    expect(durableAfterB.authoritativeSnapshot.providerSequence).toBe(3);
    expect(durableAfterB.reconciliationJob).toBeNull();

    // Retrying unchanged stale #2 on B and reconstructed C with same requestId must both return 409
    await expect(
      instB.ctrl.syncNativeStatus(id, staleCompletedCmd, "r6-1a-b-complete"),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      instC.ctrl.syncNativeStatus(id, staleCompletedCmd, "r6-1a-b-complete"),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      db.readDurable(id)?.authoritativeSnapshot.settlementReference,
    ).not.toBe("SIM-stale2");
    const driverView = await instC.ctrl.listDriverTaskViews(
      driverIdent(driverId),
      undefined,
      "r6-1a-view",
    );
    expect(
      driverView.data.items.find((v) => v.taskId === id)?.driverActionState,
    ).toBe("read_only");

    // 1b: completeReconciliation rollback fallback must also not overwrite A's committed cancel #3
    const idRec = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d1-rec" },
        "r6-1b-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      idRec,
      { candidateDriverIds: [driverId] },
      "r6-1b-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      idRec,
      driverIdent(driverId),
      {},
      "r6-1b-3",
    );
    const openFail = (
      await instA.ctrl.reportSyncFailure(
        idRec,
        { errorCode: "SIM_OPEN", errorMessage: "queued", retryable: true },
        "r6-1b-4",
      )
    ).data;
    const origPersistRec = instB.repository.persistChanges.bind(
      instB.repository,
    );
    const origTxRec = instB.repository.withTransaction.bind(instB.repository);
    const origFindRec = instB.repository.findOrderByMirrorId.bind(
      instB.repository,
    );
    let threwRec = false;
    let txCountRec = 0;
    let nonTxRecFallbackRead = false;
    instB.repository.persistChanges = async (changes, executor) => {
      const order = changes.forwardedOrders?.[0];
      if (!threwRec && order?.status === "completed_synced") {
        threwRec = true;
        throw new Error("simulated rec rollback");
      }
      return origPersistRec(changes, executor);
    };
    instB.repository.withTransaction = async (fn) => {
      txCountRec += 1;
      if (txCountRec === 2) {
        await instA.ctrl.syncNativeStatus(
          idRec,
          {
            nativeStatus: "cancelled_by_platform",
            payload: { providerSequence: 3, providerEventRef: "r6-1b-c3" },
          },
          "r6-1b-a-cancel",
        );
      }
      return origTxRec(fn);
    };
    instB.repository.findOrderByMirrorId = async (
      mirrorId,
      executor,
      forUpdate,
    ) => {
      if (threwRec && mirrorId === idRec && !executor) {
        nonTxRecFallbackRead = true;
      }
      return origFindRec(mirrorId, executor, forUpdate);
    };
    await expect(
      instB.ctrl.completeReconciliation(
        idRec,
        {
          nativeStatus: "completed",
          mismatchCount: 0,
          expectedOfferEpoch: 1,
          expectedUpdatedAt: openFail.updatedAt,
          expectedReconciliationJobId:
            openFail.reconciliationJob!.reconciliationJobId,
          payload: {
            providerSequence: 2,
            settlementReference: "SIM-stale-rec",
          },
        },
        "r6-1b-b-rec",
      ),
    ).rejects.toMatchObject({
      status: 502,
      response: {
        error: {
          code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          details: { persisted: false },
        },
      },
    });
    instB.repository.persistChanges = origPersistRec;
    instB.repository.withTransaction = origTxRec;
    instB.repository.findOrderByMirrorId = origFindRec;
    expect(txCountRec).toBe(2);
    expect(nonTxRecFallbackRead).toBe(false);
    expect(db.readDurable(idRec)?.status).toBe("cancelled_by_platform");
    expect(db.readDurable(idRec)?.reconciliationJob?.status).toBe("completed");

    // 1c: A cancels #3 AND re-broadcasts + accepts (epoch 2) before B's rollback fallback locks row
    const idR2 = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d1-rebroadcast" },
        "r6-1c-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      idR2,
      { candidateDriverIds: [driverId] },
      "r6-1c-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      idR2,
      driverIdent(driverId),
      {},
      "r6-1c-3",
    );
    const r2Conf = db.readDurable(idR2)!;
    const origPersistR2 = instB.repository.persistChanges.bind(
      instB.repository,
    );
    const origTxR2 = instB.repository.withTransaction.bind(instB.repository);
    let threwR2 = false;
    let txCountR2 = 0;
    instB.repository.persistChanges = async (changes, executor) => {
      const order = changes.forwardedOrders?.[0];
      if (!threwR2 && order?.status === "completed_synced") {
        threwR2 = true;
        throw new Error("simulated rollback before fallback tx");
      }
      return origPersistR2(changes, executor);
    };
    instB.repository.withTransaction = async (fn) => {
      txCountR2 += 1;
      if (txCountR2 === 2) {
        // Simulate A committing cancel #3 + broadcast #2 + accept before fallback tx locks the row
        await instA.ctrl.syncNativeStatus(
          idR2,
          {
            nativeStatus: "cancelled_by_platform",
            payload: { providerSequence: 3, providerEventRef: "r6-1c-c3" },
          },
          "r6-1c-a-cancel",
        );
        await instA.ctrl.broadcastOrder(
          idR2,
          { candidateDriverIds: [driverId] },
          "r6-1c-a-bcast2",
        );
        await instA.ctrl.acceptForwardedOrder(
          idR2,
          driverIdent(driverId),
          {},
          "r6-1c-a-acc2",
        );
      }
      return origTxR2(fn);
    };
    await expect(
      instB.ctrl.syncNativeStatus(
        idR2,
        {
          nativeStatus: "completed",
          expectedOfferEpoch: 1,
          expectedUpdatedAt: r2Conf.updatedAt,
          payload: { providerSequence: 2, settlementReference: "SIM-stale-r2" },
        },
        "r6-1c-b-comp",
      ),
    ).rejects.toMatchObject({
      status: 502,
      response: {
        error: {
          code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          details: { persisted: false },
        },
      },
    });
    instB.repository.persistChanges = origPersistR2;
    instB.repository.withTransaction = origTxR2;
    const durableR2 = db.readDurable(idR2)!;
    expect(durableR2.offerEpoch).toBe(2);
    expect(durableR2.status).toBe("accept_pending");
    expect(durableR2.reconciliationJob).toBeNull();
    const r2View = await instC.ctrl.listDriverTaskViews(
      driverIdent(driverId),
      undefined,
      "r6-1c-view",
    );
    expect(
      r2View.data.items.find((v) => v.taskId === idR2)?.driverActionState,
    ).not.toBe("blocked");

    // 1d: A cancels #3 AND opens an independent job via reportSyncFailure before B's fallback locks row
    const idJob = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d1-indep-job" },
        "r6-1d-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      idJob,
      { candidateDriverIds: [driverId] },
      "r6-1d-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      idJob,
      driverIdent(driverId),
      {},
      "r6-1d-3",
    );
    const jobBase = db.readDurable(idJob)!;
    let indepJobId = "";
    const origPersistJob = instB.repository.persistChanges.bind(
      instB.repository,
    );
    const origTxJob = instB.repository.withTransaction.bind(instB.repository);
    let threwJob = false;
    let txCountJob = 0;
    instB.repository.persistChanges = async (changes, executor) => {
      const order = changes.forwardedOrders?.[0];
      if (!threwJob && order?.status === "completed_synced") {
        threwJob = true;
        throw new Error("simulated rollback before fallback tx");
      }
      return origPersistJob(changes, executor);
    };
    instB.repository.withTransaction = async (fn) => {
      txCountJob += 1;
      if (txCountJob === 2) {
        await instA.ctrl.syncNativeStatus(
          idJob,
          {
            nativeStatus: "cancelled_by_platform",
            payload: { providerSequence: 3, providerEventRef: "r6-1d-c3" },
          },
          "r6-1d-a-cancel",
        );
        const indep = (
          await instA.ctrl.reportSyncFailure(
            idJob,
            {
              errorCode: "SIM_INDEP_JOB",
              errorMessage: "keep me",
              retryable: true,
            },
            "r6-1d-a-fail",
          )
        ).data;
        indepJobId = indep.reconciliationJob!.reconciliationJobId;
      }
      return origTxJob(fn);
    };
    await expect(
      instB.ctrl.syncNativeStatus(
        idJob,
        {
          nativeStatus: "completed",
          expectedOfferEpoch: 1,
          expectedUpdatedAt: jobBase.updatedAt,
          payload: {
            providerSequence: 2,
            settlementReference: "SIM-stale-job",
          },
        },
        "r6-1d-b-comp",
      ),
    ).rejects.toMatchObject({ status: 502 });
    instB.repository.persistChanges = origPersistJob;
    instB.repository.withTransaction = origTxJob;
    expect(db.readDurable(idJob)?.reconciliationJob?.reconciliationJobId).toBe(
      indepJobId,
    );
    expect(db.readDurable(idJob)?.lastSyncError?.code).toBe("SIM_INDEP_JOB");
  });

  it("rejects identifiable unsequenced same-request replay when an independent reconciliation job is queued (Codex2 Round 6 #2)", async () => {
    const db = createTransactionalSqlDouble();
    const instA = await db.newInstance();
    const instB = await db.newInstance();

    const id = (
      await instA.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d2-unseq-queued" },
        "r6-2-1",
      )
    ).data.mirrorOrderId;
    await instA.ctrl.broadcastOrder(
      id,
      { candidateDriverIds: [driverId] },
      "r6-2-2",
    );
    await instA.ctrl.acceptForwardedOrder(
      id,
      driverIdent(driverId),
      {},
      "r6-2-3",
    );

    const origBody = {
      nativeStatus: "cancelled_by_platform" as const,
      payload: { reason: "SIM-original" },
    };
    await instA.ctrl.syncNativeStatus(id, origBody, "orig");
    const updatedAfterOrig = db.readDurable(id)!.updatedAt;

    // Resending same body and requestId without expectedUpdatedAt is a pure replay
    await instB.ctrl.syncNativeStatus(id, origBody, "orig");
    expect(db.readDurable(id)!.updatedAt).toBe(updatedAfterOrig);

    // Open an independent reconciliation job
    const indep = (
      await instA.ctrl.reportSyncFailure(
        id,
        {
          errorCode: "SIM_NEW",
          errorMessage: "new open issue",
          retryable: true,
        },
        "r6-2-new-fail",
      )
    ).data;
    expect(
      (await instB.ctrl.listReconciliationIssues()).data.items.filter(
        (i) => i.mirrorOrderId === id,
      ),
    ).toHaveLength(1);

    // Resending same body and requestId must NOT close SIM_NEW
    await expect(
      instB.ctrl.syncNativeStatus(id, origBody, "orig"),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_ORDER_ALREADY_RESOLVED" } },
    });
    expect(db.readDurable(id)?.reconciliationJob?.reconciliationJobId).toBe(
      indep.reconciliationJob!.reconciliationJobId,
    );
    expect(db.readDurable(id)?.reconciliationJob?.status).toBe("queued");
    expect(
      (await instB.ctrl.listReconciliationIssues()).data.items.filter(
        (i) => i.mirrorOrderId === id,
      ),
    ).toHaveLength(1);

    // Positive control: a new unsequenced requestId can still amend/resolve
    await instA.ctrl.syncNativeStatus(
      id,
      {
        nativeStatus: "cancelled_by_platform",
        payload: { reason: "SIM-amend-resolve" },
      },
      "r6-2-new-req",
    );
    expect(db.readDurable(id)?.reconciliationJob?.status).toBe("completed");
    expect(
      (await instB.ctrl.listReconciliationIssues()).data.items.filter(
        (i) => i.mirrorOrderId === id,
      ),
    ).toHaveLength(0);
  });

  it("allows unchanged SC-017 and pre-broadcast reconciliation 0->1 retries without optional payload JSON to finish task closure (Codex2 Round 6 #3)", async () => {
    const db = createTransactionalSqlDouble();
    const instNormal = await db.newInstance();

    // 3a: SC-017 without optional payload JSON and changing requestId per attempt
    let sc017Close = 0;
    const instSc017 = await db.newInstance({
      registerForwarderSource: vi.fn(),
      cancelForwarderTasks: vi.fn(async () => {
        sc017Close += 1;
        if (sc017Close === 1) throw new Error("sc017 close failed once");
      }),
      findDriverTaskForRead: vi.fn(async () => null),
      listDriverTasksForRead: vi.fn(async () => []),
      listOrdersForRead: vi.fn(async () => []),
    });
    const ing = (
      await instSc017.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d3-sc017-nopayload" },
        "r6-3a-1",
      )
    ).data;
    const sc017Body = {
      nativeStatus: "cancelled_by_platform" as const,
      expectedOfferEpoch: 0,
      expectedUpdatedAt: ing.updatedAt,
    };
    await expect(
      instSc017.ctrl.syncNativeStatus(
        ing.mirrorOrderId,
        sc017Body,
        "sdk-req-1",
      ),
    ).rejects.toThrow("sc017 close failed once");
    expect(sc017Close).toBe(1);
    const afterCommitSc017 = db.readDurable(ing.mirrorOrderId)!.updatedAt;

    const retrySc017 = await instSc017.ctrl.syncNativeStatus(
      ing.mirrorOrderId,
      sc017Body,
      "sdk-req-2",
    );
    expect(retrySc017.data.status).toBe("cancelled_by_platform");
    expect(sc017Close).toBe(2);
    expect(db.readDurable(ing.mirrorOrderId)!.updatedAt).toBe(afterCommitSc017);

    // Negative control: different nativeStatus with epoch 0 is rejected
    await expect(
      instSc017.ctrl.syncNativeStatus(
        ing.mirrorOrderId,
        {
          nativeStatus: "lost_race",
          expectedOfferEpoch: 0,
          expectedUpdatedAt: ing.updatedAt,
        },
        "sdk-req-3",
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Negative control: after re-broadcast (epoch 2), old epoch 0 retry is rejected
    await instSc017.ctrl.broadcastOrder(
      ing.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "r6-3a-bcast",
    );
    await expect(
      instSc017.ctrl.syncNativeStatus(
        ing.mirrorOrderId,
        sc017Body,
        "sdk-req-4",
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "FORWARDED_OFFER_SUPERSEDED" } },
    });

    // 3b: Pre-broadcast engageManualFallback (still epoch 0) -> completeReconciliation cancel #3 -> close fails once -> retry succeeds
    let recClose = 0;
    const instRec = await db.newInstance({
      registerForwarderSource: vi.fn(),
      cancelForwarderTasks: vi.fn(async () => {
        recClose += 1;
        if (recClose === 1)
          throw new Error("pre-broadcast rec close failed once");
      }),
      findDriverTaskForRead: vi.fn(async () => null),
      listDriverTasksForRead: vi.fn(async () => []),
      listOrdersForRead: vi.fn(async () => []),
    });
    const ingRec = (
      await instNormal.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d3-rec-epoch0" },
        "r6-3b-1",
      )
    ).data;
    const fb = (
      await instNormal.ctrl.engageManualFallback(
        ingRec.mirrorOrderId,
        {
          reason: "SIM-pre-bcast-fb",
          expectedOfferEpoch: 0,
          expectedUpdatedAt: ingRec.updatedAt,
        },
        "r6-3b-2",
      )
    ).data;
    expect(fb.offerEpoch ?? 0).toBe(0);
    const recBody = {
      nativeStatus: "cancelled_by_platform" as const,
      mismatchCount: 0,
      expectedOfferEpoch: 0,
      expectedUpdatedAt: fb.updatedAt,
      expectedReconciliationJobId: fb.reconciliationJob!.reconciliationJobId,
      payload: { providerSequence: 3, providerEventRef: "cancel-3" },
    };
    await expect(
      instRec.ctrl.completeReconciliation(
        ingRec.mirrorOrderId,
        recBody,
        "r6-3b-req",
      ),
    ).rejects.toThrow("pre-broadcast rec close failed once");
    expect(recClose).toBe(1);
    const afterCommitRec = db.readDurable(ingRec.mirrorOrderId)!.updatedAt;

    const retryRec1 = await instRec.ctrl.completeReconciliation(
      ingRec.mirrorOrderId,
      recBody,
      "r6-3b-req",
    );
    expect(retryRec1.data.status).toBe("cancelled_by_platform");
    expect(recClose).toBe(2);
    expect(db.readDurable(ingRec.mirrorOrderId)!.updatedAt).toBe(
      afterCommitRec,
    );

    const retryRec2 = await instRec.ctrl.completeReconciliation(
      ingRec.mirrorOrderId,
      recBody,
      "r6-3b-req-2",
    );
    expect(retryRec2.data.status).toBe("cancelled_by_platform");
    expect(recClose).toBe(3);
    expect(db.readDurable(ingRec.mirrorOrderId)!.updatedAt).toBe(
      afterCommitRec,
    );

    // Negative control: cross-operation syncNativeStatus cannot replay reconciliation
    await expect(
      instRec.ctrl.syncNativeStatus(
        ingRec.mirrorOrderId,
        {
          nativeStatus: "cancelled_by_platform",
          expectedOfferEpoch: 0,
          expectedUpdatedAt: fb.updatedAt,
          payload: { providerSequence: 3, providerEventRef: "cancel-3" },
        },
        "r6-3b-cross",
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Negative control: after subsequent reportSyncFailure, old recBody is rejected
    await instRec.ctrl.reportSyncFailure(
      ingRec.mirrorOrderId,
      { errorCode: "SIM_AFTER", errorMessage: "after", retryable: true },
      "r6-3b-after",
    );
    await expect(
      instRec.ctrl.completeReconciliation(
        ingRec.mirrorOrderId,
        recBody,
        "r6-3b-req",
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("preserves original retry identity and reconciliation job chain across consecutive own failures without matching independent jobs (Codex2 Round 6 #4)", async () => {
    const db = createTransactionalSqlDouble();
    const instNormal = await db.newInstance();

    // 4a: syncNativeStatus fails persistChanges twice (502 -> 502), 3rd succeeds
    let syncClose = 0;
    const instSync = await db.newInstance({
      registerForwarderSource: vi.fn(),
      cancelForwarderTasks: vi.fn(async () => {
        syncClose += 1;
      }),
      findDriverTaskForRead: vi.fn(async () => null),
      listDriverTasksForRead: vi.fn(async () => []),
      listOrdersForRead: vi.fn(async () => []),
    });
    const idSync = (
      await instNormal.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d4-sync-2fail" },
        "r6-4a-1",
      )
    ).data.mirrorOrderId;
    await instNormal.ctrl.broadcastOrder(
      idSync,
      { candidateDriverIds: [driverId] },
      "r6-4a-2",
    );
    await instNormal.ctrl.acceptForwardedOrder(
      idSync,
      driverIdent(driverId),
      {},
      "r6-4a-3",
    );
    const t0Sync = db.readDurable(idSync)!.updatedAt;
    const origPersistSync = instSync.repository.persistChanges.bind(
      instSync.repository,
    );
    let syncFailCount = 0;
    instSync.repository.persistChanges = async (changes, executor) => {
      const order = changes.forwardedOrders?.[0];
      if (order?.status === "cancelled_by_platform" && syncFailCount < 2) {
        syncFailCount += 1;
        throw new Error(`simulated sync fail #${syncFailCount}`);
      }
      return origPersistSync(changes, executor);
    };
    const syncCmd = {
      nativeStatus: "cancelled_by_platform" as const,
      expectedOfferEpoch: 1,
      expectedUpdatedAt: t0Sync,
      payload: { providerSequence: 3, providerEventRef: "r6-4a-c3" },
    };
    await expect(
      instSync.ctrl.syncNativeStatus(idSync, syncCmd, "r6-4a-req"),
    ).rejects.toMatchObject({ status: 502 });
    await expect(
      instSync.ctrl.syncNativeStatus(idSync, syncCmd, "r6-4a-req"),
    ).rejects.toMatchObject({ status: 502 });
    expect(syncFailCount).toBe(2);
    instSync.repository.persistChanges = origPersistSync;

    const syncOk = await instSync.ctrl.syncNativeStatus(
      idSync,
      syncCmd,
      "r6-4a-req",
    );
    expect(syncOk.data.status).toBe("cancelled_by_platform");
    expect(db.readDurable(idSync)?.reconciliationJob?.status).toBe("completed");
    expect(syncClose).toBe(1);

    // 4b: completeReconciliation fails persistChanges twice (502 -> 502), 3rd succeeds
    let recClose = 0;
    const instRec = await db.newInstance({
      registerForwarderSource: vi.fn(),
      cancelForwarderTasks: vi.fn(async () => {
        recClose += 1;
        if (recClose === 1) throw new Error("rec close failed once");
      }),
      findDriverTaskForRead: vi.fn(async () => null),
      listDriverTasksForRead: vi.fn(async () => []),
      listOrdersForRead: vi.fn(async () => []),
    });
    const idRec = (
      await instNormal.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d4-rec-2fail" },
        "r6-4b-1",
      )
    ).data.mirrorOrderId;
    await instNormal.ctrl.broadcastOrder(
      idRec,
      { candidateDriverIds: [driverId] },
      "r6-4b-2",
    );
    await instNormal.ctrl.acceptForwardedOrder(
      idRec,
      driverIdent(driverId),
      {},
      "r6-4b-3",
    );
    const j1 = (
      await instNormal.ctrl.reportSyncFailure(
        idRec,
        { errorCode: "SIM_J1", errorMessage: "open j1", retryable: true },
        "r6-4b-4",
      )
    ).data;
    const recCmd = {
      nativeStatus: "cancelled_by_platform" as const,
      mismatchCount: 0,
      expectedOfferEpoch: 1,
      expectedUpdatedAt: j1.updatedAt,
      expectedReconciliationJobId: j1.reconciliationJob!.reconciliationJobId,
      payload: { providerSequence: 3, providerEventRef: "r6-4b-c3" },
    };
    const origPersistRec = instRec.repository.persistChanges.bind(
      instRec.repository,
    );
    let recFailCount = 0;
    instRec.repository.persistChanges = async (changes, executor) => {
      const order = changes.forwardedOrders?.[0];
      if (order?.status === "cancelled_by_platform" && recFailCount < 2) {
        recFailCount += 1;
        throw new Error(`simulated rec fail #${recFailCount}`);
      }
      return origPersistRec(changes, executor);
    };
    await expect(
      instRec.ctrl.completeReconciliation(idRec, recCmd, "r6-4b-req"),
    ).rejects.toMatchObject({ status: 502 });
    await expect(
      instRec.ctrl.completeReconciliation(idRec, recCmd, "r6-4b-req"),
    ).rejects.toMatchObject({ status: 502 });
    expect(recFailCount).toBe(2);
    instRec.repository.persistChanges = origPersistRec;

    // 3rd persists cancel (under JF2) but close throws once; 4th with original T0+J1 replays closure
    await expect(
      instRec.ctrl.completeReconciliation(idRec, recCmd, "r6-4b-req"),
    ).rejects.toThrow("rec close failed once");
    expect(recClose).toBe(1);
    const recRetry = await instRec.ctrl.completeReconciliation(
      idRec,
      recCmd,
      "r6-4b-req",
    );
    expect(recRetry.data.status).toBe("cancelled_by_platform");
    expect(recClose).toBe(2);
    expect(db.readDurable(idRec)?.reconciliationJob?.status).toBe("completed");

    // 4c: Lost COMMIT ACK on Attempt 1, Attempt 2 persists cancel but close throws, Attempt 3 with original T0+J1 succeeds
    let lostClose = 0;
    const instLost = await db.newInstance({
      registerForwarderSource: vi.fn(),
      cancelForwarderTasks: vi.fn(async () => {
        lostClose += 1;
        if (lostClose === 1) throw new Error("lost close failed once");
      }),
      findDriverTaskForRead: vi.fn(async () => null),
      listDriverTasksForRead: vi.fn(async () => []),
      listOrdersForRead: vi.fn(async () => []),
    });
    const idLost = (
      await instNormal.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d4-rec-lost" },
        "r6-4c-1",
      )
    ).data.mirrorOrderId;
    await instNormal.ctrl.broadcastOrder(
      idLost,
      { candidateDriverIds: [driverId] },
      "r6-4c-2",
    );
    await instNormal.ctrl.acceptForwardedOrder(
      idLost,
      driverIdent(driverId),
      {},
      "r6-4c-3",
    );
    const j1Lost = (
      await instNormal.ctrl.reportSyncFailure(
        idLost,
        { errorCode: "SIM_J1_L", errorMessage: "open j1", retryable: true },
        "r6-4c-4",
      )
    ).data;
    const recLostCmd = {
      nativeStatus: "cancelled_by_platform" as const,
      mismatchCount: 0,
      expectedOfferEpoch: 1,
      expectedUpdatedAt: j1Lost.updatedAt,
      expectedReconciliationJobId:
        j1Lost.reconciliationJob!.reconciliationJobId,
      payload: { providerSequence: 3, providerEventRef: "r6-4c-c3" },
    };
    db.loseNextCommitAck(1);
    await expect(
      instLost.ctrl.completeReconciliation(idLost, recLostCmd, "r6-4c-req"),
    ).rejects.toMatchObject({ status: 502 });
    await expect(
      instLost.ctrl.completeReconciliation(idLost, recLostCmd, "r6-4c-req"),
    ).rejects.toThrow("lost close failed once");
    expect(lostClose).toBe(1);
    const lostRetry = await instLost.ctrl.completeReconciliation(
      idLost,
      recLostCmd,
      "r6-4c-req",
    );
    expect(lostRetry.data.status).toBe("cancelled_by_platform");
    expect(lostClose).toBe(2);

    // 4d: Negative control — independent reportSyncFailure after Attempt 1 failure must reject original recCmd with 409
    const idNeg = (
      await instNormal.ctrl.ingestInboundOrder(
        { ...f.inboundOrder, externalOrderId: "F09-r6-d4-rec-neg" },
        "r6-4d-1",
      )
    ).data.mirrorOrderId;
    await instNormal.ctrl.broadcastOrder(
      idNeg,
      { candidateDriverIds: [driverId] },
      "r6-4d-2",
    );
    await instNormal.ctrl.acceptForwardedOrder(
      idNeg,
      driverIdent(driverId),
      {},
      "r6-4d-3",
    );
    const j1Neg = (
      await instNormal.ctrl.reportSyncFailure(
        idNeg,
        { errorCode: "SIM_J1_N", errorMessage: "open j1", retryable: true },
        "r6-4d-4",
      )
    ).data;
    const recNegCmd = {
      nativeStatus: "cancelled_by_platform" as const,
      mismatchCount: 0,
      expectedOfferEpoch: 1,
      expectedUpdatedAt: j1Neg.updatedAt,
      expectedReconciliationJobId: j1Neg.reconciliationJob!.reconciliationJobId,
      payload: { providerSequence: 3, providerEventRef: "r6-4d-c3" },
    };
    const origPersistNeg = instRec.repository.persistChanges.bind(
      instRec.repository,
    );
    let failOnceNeg = true;
    instRec.repository.persistChanges = async (changes, executor) => {
      const order = changes.forwardedOrders?.[0];
      if (failOnceNeg && order?.status === "cancelled_by_platform") {
        failOnceNeg = false;
        throw new Error("one failure");
      }
      return origPersistNeg(changes, executor);
    };
    await expect(
      instRec.ctrl.completeReconciliation(idNeg, recNegCmd, "r6-4d-req"),
    ).rejects.toMatchObject({ status: 502 });
    instRec.repository.persistChanges = origPersistNeg;

    await instNormal.ctrl.reportSyncFailure(
      idNeg,
      { errorCode: "SIM_INDEP", errorMessage: "indep job", retryable: true },
      "r6-4d-indep",
    );
    await expect(
      instRec.ctrl.completeReconciliation(idNeg, recNegCmd, "r6-4d-req"),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("clears prior-round cancellation settlementReference across re-broadcast, sync, and reconciliation while preserving routing and same-round replay (Codex2 Round 7 #1)", async () => {
    const db = createTransactionalSqlDouble();
    const a = await db.newInstance();
    const b = await db.newInstance();
    const driver2 = "drv-demo-004";
    const pickup = f.inboundOrder.payload.pickup;
    const dropoff = f.inboundOrder.payload.dropoff;

    // 1a: Round 1 cancelled_by_platform with settlementReference -> same-round replay keeps it ->
    // Round 2 re-broadcast to drv-demo-004 strips it while keeping routing -> Round 2 accept_pending
    // and empty-payload completed sync have no settlementReference.
    const idSync = (
      await a.ctrl.ingestInboundOrder(
        {
          ...f.inboundOrder,
          externalOrderId: "F09-r8-clear-sync",
          payload: {
            ...f.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "r8-1a-1",
      )
    ).data.mirrorOrderId;
    await a.ctrl.broadcastOrder(
      idSync,
      { candidateDriverIds: [driverId] },
      "r8-1a-2",
    );
    await b.ctrl.acceptForwardedOrder(
      idSync,
      driverIdent(driverId),
      {},
      "r8-1a-3",
    );
    await a.ctrl.syncNativeStatus(
      idSync,
      {
        nativeStatus: "cancelled_by_platform",
        payload: {
          providerSequence: 1,
          settlementReference: "SIM-only-for-driver1",
        },
      },
      "r8-1a-cancel",
    );
    // Same-round replay keeps SIM-only-for-driver1
    const replay = await b.ctrl.syncNativeStatus(
      idSync,
      {
        nativeStatus: "cancelled_by_platform",
        payload: {
          providerSequence: 1,
          settlementReference: "SIM-only-for-driver1",
        },
      },
      "r8-1a-cancel",
    );
    expect(replay.data.authoritativeSnapshot.settlementReference).toBe(
      "SIM-only-for-driver1",
    );

    await a.ctrl.broadcastOrder(
      idSync,
      { candidateDriverIds: [driver2] },
      "r8-1a-b2",
    );
    const afterBroadcast = db.readDurable(idSync)!;
    expect(afterBroadcast.offerEpoch).toBe(2);
    expect(afterBroadcast.status).toBe("broadcasted");
    expect(
      afterBroadcast.authoritativeSnapshot.settlementReference,
    ).toBeUndefined();
    expect(afterBroadcast.authoritativeSnapshot.pickup).toEqual(pickup);
    expect(afterBroadcast.authoritativeSnapshot.dropoff).toEqual(dropoff);
    expect(afterBroadcast.authoritativeSnapshot.serviceBucket).toBe(
      "business_dispatch",
    );

    await b.ctrl.acceptForwardedOrder(
      idSync,
      driverIdent(driver2),
      {},
      "r8-1a-acc2",
    );
    expect(
      db.readDurable(idSync)!.authoritativeSnapshot.settlementReference,
    ).toBeUndefined();

    await a.ctrl.syncNativeStatus(
      idSync,
      { nativeStatus: "completed" },
      "r8-1a-done",
    );
    const doneRow = db.readDurable(idSync)!;
    expect(doneRow.status).toBe("completed_synced");
    expect(doneRow.acceptedDriverId).toBe(driver2);
    expect(doneRow.authoritativeSnapshot.settlementReference).toBeUndefined();
    expect(doneRow.authoritativeSnapshot.pickup).toEqual(pickup);
    expect(doneRow.authoritativeSnapshot.dropoff).toEqual(dropoff);

    // 1b: Round 2 reportSyncFailure + completeReconciliation with empty payload also clears settlementReference
    const idRec = (
      await a.ctrl.ingestInboundOrder(
        {
          ...f.inboundOrder,
          externalOrderId: "F09-r8-clear-rec",
          payload: {
            ...f.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "r8-1b-1",
      )
    ).data.mirrorOrderId;
    await a.ctrl.broadcastOrder(
      idRec,
      { candidateDriverIds: [driverId] },
      "r8-1b-2",
    );
    await b.ctrl.acceptForwardedOrder(
      idRec,
      driverIdent(driverId),
      {},
      "r8-1b-3",
    );
    await a.ctrl.syncNativeStatus(
      idRec,
      {
        nativeStatus: "cancelled_by_platform",
        payload: {
          providerSequence: 1,
          settlementReference: "SIM-only-for-driver1-rec",
        },
      },
      "r8-1b-cancel",
    );
    await a.ctrl.broadcastOrder(
      idRec,
      { candidateDriverIds: [driver2] },
      "r8-1b-b2",
    );
    await b.ctrl.acceptForwardedOrder(
      idRec,
      driverIdent(driver2),
      {},
      "r8-1b-acc2",
    );
    await a.ctrl.reportSyncFailure(
      idRec,
      { errorCode: "SIM_ERR", errorMessage: "needs recon", retryable: true },
      "r8-1b-fail",
    );
    await a.ctrl.completeReconciliation(
      idRec,
      { nativeStatus: "completed", mismatchCount: 0 },
      "r8-1b-rec",
    );
    const recRow = db.readDurable(idRec)!;
    expect(recRow.status).toBe("completed_synced");
    expect(recRow.authoritativeSnapshot.settlementReference).toBeUndefined();

    // Positive control: explicit settlementReference on Round 2 is kept
    await a.ctrl.syncNativeStatus(
      idRec,
      {
        nativeStatus: "completed",
        payload: {
          providerSequence: 2,
          settlementReference: "SIM-round-2-new",
        },
      },
      "r8-1b-new-stl",
    );
    expect(
      db.readDurable(idRec)!.authoritativeSnapshot.settlementReference,
    ).toBe("SIM-round-2-new");

    // 1c: Same-round transition cancelled_by_platform (with settlementReference) -> newer completed (no settlementReference)
    const idSame = (
      await a.ctrl.ingestInboundOrder(
        {
          ...f.inboundOrder,
          externalOrderId: "F09-r8-clear-same-round",
          payload: {
            ...f.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "r8-1c-1",
      )
    ).data.mirrorOrderId;
    await a.ctrl.broadcastOrder(
      idSame,
      { candidateDriverIds: [driverId] },
      "r8-1c-2",
    );
    await b.ctrl.acceptForwardedOrder(
      idSame,
      driverIdent(driverId),
      {},
      "r8-1c-3",
    );
    await a.ctrl.syncNativeStatus(
      idSame,
      {
        nativeStatus: "cancelled_by_platform",
        payload: {
          providerSequence: 1,
          settlementReference: "SIM-cancel-only",
        },
      },
      "r8-1c-cancel",
    );
    await a.ctrl.syncNativeStatus(
      idSame,
      { nativeStatus: "completed", payload: { providerSequence: 2 } },
      "r8-1c-done",
    );
    expect(
      db.readDurable(idSame)!.authoritativeSnapshot.settlementReference,
    ).toBeUndefined();
  });

  it("locks markSyncFailed fallback paths across accept/reject/broadcast and preserves concurrent cancel #3 or epoch 2 (Codex2 Round 7 #2)", async () => {
    const db = createTransactionalSqlDouble();
    const a = await db.newInstance();
    const b = await db.newInstance();
    const driver2 = "drv-demo-004";
    const makeOrder = async (extId: string, d = driverId) => {
      const id = (
        await a.ctrl.ingestInboundOrder(
          {
            ...f.inboundOrder,
            externalOrderId: extId,
            payload: {
              ...f.inboundOrder.payload,
              serviceBucket: "business_dispatch",
            },
          },
          `r8-mk-${extId}`,
        )
      ).data.mirrorOrderId;
      await a.ctrl.broadcastOrder(
        id,
        { candidateDriverIds: [d] },
        `r8-bc-${extId}`,
      );
      return id;
    };

    // 2a: relayDriverAccept (!adapterAcknowledged) raced with cancel #3
    {
      const id = await makeOrder("F09-r8-unack-cancel");
      const ad = (
        b.service as unknown as {
          findAdapter: (p: string) => {
            accept: (q: unknown) => Promise<{ acknowledged: boolean }>;
          };
        }
      ).findAdapter(f.inboundOrder.platformCode);
      const origAccept = ad.accept.bind(ad);
      const origFind = b.repository.findOrderByMirrorId.bind(b.repository);
      const origTx = b.repository.withTransaction.bind(b.repository);
      let miss = false;
      let injected = false;
      let nonExecutorReadsAfterMiss = 0;
      ad.accept = async (q: unknown) => {
        const ack = await origAccept(q);
        miss = true;
        return { ...ack, acknowledged: false };
      };
      b.repository.findOrderByMirrorId = async (
        mirrorId,
        executor,
        forUpdate,
      ) => {
        if (miss && !executor && mirrorId === id) {
          nonExecutorReadsAfterMiss += 1;
        }
        return origFind(mirrorId, executor, forUpdate);
      };
      b.repository.withTransaction = async (fn) => {
        if (miss && !injected) {
          injected = true;
          await a.ctrl.syncNativeStatus(
            id,
            {
              nativeStatus: "cancelled_by_platform",
              payload: { providerSequence: 3 },
            },
            "r8-2a-c3",
          );
        }
        return origTx(fn);
      };
      await b.ctrl
        .acceptForwardedOrder(id, driverIdent(driverId), {}, "r8-2a-acc")
        .catch(() => undefined);
      ad.accept = origAccept;
      b.repository.findOrderByMirrorId = origFind;
      b.repository.withTransaction = origTx;
      expect(injected).toBe(true);
      expect(nonExecutorReadsAfterMiss).toBe(0);
      await expect(
        a.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "completed",
            payload: {
              providerSequence: 2,
              settlementReference: "SIM-late-2",
            },
          },
          "r8-2a-late2",
        ),
      ).rejects.toMatchObject({ status: 409 });
      expect(db.readDurable(id)?.status).toBe("cancelled_by_platform");
      expect(
        db.readDurable(id)?.authoritativeSnapshot.settlementReference,
      ).toBeUndefined();
      expect(db.readDurable(id)?.reconciliationJob).toBeNull();
    }

    // 2b: relayDriverAccept (!adapterAcknowledged) raced with re-broadcast to drv-demo-004 (epoch 2)
    {
      const id = await makeOrder("F09-r8-unack-rebroadcast");
      const ad = (
        b.service as unknown as {
          findAdapter: (p: string) => {
            accept: (q: unknown) => Promise<{ acknowledged: boolean }>;
          };
        }
      ).findAdapter(f.inboundOrder.platformCode);
      const origAccept = ad.accept.bind(ad);
      const origTx = b.repository.withTransaction.bind(b.repository);
      let miss = false;
      let injected = false;
      ad.accept = async (q: unknown) => {
        const ack = await origAccept(q);
        miss = true;
        return { ...ack, acknowledged: false };
      };
      b.repository.withTransaction = async (fn) => {
        if (miss && !injected) {
          injected = true;
          await a.ctrl.broadcastOrder(
            id,
            { candidateDriverIds: [driver2] },
            "r8-2b-bc2",
          );
        }
        return origTx(fn);
      };
      await expect(
        b.ctrl.acceptForwardedOrder(id, driverIdent(driverId), {}, "r8-2b-acc"),
      ).rejects.toMatchObject({ status: expect.any(Number) });
      ad.accept = origAccept;
      b.repository.withTransaction = origTx;
      expect(injected).toBe(true);
      const dur = db.readDurable(id)!;
      expect(dur.offerEpoch).toBe(2);
      expect(dur.status).toBe("broadcasted");
      expect(dur.candidateDriverIds).toEqual([driver2]);
      expect(dur.acceptedDriverId).toBeNull();
      const drv2Accept = await a.ctrl.acceptForwardedOrder(
        id,
        driverIdent(driver2),
        {},
        "r8-2b-d2-acc",
      );
      expect(drv2Accept.data.outcome).toBe("accept_pending");
    }

    // 2c: relayDriverAccept (!adapter) raced with cancel #3 and re-broadcast to drv-demo-004
    {
      const idCancel = await makeOrder("F09-r8-noadapter-cancel");
      const origFindAdapter = (
        b.service as unknown as { findAdapter: (p: string) => unknown }
      ).findAdapter.bind(b.service);
      const origTx = b.repository.withTransaction.bind(b.repository);
      const origMark = b.repository.markAcceptRelayDispatched.bind(
        b.repository,
      );
      let hideAdapter = false;
      let injectedCancel = false;
      (
        b.service as unknown as { findAdapter: (p: string) => unknown }
      ).findAdapter = (p: string) => {
        if (hideAdapter) {
          return undefined;
        }
        return origFindAdapter(p);
      };
      b.repository.withTransaction = async (fn) => {
        if (hideAdapter && !injectedCancel) {
          injectedCancel = true;
          await a.ctrl.syncNativeStatus(
            idCancel,
            {
              nativeStatus: "cancelled_by_platform",
              payload: { providerSequence: 3 },
            },
            "r8-2c-c3",
          );
        }
        return origTx(fn);
      };
      // Trigger after pre-dispatch finds adapter once, then hide adapter for post-dispatch check
      b.repository.markAcceptRelayDispatched = async (...args) => {
        const res = await origMark(...args);
        hideAdapter = true;
        return res;
      };
      await b.ctrl
        .acceptForwardedOrder(idCancel, driverIdent(driverId), {}, "r8-2c-acc")
        .catch(() => undefined);
      b.repository.markAcceptRelayDispatched = origMark;
      (
        b.service as unknown as { findAdapter: (p: string) => unknown }
      ).findAdapter = origFindAdapter;
      b.repository.withTransaction = origTx;
      expect(injectedCancel).toBe(true);
      expect(db.readDurable(idCancel)?.status).toBe("cancelled_by_platform");
      await expect(
        a.ctrl.syncNativeStatus(
          idCancel,
          { nativeStatus: "completed", payload: { providerSequence: 2 } },
          "r8-2c-late2",
        ),
      ).rejects.toMatchObject({ status: 409 });

      const idBc = await makeOrder("F09-r8-noadapter-bc");
      let injectedBc = false;
      hideAdapter = false;
      (
        b.service as unknown as { findAdapter: (p: string) => unknown }
      ).findAdapter = (p: string) => {
        if (hideAdapter) {
          return undefined;
        }
        return origFindAdapter(p);
      };
      b.repository.withTransaction = async (fn) => {
        if (hideAdapter && !injectedBc) {
          injectedBc = true;
          await a.ctrl.broadcastOrder(
            idBc,
            { candidateDriverIds: [driver2] },
            "r8-2c-bc2",
          );
        }
        return origTx(fn);
      };
      b.repository.markAcceptRelayDispatched = async (...args) => {
        const res = await origMark(...args);
        hideAdapter = true;
        return res;
      };
      await expect(
        b.ctrl.acceptForwardedOrder(
          idBc,
          driverIdent(driverId),
          {},
          "r8-2c-acc2",
        ),
      ).rejects.toMatchObject({ status: expect.any(Number) });
      b.repository.markAcceptRelayDispatched = origMark;
      (
        b.service as unknown as { findAdapter: (p: string) => unknown }
      ).findAdapter = origFindAdapter;
      b.repository.withTransaction = origTx;
      expect(injectedBc).toBe(true);
      expect(db.readDurable(idBc)).toMatchObject({
        offerEpoch: 2,
        status: "broadcasted",
        candidateDriverIds: [driver2],
        acceptedDriverId: null,
      });
    }

    // 2d: relayDriverAccept persistChanges failure + cancel #3 (and true rollback positive control)
    {
      const id = await makeOrder("F09-r8-accept-persist-cancel");
      const origPersist = b.repository.persistChanges.bind(b.repository);
      const origTx = b.repository.withTransaction.bind(b.repository);
      let threw = false;
      let injected = false;
      b.repository.persistChanges = async (changes, executor) => {
        if (
          !threw &&
          changes.forwardedOrders?.[0]?.status === "accept_pending"
        ) {
          threw = true;
          throw new Error("sim accept persist fail");
        }
        return origPersist(changes, executor);
      };
      b.repository.withTransaction = async (fn) => {
        if (threw && !injected) {
          injected = true;
          await a.ctrl.syncNativeStatus(
            id,
            {
              nativeStatus: "cancelled_by_platform",
              payload: { providerSequence: 3 },
            },
            "r8-2d-c3",
          );
        }
        return origTx(fn);
      };
      await expect(
        b.ctrl.acceptForwardedOrder(id, driverIdent(driverId), {}, "r8-2d-acc"),
      ).rejects.toMatchObject({ status: 502 });
      b.repository.persistChanges = origPersist;
      b.repository.withTransaction = origTx;
      expect(injected).toBe(true);
      expect(db.readDurable(id)?.status).toBe("cancelled_by_platform");
      await expect(
        a.ctrl.syncNativeStatus(
          id,
          { nativeStatus: "completed", payload: { providerSequence: 2 } },
          "r8-2d-late2",
        ),
      ).rejects.toMatchObject({ status: 409 });

      const idRb = await makeOrder("F09-r8-accept-rollback-pos");
      let threwRb = false;
      b.repository.persistChanges = async (changes, executor) => {
        if (
          !threwRb &&
          changes.forwardedOrders?.[0]?.status === "accept_pending"
        ) {
          threwRb = true;
          throw new Error("sim accept true rollback");
        }
        return origPersist(changes, executor);
      };
      const rbRes = await b.ctrl.acceptForwardedOrder(
        idRb,
        driverIdent(driverId),
        {},
        "r8-2d-rb-acc",
      );
      expect(rbRes.data.outcome).toBe("sync_failed");
      b.repository.persistChanges = origPersist;
      expect(db.readDurable(idRb)?.status).toBe("sync_failed");
      expect(db.readDurable(idRb)?.reconciliationJob?.status).toBe("queued");
    }

    // 2e: rejectForwardedOrder persistChanges failure + cancel #3 (and true rollback positive control)
    {
      const id = await makeOrder("F09-r8-reject-persist-cancel");
      const origPersist = b.repository.persistChanges.bind(b.repository);
      const origTx = b.repository.withTransaction.bind(b.repository);
      let threw = false;
      let injected = false;
      b.repository.persistChanges = async (changes, executor) => {
        if (!threw && changes.forwardedOrders?.[0]?.status === "broadcasted") {
          threw = true;
          throw new Error("sim reject persist fail");
        }
        return origPersist(changes, executor);
      };
      b.repository.withTransaction = async (fn) => {
        if (threw && !injected) {
          injected = true;
          await a.ctrl.syncNativeStatus(
            id,
            {
              nativeStatus: "cancelled_by_platform",
              payload: { providerSequence: 3 },
            },
            "r8-2e-c3",
          );
        }
        return origTx(fn);
      };
      await b.ctrl
        .rejectForwardedOrder(
          id,
          driverIdent(driverId),
          { reason: "busy" },
          "r8-2e-rej",
        )
        .catch(() => undefined);
      b.repository.persistChanges = origPersist;
      b.repository.withTransaction = origTx;
      expect(injected).toBe(true);
      expect(db.readDurable(id)?.status).toBe("cancelled_by_platform");
      await expect(
        a.ctrl.syncNativeStatus(
          id,
          { nativeStatus: "completed", payload: { providerSequence: 2 } },
          "r8-2e-late2",
        ),
      ).rejects.toMatchObject({ status: 409 });

      const idRb = await makeOrder("F09-r8-reject-rollback-pos");
      let threwRb = false;
      b.repository.persistChanges = async (changes, executor) => {
        if (
          !threwRb &&
          changes.forwardedOrders?.[0]?.status === "broadcasted"
        ) {
          threwRb = true;
          throw new Error("sim reject true rollback");
        }
        return origPersist(changes, executor);
      };
      await expect(
        b.ctrl.rejectForwardedOrder(
          idRb,
          driverIdent(driverId),
          { reason: "busy" },
          "r8-2e-rb-rej",
        ),
      ).rejects.toMatchObject({ status: 502 });
      b.repository.persistChanges = origPersist;
      expect(db.readDurable(idRb)?.status).toBe("sync_failed");
      expect(db.readDurable(idRb)?.reconciliationJob?.status).toBe("queued");
    }

    // 2f: broadcastOrder persistChanges failure after confirmed #1 + cancel #3 (and true rollback preserves lastNativeStatus)
    {
      const id = await makeOrder("F09-r8-broadcast-persist-cancel");
      await b.ctrl.acceptForwardedOrder(
        id,
        driverIdent(driverId),
        {},
        "r8-2f-acc",
      );
      await a.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1 },
        },
        "r8-2f-conf",
      );
      const origPersist = b.repository.persistChanges.bind(b.repository);
      const origTx = b.repository.withTransaction.bind(b.repository);
      let threw = false;
      let injected = false;
      b.repository.persistChanges = async (changes, executor) => {
        if (!threw && changes.forwardedOrders?.[0]?.offerEpoch === 2) {
          threw = true;
          throw new Error("sim broadcast persist fail");
        }
        return origPersist(changes, executor);
      };
      b.repository.withTransaction = async (fn) => {
        if (threw && !injected) {
          injected = true;
          await a.ctrl.syncNativeStatus(
            id,
            {
              nativeStatus: "cancelled_by_platform",
              payload: { providerSequence: 3 },
            },
            "r8-2f-c3",
          );
        }
        return origTx(fn);
      };
      await expect(
        b.ctrl.broadcastOrder(
          id,
          { candidateDriverIds: [driver2] },
          "r8-2f-bc2",
        ),
      ).rejects.toMatchObject({ status: 502 });
      b.repository.persistChanges = origPersist;
      b.repository.withTransaction = origTx;
      expect(injected).toBe(true);
      expect(db.readDurable(id)?.status).toBe("cancelled_by_platform");
      await expect(
        a.ctrl.syncNativeStatus(
          id,
          { nativeStatus: "completed", payload: { providerSequence: 2 } },
          "r8-2f-late2",
        ),
      ).rejects.toMatchObject({ status: 409 });

      const idRb = await makeOrder("F09-r8-broadcast-rollback-pos");
      await b.ctrl.acceptForwardedOrder(
        idRb,
        driverIdent(driverId),
        {},
        "r8-2f-rb-acc",
      );
      await a.ctrl.syncNativeStatus(
        idRb,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1 },
        },
        "r8-2f-rb-conf",
      );
      let threwRb = false;
      b.repository.persistChanges = async (changes, executor) => {
        if (!threwRb && changes.forwardedOrders?.[0]?.offerEpoch === 2) {
          threwRb = true;
          throw new Error("sim broadcast true rollback");
        }
        return origPersist(changes, executor);
      };
      await expect(
        b.ctrl.broadcastOrder(
          idRb,
          { candidateDriverIds: [driver2] },
          "r8-2f-rb-bc2",
        ),
      ).rejects.toMatchObject({ status: 502 });
      b.repository.persistChanges = origPersist;
      const durRb = db.readDurable(idRb)!;
      expect(durRb.status).toBe("sync_failed");
      expect(durRb.offerEpoch).toBe(1);
      expect(durRb.lastNativeStatus).toBe("confirmed_by_platform");
      expect(durRb.lastSyncError?.payload?.recordedPlatformOutcome).toBe(
        "confirmed_by_platform",
      );
    }
  });

  it("unifies round confirmation attribution across sync, reconciliation, sync_failed masking, and snapshot winner/round isolation (Codex2 Round 8 #1/#2)", async () => {
    const db = createTransactionalSqlDouble();
    const a = await db.newInstance();
    const b = await db.newInstance();
    const c = await db.newInstance();
    const driver2 = "drv-demo-004";
    const ds = [driverId, driver2];
    const pickup = f.inboundOrder.payload.pickup;
    const dropoff = f.inboundOrder.payload.dropoff;
    let reqSeq = 0;
    const nextReq = (tag: string) => `r9-${tag}-${++reqSeq}`;

    const attachPushSpy = (inst: typeof c) => {
      const dispatchTerminalStatus = vi.fn();
      (
        inst.service as unknown as {
          urgentPushDispatcher: {
            dispatchTerminalStatus: typeof dispatchTerminalStatus;
          };
        }
      ).urgentPushDispatcher = { dispatchTerminalStatus };
      return dispatchTerminalStatus;
    };
    const pushC = attachPushSpy(c);

    const makeOrder = async (tag: string) => {
      const id = (
        await a.ctrl.ingestInboundOrder(
          {
            ...f.inboundOrder,
            externalOrderId: `F09-r9-${tag}-${++reqSeq}`,
            payload: {
              ...f.inboundOrder.payload,
              serviceBucket: "business_dispatch",
            },
          },
          nextReq("ingest"),
        )
      ).data.mirrorOrderId;
      await a.ctrl.broadcastOrder(
        id,
        { candidateDriverIds: ds },
        nextReq("bc"),
      );
      return id;
    };

    const dualAccept = async (id: string) => {
      let release!: () => void;
      let count = 0;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await Promise.all(
        [a, b].map(async (inst, idx) => {
          const adapter = (
            inst.service as unknown as {
              findAdapter: (code: string) => {
                accept: (q: unknown) => Promise<unknown>;
              };
            }
          ).findAdapter(f.inboundOrder.platformCode);
          const orig = adapter.accept.bind(adapter);
          adapter.accept = async (q: unknown) => {
            if (++count === 2) {
              release();
            }
            await gate;
            return orig(q);
          };
          try {
            await inst.service.relayDriverAccept(
              id,
              { driverId: ds[idx]! },
              nextReq(`take-${idx}`),
            );
          } finally {
            adapter.accept = orig;
          }
        }),
      );
    };

    const readTask = async (inst: typeof c, driver: string, id: string) =>
      (
        await inst.ctrl.listDriverTaskViews(
          driverIdent(driver),
          undefined,
          nextReq("task"),
        )
      ).data.items.find((item) => item.taskId === id) ?? null;

    // 1. foreign: only 001 accepted, #1 confirmed 004 (no local basis) -> #2 omitted driver stays null
    {
      const id = await makeOrder("foreign-sync");
      await a.service.relayDriverAccept(id, { driverId }, nextReq("f-take"));
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1, acceptedDriverId: driver2 },
        },
        nextReq("f-c1"),
      );
      expect(db.readDurable(id)?.acceptedDriverId).toBeNull();
      expect(await readTask(c, driverId, id)).toBeNull();
      expect(await readTask(c, driver2, id)).toBeNull();

      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 2, settlementReference: "SIM-only-004" },
        },
        nextReq("f-c2"),
      );
      const dur = db.readDurable(id)!;
      const fresh = await db.newInstance();
      const got = (await fresh.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(dur.acceptedDriverId).toBeNull();
      expect(got.acceptedDriverId).toBeNull();
      expect(dur.authoritativeSnapshot.acceptedDriverId).toBe(driver2);
      expect(dur.authoritativeSnapshot.settlementReference).toBe(
        "SIM-only-004",
      );
      expect(await readTask(fresh, driverId, id)).toBeNull();
      expect(await readTask(fresh, driver2, id)).toBeNull();

      // Explicit #3 naming 004 (still no local basis) must NOT grant task to 004
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 3, acceptedDriverId: driver2 },
        },
        nextReq("f-c3-foreign"),
      );
      expect(db.readDurable(id)?.acceptedDriverId).toBeNull();
      expect(await readTask(c, driver2, id)).toBeNull();

      // Legal explicit correction #4 naming 001 (who DID accept) grants 001 and clears 004 settlement
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 4, acceptedDriverId: driverId },
        },
        nextReq("f-c4-local"),
      );
      const corrected = db.readDurable(id)!;
      expect(corrected.acceptedDriverId).toBe(driverId);
      expect(corrected.authoritativeSnapshot.acceptedDriverId).toBe(driverId);
      expect(
        corrected.authoritativeSnapshot.settlementReference,
      ).toBeUndefined();
      expect((await readTask(c, driverId, id))?.driverActionState).toBe(
        "completed",
      );
    }

    // 1b. foreign masked by sync_failed (direct sync AND reconciliation cross-check + 0 cancel pushes to 001)
    for (const mode of ["sync", "recon"] as const) {
      const id = await makeOrder(`foreign-masked-${mode}`);
      await a.service.relayDriverAccept(id, { driverId }, nextReq("fm-take"));
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1, acceptedDriverId: driver2 },
        },
        nextReq("fm-c1"),
      );
      await a.ctrl.reportSyncFailure(
        id,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        nextReq("fm-err"),
      );
      // During sync_failed, neither 001 nor 004 may see the task
      expect(await readTask(c, driverId, id)).toBeNull();
      expect(await readTask(c, driver2, id)).toBeNull();

      const payload = {
        providerSequence: 2,
        settlementReference: "SIM-only-004",
      };
      if (mode === "recon") {
        await b.ctrl.completeReconciliation(
          id,
          { nativeStatus: "completed", mismatchCount: 0, payload },
          nextReq("fm-rec"),
        );
      } else {
        await c.ctrl.syncNativeStatus(
          id,
          { nativeStatus: "completed", payload },
          nextReq("fm-sync"),
        );
      }
      const dur = db.readDurable(id)!;
      expect(dur.acceptedDriverId).toBeNull();
      expect(dur.reconciliationJob?.status).toBe("completed");
      expect(dur.authoritativeSnapshot.acceptedDriverId).toBe(driver2);
      expect(dur.authoritativeSnapshot.settlementReference).toBe(
        "SIM-only-004",
      );
      expect(await readTask(c, driverId, id)).toBeNull();
      expect(await readTask(c, driver2, id)).toBeNull();

      pushC.mockClear();
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "cancelled_by_platform",
          payload: { providerSequence: 3 },
        },
        nextReq("fm-cancel"),
      );
      expect(pushC).toHaveBeenCalledTimes(1);
      expect(pushC.mock.calls[0]![0].driverIds).toEqual([]);
    }

    // 2. masked & 3. recon: both accepted, #1 confirmed 004, reportSyncFailure -> omitted #2 restores 004
    for (const mode of ["masked", "recon"] as const) {
      const id = await makeOrder(mode);
      await dualAccept(id);
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1, acceptedDriverId: driver2 },
        },
        nextReq("mr-c1"),
      );
      await a.ctrl.reportSyncFailure(
        id,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        nextReq("mr-err"),
      );
      expect((await readTask(c, driver2, id))?.driverActionState).toBe(
        "blocked",
      );
      expect(await readTask(c, driverId, id)).toBeNull();

      const payload = {
        providerSequence: 2,
        settlementReference: "SIM-only-004",
      };
      if (mode === "recon") {
        await b.ctrl.completeReconciliation(
          id,
          { nativeStatus: "completed", mismatchCount: 0, payload },
          nextReq("mr-rec"),
        );
      } else {
        await c.ctrl.syncNativeStatus(
          id,
          { nativeStatus: "completed", payload },
          nextReq("mr-sync"),
        );
      }
      const dur = db.readDurable(id)!;
      const fresh = await db.newInstance();
      const got = (await fresh.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(dur.status).toBe("completed_synced");
      expect(dur.acceptedDriverId).toBe(driver2);
      expect(got.acceptedDriverId).toBe(driver2);
      expect(dur.reconciliationJob?.status).toBe("completed");
      expect(dur.authoritativeSnapshot.settlementReference).toBe(
        "SIM-only-004",
      );
      expect((await readTask(fresh, driver2, id))?.driverActionState).toBe(
        "completed",
      );
      expect(await readTask(fresh, driverId, id)).toBeNull();
    }

    // 2b. masked cancellation push count: only winner 004 receives 1 push
    {
      const id = await makeOrder("masked-cancel-push");
      await dualAccept(id);
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1, acceptedDriverId: driver2 },
        },
        nextReq("mcp-c1"),
      );
      await a.ctrl.reportSyncFailure(
        id,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        nextReq("mcp-err"),
      );
      pushC.mockClear();
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "cancelled_by_platform",
          payload: { providerSequence: 2 },
        },
        nextReq("mcp-cancel"),
      );
      expect(pushC).toHaveBeenCalledTimes(1);
      expect(pushC.mock.calls[0]![0].driverIds).toEqual([driver2]);
    }

    // 4. change (direct sync, reconciliation, driverId alias, explicit new settlement)
    for (const variant of ["sync", "recon", "alias", "new-settle"] as const) {
      const id = await makeOrder(`change-${variant}`);
      await dualAccept(id);
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1, acceptedDriverId: driver2 },
        },
        nextReq("ch-c1"),
      );
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: {
            providerSequence: 2,
            settlementReference: "SIM-only-004",
            completedAt: "2026-12-27T12:00:00Z",
          },
        },
        nextReq("ch-c2"),
      );
      const payload: Record<string, unknown> =
        variant === "alias"
          ? { providerSequence: 3, driverId }
          : variant === "new-settle"
            ? {
                providerSequence: 3,
                acceptedDriverId: driverId,
                settlementReference: "SIM-only-001",
              }
            : { providerSequence: 3, acceptedDriverId: driverId };
      if (variant === "recon") {
        await a.ctrl.reportSyncFailure(
          id,
          { errorCode: "SIM", errorMessage: "SIM", retryable: true },
          nextReq("ch-err"),
        );
        await b.ctrl.completeReconciliation(
          id,
          { nativeStatus: "completed", mismatchCount: 0, payload },
          nextReq("ch-rec"),
        );
      } else {
        await c.ctrl.syncNativeStatus(
          id,
          { nativeStatus: "completed", payload },
          nextReq("ch-c3"),
        );
      }
      const dur = db.readDurable(id)!;
      expect(dur.acceptedDriverId).toBe(driverId);
      if (variant === "alias") {
        expect(dur.authoritativeSnapshot.acceptedDriverId).toBeUndefined();
        expect(dur.authoritativeSnapshot.driverId).toBe(driverId);
      } else {
        expect(dur.authoritativeSnapshot.acceptedDriverId).toBe(driverId);
      }
      expect(dur.authoritativeSnapshot.settlementReference).toBe(
        variant === "new-settle" ? "SIM-only-001" : undefined,
      );
      expect(dur.authoritativeSnapshot.completedAt).toBeUndefined();
      expect(dur.authoritativeSnapshot.pickup).toEqual(pickup);
      expect(dur.authoritativeSnapshot.dropoff).toEqual(dropoff);
      expect((await readTask(c, driverId, id))?.driverActionState).toBe(
        "completed",
      );
      expect(await readTask(c, driver2, id)).toBeNull();
    }

    // 5. same: same winner supplementary update keeps settlementReference, completedAt, routing
    for (const variant of ["omit", "repeat-driver", "recon"] as const) {
      const id = await makeOrder(`same-${variant}`);
      await dualAccept(id);
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1, acceptedDriverId: driver2 },
        },
        nextReq("sa-c1"),
      );
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: {
            providerSequence: 2,
            settlementReference: "SIM-only-004",
            completedAt: "2026-12-27T12:00:00Z",
          },
        },
        nextReq("sa-c2"),
      );
      const payload: Record<string, unknown> =
        variant === "repeat-driver"
          ? {
              providerSequence: 3,
              acceptedDriverId: driver2,
              notes: "verified",
            }
          : { providerSequence: 3, notes: "verified" };
      if (variant === "recon") {
        await a.ctrl.reportSyncFailure(
          id,
          { errorCode: "SIM", errorMessage: "SIM", retryable: true },
          nextReq("sa-err"),
        );
        await b.ctrl.completeReconciliation(
          id,
          { nativeStatus: "completed", mismatchCount: 0, payload },
          nextReq("sa-rec"),
        );
      } else {
        await c.ctrl.syncNativeStatus(
          id,
          { nativeStatus: "completed", payload },
          nextReq("sa-c3"),
        );
      }
      const dur = db.readDurable(id)!;
      expect(dur.acceptedDriverId).toBe(driver2);
      expect(dur.authoritativeSnapshot.settlementReference).toBe(
        "SIM-only-004",
      );
      expect(dur.authoritativeSnapshot.completedAt).toBe(
        "2026-12-27T12:00:00Z",
      );
      expect(dur.authoritativeSnapshot.notes).toBe("verified");
      expect(dur.authoritativeSnapshot.pickup).toEqual(pickup);
      expect(dur.authoritativeSnapshot.dropoff).toEqual(dropoff);
    }

    // 6. round: cross-round clears prior acceptedDriverId AND driverId alias + settlement/completedAt
    for (const driverKey of ["acceptedDriverId", "driverId"] as const) {
      for (const mode of ["sync", "recon"] as const) {
        const id = await makeOrder(`round-${driverKey}-${mode}`);
        await a.service.relayDriverAccept(id, { driverId }, nextReq("rd-t1"));
        await c.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "cancelled_by_platform",
            payload: {
              providerSequence: 1,
              [driverKey]: driverId,
              settlementReference: "SIM-r1",
              completedAt: "2026-12-27T10:00:00Z",
            },
          },
          nextReq("rd-c1"),
        );
        await a.ctrl.broadcastOrder(
          id,
          { candidateDriverIds: [driver2] },
          nextReq("rd-bc2"),
        );
        const afterBc = db.readDurable(id)!;
        expect(afterBc.offerEpoch).toBe(2);
        expect(afterBc.authoritativeSnapshot.acceptedDriverId).toBeUndefined();
        expect(afterBc.authoritativeSnapshot.driverId).toBeUndefined();
        expect(
          afterBc.authoritativeSnapshot.settlementReference,
        ).toBeUndefined();
        expect(afterBc.authoritativeSnapshot.completedAt).toBeUndefined();
        expect(afterBc.authoritativeSnapshot.pickup).toEqual(pickup);
        expect(afterBc.authoritativeSnapshot.dropoff).toEqual(dropoff);

        await a.service.relayDriverAccept(
          id,
          { driverId: driver2 },
          nextReq("rd-t2"),
        );
        if (mode === "recon") {
          await a.ctrl.reportSyncFailure(
            id,
            { errorCode: "SIM", errorMessage: "SIM", retryable: true },
            nextReq("rd-err"),
          );
          await b.ctrl.completeReconciliation(
            id,
            { nativeStatus: "completed", mismatchCount: 0, payload: {} },
            nextReq("rd-rec"),
          );
        } else {
          await c.ctrl.syncNativeStatus(
            id,
            { nativeStatus: "completed", payload: {} },
            nextReq("rd-done"),
          );
        }
        const done = db.readDurable(id)!;
        expect(done.acceptedDriverId).toBe(driver2);
        expect(done.authoritativeSnapshot.acceptedDriverId).toBeUndefined();
        expect(done.authoritativeSnapshot.driverId).toBeUndefined();
        expect(done.authoritativeSnapshot.settlementReference).toBeUndefined();
        expect((await readTask(c, driver2, id))?.driverActionState).toBe(
          "completed",
        );
        expect(await readTask(c, driverId, id)).toBeNull();
      }
    }

    // 7. undecided controls: single acceptor -> attributes 001; dual acceptors -> null
    {
      const idSingle = await makeOrder("undecided-single");
      await a.service.relayDriverAccept(
        idSingle,
        { driverId },
        nextReq("us-take"),
      );
      await c.ctrl.syncNativeStatus(
        idSingle,
        { nativeStatus: "completed", payload: { providerSequence: 1 } },
        nextReq("us-done"),
      );
      expect(db.readDurable(idSingle)?.acceptedDriverId).toBe(driverId);

      const idDual = await makeOrder("undecided-dual");
      await dualAccept(idDual);
      await c.ctrl.syncNativeStatus(
        idDual,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1 },
        },
        nextReq("ud-conf"),
      );
      expect(db.readDurable(idDual)?.acceptedDriverId).toBeNull();
    }
  });

  it("separates failed sync attempts from effective committed nativeStatus across rollbacks, lost COMMIT ACK, cold readback, and driver views (Codex2 Round 11)", async () => {
    const db = createTransactionalSqlDouble();
    const a = await db.newInstance();
    const b = await db.newInstance();
    const driver2 = "drv-demo-004";
    const fixedNow = "2026-12-27T12:00:00.000Z";
    let seq = 0;
    const req = (tag: string) => `r11-${tag}-${++seq}`;
    const makeOrder = async (tag: string) => {
      const created = await a.ctrl.ingestInboundOrder(
        {
          platformCode: f.inboundOrder.platformCode,
          externalOrderId: `F09-r11-${tag}`,
          payload: {
            serviceBucket: "standard_taxi",
            pickup: f.inboundOrder.payload.pickup,
            dropoff: f.inboundOrder.payload.dropoff,
          },
        },
        req("ingest"),
      );
      await a.ctrl.broadcastOrder(
        created.data.mirrorOrderId,
        { candidateDriverIds: [driverId, driver2] },
        req("bc"),
      );
      return created.data.mirrorOrderId;
    };
    const injectOneRollback = (
      inst: typeof a,
      match: (order: ForwardedOrderRecord) => boolean,
    ) => {
      const orig = inst.repository.persistChanges.bind(inst.repository);
      inst.repository.persistChanges = async (changes, tx) => {
        const res = await orig(changes, tx);
        if (
          tx &&
          changes.forwardedOrders?.[0] &&
          match(changes.forwardedOrders[0])
        ) {
          inst.repository.persistChanges = orig;
          throw new Error("SIM rollback");
        }
        return res;
      };
    };

    // 1. lost_race #3 -> completed #4 (drv-demo-004, SIM-only-004) rollback -> cold readback + exact retry + manual correction
    {
      const id = await makeOrder("lost-complete-rb");
      await a.service.relayDriverAccept(id, { driverId }, req("acc1"));
      await a.ctrl.syncNativeStatus(
        id,
        { nativeStatus: "lost_race", payload: { providerSequence: 3 } },
        req("lost3"),
      );
      injectOneRollback(a, (o) => o.status === "completed_synced");
      await expect(
        a.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "completed",
            payload: {
              providerSequence: 4,
              acceptedDriverId: driver2,
              settlementReference: "SIM-only-004",
            },
          },
          req("comp4"),
        ),
      ).rejects.toMatchObject({ status: 502 });

      const cold = await db.newInstance();
      const loaded = (await cold.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(loaded).toMatchObject({
        status: "sync_failed",
        lastNativeStatus: "lost_race",
        acceptedDriverId: driverId,
        lastSyncError: {
          code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          nativeStatus: "completed",
        },
        reconciliationJob: { status: "queued" },
      });
      expect(cold.service.hasForwardedAcceptance(driverId)).toBe(false);
      expect(await cold.service.listDriverTaskViewsForRead(driverId)).toEqual([
        expect.objectContaining({
          taskId: id,
          localStatus: "sync_failed",
          driverActionState: "blocked",
          nativeStatus: "lost_race",
          allowedActions: [],
        }),
      ]);

      // Exact retry of #4 succeeds with SIM-only-004 and no local winner
      const retried = await cold.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          expectedOfferEpoch: loaded.offerEpoch!,
          expectedUpdatedAt: loaded.updatedAt,
          payload: {
            providerSequence: 4,
            acceptedDriverId: driver2,
            settlementReference: "SIM-only-004",
          },
        },
        req("comp4-retry"),
      );
      expect(retried.data).toMatchObject({
        status: "completed_synced",
        authoritativeSnapshot: {
          settlementReference: "SIM-only-004",
          providerSequence: 4,
        },
      });
      expect(db.readDurable(id)).toMatchObject({
        status: "completed_synced",
        lastNativeStatus: "completed",
        acceptedDriverId: null,
        authoritativeSnapshot: {
          settlementReference: "SIM-only-004",
          providerSequence: 4,
        },
      });
      expect(await cold.service.listDriverTaskViewsForRead(driverId)).toEqual(
        [],
      );

      // Manual correction via completeReconciliation still succeeds
      const idCorr = await makeOrder("lost-complete-corr");
      await a.service.relayDriverAccept(idCorr, { driverId }, req("c-acc1"));
      await a.ctrl.syncNativeStatus(
        idCorr,
        { nativeStatus: "lost_race", payload: { providerSequence: 3 } },
        req("c-lost3"),
      );
      injectOneRollback(a, (o) => o.status === "completed_synced");
      await expect(
        a.ctrl.syncNativeStatus(
          idCorr,
          {
            nativeStatus: "completed",
            payload: {
              providerSequence: 4,
              acceptedDriverId: driver2,
              settlementReference: "SIM-only-004",
            },
          },
          req("c-comp4"),
        ),
      ).rejects.toMatchObject({ status: 502 });
      const corrBefore = db.readDurable(idCorr)!;
      const corrDone = await b.ctrl.completeReconciliation(
        idCorr,
        {
          nativeStatus: "lost_race",
          mismatchCount: 0,
          expectedOfferEpoch: corrBefore.offerEpoch!,
          expectedUpdatedAt: corrBefore.updatedAt,
          expectedReconciliationJobId:
            corrBefore.reconciliationJob!.reconciliationJobId,
          payload: { providerSequence: 5 },
        },
        req("c-recon5"),
      );
      expect(corrDone.data).toMatchObject({
        status: "lost_race",
        reconciliationJob: { status: "completed" },
      });
      expect(db.readDurable(idCorr)).toMatchObject({
        status: "lost_race",
        lastNativeStatus: "lost_race",
        acceptedDriverId: driverId,
        reconciliationJob: { status: "completed" },
      });
      db.table.delete(id);
      db.table.delete(idCorr);
    }

    // 2. confirmed_by_platform #3 (driver1) -> completed #4 (004, SIM-only-004) rollback
    {
      const id = await makeOrder("conf-complete-rb");
      await a.service.relayDriverAccept(id, { driverId }, req("acc1"));
      await a.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 3 },
        },
        req("conf3"),
      );
      injectOneRollback(a, (o) => o.status === "completed_synced");
      await expect(
        a.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "completed",
            payload: {
              providerSequence: 4,
              acceptedDriverId: driver2,
              settlementReference: "SIM-only-004",
            },
          },
          req("comp4"),
        ),
      ).rejects.toMatchObject({ status: 502 });
      const cold = await db.newInstance();
      const order = (await cold.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(order).toMatchObject({
        status: "sync_failed",
        lastNativeStatus: "confirmed_by_platform",
        acceptedDriverId: driverId,
        lastSyncError: { nativeStatus: "completed" },
      });
      expect(cold.service.hasForwardedAcceptance(driverId)).toBe(true);
      const task = (
        await cold.service.listDriverTaskViewsForRead(driverId)
      ).find((item) => item.taskId === id);
      expect(task).toMatchObject({
        localStatus: "sync_failed",
        driverActionState: "blocked",
        nativeStatus: "confirmed_by_platform",
      });
      db.table.delete(id);
    }

    // 3. All 4 rollback baselines from Codex2 #2 keep effective lastNativeStatus and match taskView.nativeStatus
    for (const scenario of [
      {
        tag: "cancel3-conf4",
        setup: async (id: string) => {
          await a.ctrl.syncNativeStatus(
            id,
            {
              nativeStatus: "cancelled_by_platform",
              payload: { providerSequence: 3 },
            },
            req("can3"),
          );
        },
        failVia: "sync" as const,
        failNative: "confirmed_by_platform",
        failPayload: { providerSequence: 4, acceptedDriverId: driver2 },
        expectedLastNative: "cancelled_by_platform",
        expectedBusy: false,
      },
      {
        tag: "pending-conf4",
        setup: async () => {},
        failVia: "sync" as const,
        failNative: "confirmed_by_platform",
        failPayload: { providerSequence: 4, acceptedDriverId: driver2 },
        expectedLastNative: null,
        expectedBusy: true,
      },
      {
        tag: "conf3-cancel4",
        setup: async (id: string) => {
          await a.ctrl.syncNativeStatus(
            id,
            {
              nativeStatus: "confirmed_by_platform",
              payload: { providerSequence: 3 },
            },
            req("conf3"),
          );
        },
        failVia: "sync" as const,
        failNative: "cancelled_by_platform",
        failPayload: { providerSequence: 4 },
        expectedLastNative: "confirmed_by_platform",
        expectedBusy: true,
      },
      {
        tag: "lost3-recon-conf4",
        setup: async (id: string) => {
          await a.ctrl.syncNativeStatus(
            id,
            { nativeStatus: "lost_race", payload: { providerSequence: 3 } },
            req("lost3"),
          );
          await a.ctrl.reportSyncFailure(
            id,
            {
              errorCode: "SIM_RECON_SETUP",
              errorMessage: "SIM recon rollback",
              retryable: true,
            },
            req("fb"),
          );
        },
        failVia: "reconcile" as const,
        failNative: "confirmed_by_platform",
        failPayload: { providerSequence: 4, acceptedDriverId: driver2 },
        expectedLastNative: "lost_race",
        expectedBusy: false,
      },
    ]) {
      const id = await makeOrder(scenario.tag);
      await a.service.relayDriverAccept(id, { driverId }, req("acc"));
      await scenario.setup(id);
      const targetStatus =
        scenario.failNative === "cancelled_by_platform"
          ? "cancelled_by_platform"
          : "confirmed_by_platform";
      injectOneRollback(a, (o) => o.status === targetStatus);
      if (scenario.failVia === "sync") {
        await expect(
          a.ctrl.syncNativeStatus(
            id,
            {
              nativeStatus: scenario.failNative,
              payload: scenario.failPayload,
            },
            req("fail-sync"),
          ),
        ).rejects.toMatchObject({ status: 502 });
      } else {
        const before = db.readDurable(id)!;
        await expect(
          a.ctrl.completeReconciliation(
            id,
            {
              nativeStatus: scenario.failNative,
              mismatchCount: 0,
              expectedOfferEpoch: before.offerEpoch!,
              expectedUpdatedAt: before.updatedAt,
              expectedReconciliationJobId:
                before.reconciliationJob!.reconciliationJobId,
              payload: scenario.failPayload,
            },
            req("fail-recon"),
          ),
        ).rejects.toMatchObject({ status: 502 });
      }

      const cold = await db.newInstance();
      const order = (await cold.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(order).toMatchObject({
        status: "sync_failed",
        lastNativeStatus: scenario.expectedLastNative,
        lastSyncError: {
          code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          nativeStatus: scenario.failNative,
        },
      });
      expect(cold.service.hasForwardedAcceptance(driverId)).toBe(
        scenario.expectedBusy,
      );
      const taskView = (
        await cold.service.listDriverTaskViewsForRead(driverId)
      ).find((item) => item.taskId === id);
      if (scenario.failVia === "sync" && scenario.tag === "cancel3-conf4") {
        expect(taskView).toMatchObject({
          localStatus: "sync_failed",
          driverActionState: "blocked",
          nativeStatus: scenario.expectedLastNative,
        });
      } else if (taskView) {
        expect(taskView).toMatchObject({
          localStatus: "sync_failed",
          driverActionState: "blocked",
          nativeStatus: scenario.expectedLastNative,
        });
      }
      db.table.delete(id);
    }

    // 4. Lost COMMIT ACK (ownLostCommit): committed row stays committed in lastNativeStatus and retry completes cleanly
    {
      const id = await makeOrder("lost-commit-ack");
      await a.service.relayDriverAccept(id, { driverId }, req("acc1"));
      await a.ctrl.syncNativeStatus(
        id,
        { nativeStatus: "lost_race", payload: { providerSequence: 3 } },
        req("lost3"),
      );
      const origTx = a.repository.withTransaction.bind(a.repository);
      let droppedOnce = false;
      a.repository.withTransaction = async (fn) => {
        const res = await origTx(fn);
        if (!droppedOnce && res.executed && res.value) {
          const val = res.value as { draft?: ForwardedOrderRecord };
          if (val.draft?.status === "completed_synced") {
            droppedOnce = true;
            a.repository.withTransaction = origTx;
            throw new Error("SIM lost COMMIT ACK");
          }
        }
        return res;
      };
      await expect(
        a.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "completed",
            payload: {
              providerSequence: 4,
              acceptedDriverId: driver2,
              settlementReference: "SIM-only-004",
            },
          },
          req("comp4-lost-ack"),
        ),
      ).rejects.toMatchObject({ status: 502 });

      const cold = await db.newInstance();
      const mid = (await cold.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(mid).toMatchObject({
        status: "sync_failed",
        lastNativeStatus: "completed",
        acceptedDriverId: null,
        authoritativeSnapshot: {
          settlementReference: "SIM-only-004",
        },
        lastSyncError: {
          code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          nativeStatus: "completed",
        },
      });
      expect(await cold.service.listDriverTaskViewsForRead(driverId)).toEqual(
        [],
      );
      const recovered = await cold.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          expectedOfferEpoch: mid.offerEpoch!,
          expectedUpdatedAt: mid.updatedAt,
          payload: {
            providerSequence: 4,
            acceptedDriverId: driver2,
            settlementReference: "SIM-only-004",
          },
        },
        req("comp4-lost-ack-retry"),
      );
      expect(recovered.data).toMatchObject({
        status: "completed_synced",
        authoritativeSnapshot: {
          settlementReference: "SIM-only-004",
        },
      });
      expect(db.readDurable(id)).toMatchObject({
        status: "completed_synced",
        lastNativeStatus: "completed",
        acceptedDriverId: null,
        authoritativeSnapshot: {
          settlementReference: "SIM-only-004",
        },
      });
      db.table.delete(id);
    }

    // 5. Legacy poisoned sync_failed row normalization on cold read
    {
      const id = await makeOrder("legacy-poisoned");
      await a.service.relayDriverAccept(id, { driverId }, req("acc1"));
      const base = structuredClone(db.readDurable(id)!);
      db.table.set(id, {
        ...base,
        status: "sync_failed",
        lastNativeStatus: "confirmed_by_platform",
        lastSyncError: {
          code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          message: "legacy",
          retryable: true,
          failedAt: fixedNow,
          nativeStatus: null,
          payload: { recordedPlatformOutcome: "cancelled_by_platform" },
        },
      });
      const cold = await db.newInstance();
      const loaded = (await cold.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(loaded.lastNativeStatus).toBe("cancelled_by_platform");
      const task = (
        await cold.service.listDriverTaskViewsForRead(driverId)
      ).find((item) => item.taskId === id);
      expect(task).toMatchObject({
        localStatus: "sync_failed",
        driverActionState: "blocked",
        nativeStatus: "cancelled_by_platform",
      });
      // Legacy poisoned row with no recordedPlatformOutcome normalizes to null
      db.table.set(id, {
        ...base,
        status: "sync_failed",
        lastNativeStatus: "confirmed_by_platform",
        lastSyncError: {
          code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          message: "legacy-none",
          retryable: true,
          failedAt: fixedNow,
          nativeStatus: null,
          payload: {},
        },
      });
      const cold2 = await db.newInstance();
      const loaded2 = (await cold2.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(loaded2.lastNativeStatus).toBeNull();
      const task2 = (
        await cold2.service.listDriverTaskViewsForRead(driverId)
      ).find((item) => item.taskId === id);
      expect(task2).toMatchObject({
        localStatus: "sync_failed",
        driverActionState: "blocked",
        nativeStatus: null,
      });
      db.table.delete(id);
    }
  });

  it("maps completed nativeStatus and unconfirmed sync_failed consistently across driver trip-workflow and API views (Codex2 Round 12)", async () => {
    interface TripWorkflowExports {
      getTripExperienceState: (
        task: DriverTaskRecord | null,
        taskView?: UnifiedDriverTaskView | null,
      ) => string | null;
      getPrimaryTripAction: (
        task: DriverTaskRecord | null,
        experienceState?: string | null,
      ) => {
        action: string;
        label: string;
        title: string;
        helperText: string;
      } | null;
    }

    const loadTripWorkflowIfPresent =
      async (): Promise<TripWorkflowExports | null> => {
        const driverAppRoot = resolve(__dirname, "../../../apps/driver-app");
        const workflowPath = resolve(driverAppRoot, "lib/trip-workflow.ts");
        if (!existsSync(driverAppRoot)) {
          return null;
        }
        expect(existsSync(workflowPath)).toBe(true);
        return (await import(
          /* @vite-ignore */ workflowPath
        )) as TripWorkflowExports;
      };

    const mapUnifiedStatusToTaskRecordStatus = (
      localStatus: string,
    ): DriverTaskRecord["status"] => {
      switch (localStatus) {
        case "accepted":
        case "confirmed_by_platform":
        case "accept_pending":
          return "accepted";
        case "enroute_pickup":
          return "enroute_pickup";
        case "arrived_pickup":
          return "arrived_pickup";
        case "on_trip":
          return "on_trip";
        case "proof_pending":
          return "proof_pending";
        case "completed":
        case "completed_synced":
          return "completed";
        case "rejected":
          return "rejected";
        case "cancelled":
        case "cancelled_by_platform":
        case "lost_race":
          return "cancelled";
        case "broadcasted":
        case "pending_acceptance":
        default:
          return "pending_acceptance";
      }
    };

    const buildDriverTaskRecordFromView = (
      view: UnifiedDriverTaskView,
      fallbackDriverId: string | null,
    ): DriverTaskRecord =>
      ({
        taskId: view.taskId,
        orderId: view.orderId,
        dispatchJobId: view.taskId,
        assignmentId: view.taskId,
        driverId: fallbackDriverId ?? "",
        vehicleId: "",
        sourcePlatform:
          view.orderDomain === "forwarded"
            ? (view.sourcePlatform ?? "external")
            : null,
        routeProvided: false,
        waypoints: [],
        status: mapUnifiedStatusToTaskRecordStatus(view.localStatus),
        acceptedAt: null,
        departedAt: null,
        arrivedPickupAt: null,
        startedAt: null,
        completedAt: null,
        actualDistanceKm: null,
        actualDurationSec: null,
        fare: null,
        proof: null,
        updatedAt: view.updatedAt ?? new Date(0).toISOString(),
      }) as DriverTaskRecord;

    const workflow = await loadTripWorkflowIfPresent();
    const db = createTransactionalSqlDouble();
    const a = await db.newInstance();
    const driver2 = "drv-demo-004";
    let seq = 0;
    const req = (tag: string) => `r12-${tag}-${++seq}`;

    const makeOrder = async (tag: string) => {
      const created = await a.ctrl.ingestInboundOrder(
        {
          platformCode: f.inboundOrder.platformCode,
          externalOrderId: `F09-r12-${tag}`,
          payload: {
            serviceBucket: "standard_taxi",
            pickup: f.inboundOrder.payload.pickup,
            dropoff: f.inboundOrder.payload.dropoff,
          },
        },
        req("ingest"),
      );
      await a.ctrl.broadcastOrder(
        created.data.mirrorOrderId,
        { candidateDriverIds: [driverId, driver2] },
        req("bc"),
      );
      return created.data.mirrorOrderId;
    };

    const injectOneRollback = (
      inst: typeof a,
      match: (order: ForwardedOrderRecord) => boolean,
    ) => {
      const orig = inst.repository.persistChanges.bind(inst.repository);
      inst.repository.persistChanges = async (changes, tx) => {
        const res = await orig(changes, tx);
        if (
          tx &&
          changes.forwardedOrders?.[0] &&
          match(changes.forwardedOrders[0])
        ) {
          inst.repository.persistChanges = orig;
          throw new Error("SIM rollback");
        }
        return res;
      };
    };

    const readDriverView = async (
      inst: typeof a,
      targetDriverId: string,
      orderId: string,
    ) => {
      const views =
        await inst.service.listDriverTaskViewsForRead(targetDriverId);
      const view = views.find((item) => item.taskId === orderId);
      expect(view).toBeDefined();
      return view!;
    };

    const expectTripState = (
      view: UnifiedDriverTaskView,
      targetDriverId: string,
      expectedState: string,
      expectedPrimaryAction: string | null = null,
    ) => {
      if (!workflow) {
        return;
      }
      const record = buildDriverTaskRecordFromView(view, targetDriverId);
      const actualState = workflow.getTripExperienceState(record, view);
      expect(actualState).toBe(expectedState);
      expect(
        workflow.getPrimaryTripAction(record, actualState)?.action ?? null,
      ).toBe(expectedPrimaryAction);
    };

    // 1. completed_synced (#3 SIM-003) -> reportSyncFailure -> completeReconciliation (#4)
    {
      const id = await makeOrder("done-sync-fail");
      await a.service.relayDriverAccept(id, { driverId }, req("acc"));
      await a.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 3, settlementReference: "SIM-003" },
        },
        req("comp3"),
      );
      await a.ctrl.reportSyncFailure(
        id,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        req("fail"),
      );

      const cold = await db.newInstance();
      const order = (await cold.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(order).toMatchObject({
        status: "sync_failed",
        lastNativeStatus: "completed",
        authoritativeSnapshot: { settlementReference: "SIM-003" },
        reconciliationJob: { status: "queued" },
      });
      const view = await readDriverView(cold, driverId, id);
      expect(view).toMatchObject({
        nativeStatus: "completed",
        localStatus: "sync_failed",
        driverActionState: "blocked",
        allowedActions: [],
      });
      expectTripState(view, driverId, "forwarded_completed", null);
      expect(cold.service.hasForwardedAcceptance(driverId)).toBe(false);

      const issuesBefore = (
        await cold.ctrl.listReconciliationIssues()
      ).data.items.filter((item) => item.mirrorOrderId === id);
      expect(issuesBefore).toHaveLength(1);
      await cold.ctrl.completeReconciliation(
        id,
        {
          nativeStatus: "completed",
          mismatchCount: 0,
          expectedOfferEpoch: order.offerEpoch!,
          expectedUpdatedAt: order.updatedAt,
          expectedReconciliationJobId:
            order.reconciliationJob!.reconciliationJobId,
          payload: { providerSequence: 4, settlementReference: "SIM-003" },
        },
        req("recon4"),
      );
      const issuesAfter = (
        await cold.ctrl.listReconciliationIssues()
      ).data.items.filter((item) => item.mirrorOrderId === id);
      expect(issuesAfter).toHaveLength(0);
      const afterView = await readDriverView(cold, driverId, id);
      expectTripState(afterView, driverId, "forwarded_completed", null);
    }

    // 2. completed_synced (#3 SIM-003) -> rolled-back confirmed_by_platform (#4 drv-demo-004)
    {
      const id = await makeOrder("done-rb-conf4");
      await a.service.relayDriverAccept(id, { driverId }, req("acc"));
      await a.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "completed",
          payload: { providerSequence: 3, settlementReference: "SIM-003" },
        },
        req("comp3"),
      );
      injectOneRollback(a, (o) => o.status === "confirmed_by_platform");
      await expect(
        a.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "confirmed_by_platform",
            payload: { providerSequence: 4, acceptedDriverId: driver2 },
          },
          req("conf4-rb"),
        ),
      ).rejects.toMatchObject({ status: 502 });

      const cold = await db.newInstance();
      const order = (await cold.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(order).toMatchObject({
        status: "sync_failed",
        lastNativeStatus: "completed",
        authoritativeSnapshot: { settlementReference: "SIM-003" },
        lastSyncError: { nativeStatus: "confirmed_by_platform" },
      });
      const view = await readDriverView(cold, driverId, id);
      expect(view).toMatchObject({
        nativeStatus: "completed",
        localStatus: "sync_failed",
        driverActionState: "blocked",
        allowedActions: [],
      });
      expectTripState(view, driverId, "forwarded_completed", null);
    }

    // 3. Local drv-demo-001 completed (#4 SIM-004) with lost COMMIT ACK
    {
      const id = await makeOrder("done-lost-commit");
      await a.service.relayDriverAccept(id, { driverId }, req("acc"));
      const origTx = a.repository.withTransaction.bind(a.repository);
      let dropped = false;
      a.repository.withTransaction = async (fn) => {
        const res = await origTx(fn);
        if (
          !dropped &&
          res.executed &&
          (res.value as { draft?: ForwardedOrderRecord } | undefined)?.draft
            ?.status === "completed_synced"
        ) {
          dropped = true;
          a.repository.withTransaction = origTx;
          throw new Error("SIM lost COMMIT ACK");
        }
        return res;
      };
      await expect(
        a.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "completed",
            payload: {
              providerSequence: 4,
              acceptedDriverId: driverId,
              settlementReference: "SIM-004",
            },
          },
          req("comp4-lost"),
        ),
      ).rejects.toMatchObject({ status: 502 });

      const cold = await db.newInstance();
      const order = (await cold.ctrl.listForwardedOrders()).data.items.find(
        (item) => item.mirrorOrderId === id,
      )!;
      expect(order).toMatchObject({
        status: "sync_failed",
        lastNativeStatus: "completed",
        authoritativeSnapshot: { settlementReference: "SIM-004" },
      });
      const view = await readDriverView(cold, driverId, id);
      expect(view).toMatchObject({
        nativeStatus: "completed",
        localStatus: "sync_failed",
        driverActionState: "blocked",
        allowedActions: [],
      });
      expectTripState(view, driverId, "forwarded_completed", null);
    }

    // 4. accept_pending -> reportSyncFailure
    {
      const id = await makeOrder("pending-sync-fail");
      await a.service.relayDriverAccept(id, { driverId }, req("acc"));
      const beforeView = await readDriverView(a, driverId, id);
      expectTripState(beforeView, driverId, "forwarded_pending", null);

      await a.ctrl.reportSyncFailure(
        id,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        req("fail"),
      );
      const cold = await db.newInstance();
      const view = await readDriverView(cold, driverId, id);
      expect(view).toMatchObject({
        nativeStatus: null,
        localStatus: "sync_failed",
        driverActionState: "blocked",
        allowedActions: [],
      });
      expectTripState(view, driverId, "sync_failed", null);
      expect(cold.service.hasForwardedAcceptance(driverId)).toBe(true);
    }

    // 5. accept_pending -> rolled-back confirmed_by_platform (#4 drv-demo-004)
    {
      const id = await makeOrder("pending-rb-conf4");
      await a.service.relayDriverAccept(id, { driverId }, req("acc"));
      injectOneRollback(a, (o) => o.status === "confirmed_by_platform");
      await expect(
        a.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "confirmed_by_platform",
            payload: { providerSequence: 4, acceptedDriverId: driver2 },
          },
          req("conf4-rb"),
        ),
      ).rejects.toMatchObject({ status: 502 });

      const cold = await db.newInstance();
      const view = await readDriverView(cold, driverId, id);
      expect(view).toMatchObject({
        nativeStatus: null,
        localStatus: "sync_failed",
        driverActionState: "blocked",
        allowedActions: [],
      });
      expectTripState(view, driverId, "sync_failed", null);
      expect(cold.service.hasForwardedAcceptance(driverId)).toBe(true);
    }

    // 6. Control group: cancelled/lost/confirmed sync_failed, broadcasted offer, accept_pending, and direct matrix
    {
      const cancelId = await makeOrder("ctrl-cancel");
      await a.service.relayDriverAccept(cancelId, { driverId }, req("acc"));
      await a.ctrl.syncNativeStatus(
        cancelId,
        {
          nativeStatus: "cancelled_by_platform",
          payload: { providerSequence: 3 },
        },
        req("can3"),
      );
      await a.ctrl.reportSyncFailure(
        cancelId,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        req("can-fail"),
      );
      expectTripState(
        await readDriverView(a, driverId, cancelId),
        driverId,
        "forwarded_cancelled",
        null,
      );

      const lostId = await makeOrder("ctrl-lost");
      await a.service.relayDriverAccept(lostId, { driverId }, req("acc"));
      await a.ctrl.syncNativeStatus(
        lostId,
        { nativeStatus: "lost_race", payload: { providerSequence: 3 } },
        req("lost3"),
      );
      await a.ctrl.reportSyncFailure(
        lostId,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        req("lost-fail"),
      );
      expectTripState(
        await readDriverView(a, driverId, lostId),
        driverId,
        "forwarded_lost",
        null,
      );

      const confId = await makeOrder("ctrl-conf");
      await a.service.relayDriverAccept(confId, { driverId }, req("acc"));
      await a.ctrl.syncNativeStatus(
        confId,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 3 },
        },
        req("conf3"),
      );
      await a.ctrl.reportSyncFailure(
        confId,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        req("conf-fail"),
      );
      expectTripState(
        await readDriverView(a, driverId, confId),
        driverId,
        "forwarded_confirmed",
        "depart",
      );

      const offeredId = await makeOrder("ctrl-offered");
      const offeredView = await readDriverView(a, driverId, offeredId);
      expect(offeredView).toMatchObject({
        nativeStatus: null,
        localStatus: "broadcasted",
        allowedActions: ["accept", "reject"],
      });
      expectTripState(offeredView, driverId, "forwarded_offered", null);

      const pendingId = await makeOrder("ctrl-pending");
      await a.service.relayDriverAccept(pendingId, { driverId }, req("acc"));
      const pendingView = await readDriverView(a, driverId, pendingId);
      expect(pendingView).toMatchObject({
        nativeStatus: null,
        localStatus: "accept_pending",
      });
      expectTripState(pendingView, driverId, "forwarded_pending", null);

      if (workflow) {
        const baseView: UnifiedDriverTaskView = {
          taskId: "matrix-1",
          orderId: "matrix-1",
          orderDomain: "forwarded",
          sourcePlatform: "forwarder_sandbox",
          platformDisplayName: "Forwarder Sandbox",
          externalOrderId: "EXT-MATRIX-1",
          nativeStatus: null,
          localStatus: "sync_failed",
          driverActionState: "blocked",
          allowedActions: [],
          routeLocked: true,
          fareAuthority: "external_platform",
          settlementAuthority: "external_platform",
          driverPayoutAuthority: "external_platform",
          requiresManualFallback: true,
          requiresReauth: false,
          syncIssueSummary: null,
          blockingReason: null,
          pickupSummary: null,
          dropoffSummary: null,
          deadlineAt: null,
          updatedAt: "2026-12-27T12:00:00.000Z",
        };
        const matrix: Array<
          [string | null, UnifiedDriverTaskView["localStatus"], string]
        > = [
          ["completed", "sync_failed", "forwarded_completed"],
          ["completed_synced", "sync_failed", "forwarded_completed"],
          ["cancelled", "sync_failed", "forwarded_cancelled"],
          ["cancelled_by_platform", "sync_failed", "forwarded_cancelled"],
          ["lost_race", "sync_failed", "forwarded_lost"],
          ["taken", "sync_failed", "forwarded_lost"],
          ["confirmed", "sync_failed", "forwarded_confirmed"],
          ["confirmed_by_platform", "sync_failed", "forwarded_confirmed"],
          ["sync_failed", "broadcasted", "sync_failed"],
          [null, "sync_failed", "sync_failed"],
          [null, "accept_pending", "forwarded_pending"],
          [null, "lost_race", "forwarded_lost"],
          [null, "cancelled_by_platform", "forwarded_cancelled"],
          [null, "completed_synced", "forwarded_completed"],
          [null, "confirmed_by_platform", "forwarded_confirmed"],
          [null, "broadcasted", "forwarded_offered"],
        ];
        for (const [nativeStatus, localStatus, expected] of matrix) {
          const tv: UnifiedDriverTaskView = {
            ...baseView,
            nativeStatus,
            localStatus,
          };
          const rec = buildDriverTaskRecordFromView(tv, driverId);
          expect({
            nativeStatus,
            localStatus,
            actual: workflow.getTripExperienceState(rec, tv),
          }).toEqual({
            nativeStatus,
            localStatus,
            actual: expected,
          });
        }
      }
    }
  });
});

describe("unified effective forwarded occupancy (Round 10)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const driver2 = "drv-demo-004";
  const pickup = { address: "Test pickup", lat: 24.25, lng: 120.52 };
  const fixedNow = "2026-12-27T12:00:00.000Z";

  async function createOwnedAcceptanceFixture(
    options: {
      distanceKm?: number | null;
      autoAccept?: boolean;
    } = {},
  ) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(fixedNow));
    vi.stubEnv("DRTS_OWNED_AUTO_ACCEPT_ALLOWED", "true");

    const events = new EventEmitter2();
    const audit = new AuditNotificationService();
    const dispatchEvents = new OpsDispatchEventsService(events);
    const profiles = new DriverProfileService(audit);
    const registry = new RegulatoryRegistryService(
      dispatchEvents,
      audit,
      profiles,
    );
    const settings = new DriverSettingsService(audit);
    const presence = new PlatformPresenceService();
    const shifts = new ShiftAttendanceService(audit);
    const adapter = new SandboxAdapter();
    const forwarder = new ForwarderService(registry, audit, [adapter]);
    const args: ConstructorParameters<typeof OwnedMobilityService> = [
      registry,
      audit,
      new CallcenterService(audit),
      new OwnedMobilityTaskEventsService(events),
      dispatchEvents,
    ];
    args[18] = presence;
    args[24] = createInlineGeoServiceStub() as never;
    args[25] = createInlineFareRepositoryStub() as never;
    args[28] = settings;
    args[29] = shifts;
    args[30] = forwarder;
    const mobility = new OwnedMobilityService(...args);

    const distanceKm = options.distanceKm ?? 2;
    if (options.autoAccept) {
      profiles.recordDeviceBinding(driverId, {
        bindingId: "binding-r10",
        deviceId: "driver-phone-r10",
        deviceLabel: null,
        status: "active",
        issuedAt: fixedNow,
        refreshedAt: fixedNow,
        revokedAt: null,
      });
      await shifts.clockIn({ driverId, vehicleId: "veh-demo-001" });
      await registry.recordDriverLocationBatch({
        items: [
          {
            eventId: "6c21077f-b086-473d-8bce-a4fd85c18499",
            driverId,
            deviceId: "driver-phone-r10",
            vehicleId: "veh-demo-001",
            taskId: null,
            sequenceNo: 1,
            recordedAt: fixedNow,
            lat: pickup.lat,
            lng: pickup.lng,
            accuracyM: 10,
            workState: "available",
            appState: "foreground",
            transportMode: "foreground",
            networkType: "unknown",
          },
        ],
      });
      await settings.updateSettings(driverId, {
        autoAcceptByPlatform: { owned: true },
      });
    } else if (distanceKm !== null) {
      await registry.recordDriverLocation({
        driverId,
        lat: pickup.lat + (distanceKm / 6371) * (180 / Math.PI),
        lng: pickup.lng,
        accuracyM: 10,
      });
    }

    const { orderId } = await mobility.createPassengerOrder({
      pickup,
      dropoff: { address: "Test destination", lat: 24.27, lng: 120.55 },
      passenger: { name: "Probe rider", phone: "0900000000" },
    });

    const createManualPendingTask = async () => {
      const { dispatchJobId } = await mobility.dispatchOrder(orderId, {
        mode: "auto",
      });
      await settings.updateSettings(driverId, {
        maxAcceptRadius: 1,
        autoAcceptByPlatform: { owned: true },
      });
      const [pair] = await mobility.listDispatchCandidates(dispatchJobId);
      const { taskId } = await mobility.assignDispatch({
        dispatchJobId,
        driverId,
        vehicleId: pair!.vehicleId,
      });
      expect(mobility.getDriverTask(taskId).status).toBe("pending_acceptance");
      return taskId;
    };

    const createForwarded = async (
      tag: string,
      candidates = [driverId, driver2],
    ) => {
      const { mirrorOrderId } = await forwarder.ingestExternalOrder({
        ...f.inboundOrder,
        externalOrderId: `R10-${tag}-${Date.now()}`,
        payload: {
          ...f.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      });
      await forwarder.broadcastOrder(mirrorOrderId, {
        candidateDriverIds: candidates,
      });
      return mirrorOrderId;
    };

    return {
      mobility,
      forwarder,
      adapter,
      orderId,
      createManualPendingTask,
      createForwarded,
    };
  }

  function createSharedOccupancyDb() {
    const table = new Map<string, ForwardedOrderRecord>();
    const query = vi.fn(
      async (
        text: string,
        values?: readonly unknown[],
      ): Promise<{ rows: unknown[]; rowCount: number }> => {
        if (text.trimStart().startsWith("SELECT pg_advisory_xact_lock")) {
          return { rows: [], rowCount: 1 };
        }
        if (!text.includes("ops.phase1_forwarded_orders")) {
          return { rows: [], rowCount: 0 };
        }
        if (text.includes("INSERT")) {
          const [mirrorOrderId, , , , , , recordJson] = values as unknown[];
          table.set(
            String(mirrorOrderId),
            JSON.parse(String(recordJson)) as ForwardedOrderRecord,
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
          const claim = existing?.acceptRelayClaims?.[driverIdVal];
          if (
            existing &&
            existing.status === "broadcasted" &&
            claim &&
            claim.instanceId === instanceId &&
            Number(claim.offerEpoch) === Number(offerEpoch) &&
            claim.driverId === driverIdVal &&
            claim.claimId === claimId &&
            (claim.state ?? "claimed") !== "dispatched"
          ) {
            const updated = structuredClone(existing);
            updated.acceptRelayClaims = {
              ...(updated.acceptRelayClaims ?? {}),
              [driverIdVal]: { ...claim, state: "dispatched", dispatchedAt },
            };
            table.set(String(mirrorOrderId), updated);
            return {
              rows: [{ record: structuredClone(updated) }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        }
        if (text.includes("UPDATE") && text.includes("acceptRelayClaims")) {
          const [mirrorOrderId, claimJson, , driverIdVal] = values as [
            string,
            string,
            number,
            string,
          ];
          const existing = table.get(String(mirrorOrderId));
          if (existing && existing.status === "broadcasted") {
            const updated = structuredClone(existing);
            updated.acceptRelayClaims = {
              ...(updated.acceptRelayClaims ?? {}),
              [driverIdVal]: JSON.parse(String(claimJson)),
            };
            table.set(String(mirrorOrderId), updated);
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (
          text.includes("SELECT") &&
          text.includes(
            "WHERE status IN ('broadcasted','accept_pending','confirmed_by_platform','sync_failed')",
          )
        ) {
          const targetDriver = String(values?.[0] ?? "");
          const matching = [...table.values()].filter((row) => {
            if (
              ![
                "broadcasted",
                "accept_pending",
                "confirmed_by_platform",
                "sync_failed",
              ].includes(row.status)
            ) {
              return false;
            }
            const nativeState = (
              row as ForwardedOrderRecord & {
                nativeEventOrderState?: {
                  confirmedLocalDriverId?: string | null;
                } | null;
              }
            ).nativeEventOrderState;
            return (
              row.acceptedDriverId === targetDriver ||
              Boolean(
                row.acceptRelayClaims &&
                Object.prototype.hasOwnProperty.call(
                  row.acceptRelayClaims,
                  targetDriver,
                ),
              ) ||
              row.acceptRelayClaim?.driverId === targetDriver ||
              nativeState?.confirmedLocalDriverId === targetDriver
            );
          });
          return {
            rows: matching.map((record) => ({
              record: structuredClone(record),
            })),
            rowCount: matching.length,
          };
        }
        if (text.includes("SELECT") && text.includes("WHERE mirror_order_id")) {
          const found = table.get(String(values?.[0]));
          return found
            ? { rows: [{ record: structuredClone(found) }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (text.includes("SELECT") && text.includes("platform_code")) {
          const [platformCode, externalOrderId] = values as [string, string];
          const found = [...table.values()].find(
            (row) =>
              row.platformCode === platformCode &&
              row.externalOrderId === externalOrderId,
          );
          return found
            ? { rows: [{ record: structuredClone(found) }], rowCount: 1 }
            : { rows: [], rowCount: 0 };
        }
        if (text.includes("SELECT")) {
          const all = [...table.values()].map((record) => ({
            record: structuredClone(record),
          }));
          return { rows: all, rowCount: all.length };
        }
        return { rows: [], rowCount: 0 };
      },
    );
    const db = {
      isEnabled: () => true,
      query,
      withTransaction: async <T>(
        fn: (tx: Pick<DatabaseService, "query">) => Promise<T>,
      ) => fn({ query } as unknown as Pick<DatabaseService, "query">),
    } as unknown as DatabaseService;

    const newInstance = async () => {
      const repo = new ForwarderRepository(db);
      const audit = new AuditNotificationService();
      const registry = new RegulatoryRegistryService(
        new OpsDispatchEventsService(new EventEmitter() as never),
        audit,
        new DriverProfileService(audit),
      );
      const service = new ForwarderService(
        registry,
        audit,
        [new SandboxAdapter()],
        repo,
      );
      await service.onModuleInit();
      const ctrl = new ForwarderController(service, audit, registry);
      return { repo, service, ctrl };
    };

    return {
      db,
      table,
      newInstance,
      pgBusy: (driver: string) => lockAndCheckForwardedTrip(db, driver),
      readDurable: (id: string) => table.get(id) ?? null,
    };
  }

  it("allows manual and auto owned acceptance when another driver wins, while fencing explicit local winner and releasing lost_race / no-local-winner", async () => {
    // 1. only1 -> platform confirms 004 -> manual acceptDriverTask SUCCEEDS
    {
      const { mobility, forwarder, createManualPendingTask, createForwarded } =
        await createOwnedAcceptanceFixture();
      const taskId = await createManualPendingTask();
      const mirrorId = await createForwarded("only1-manual");
      await forwarder.relayDriverAccept(mirrorId, { driverId });
      expect(forwarder.hasForwardedAcceptance(driverId)).toBe(true);
      await forwarder.syncNativeStatus(mirrorId, {
        nativeStatus: "confirmed_by_platform",
        payload: { providerSequence: 1, acceptedDriverId: driver2 },
      });
      const order = forwarder.getOrder(mirrorId);
      expect(forwarder.listDriverTaskViews(driverId)).toEqual([]);
      expect(forwarder.hasForwardedAcceptance(driverId)).toBe(false);
      expect(blocksOwnedAcceptance(order, driverId)).toBe(false);
      expect(blocksOwnedAcceptance(order, driver2)).toBe(false);
      await mobility.acceptDriverTask(taskId, { acceptedAt: fixedNow });
      expect(mobility.getDriverTask(taskId).status).toBe("accepted");
      expect(
        mobility.getOrder(mobility.getDriverTask(taskId).orderId).status,
      ).toBe("driver_accepted");
    }

    // 2. only1 -> platform confirms 004 -> auto-accept SUCCEEDS
    {
      const { mobility, forwarder, orderId, createForwarded } =
        await createOwnedAcceptanceFixture({ autoAccept: true });
      const mirrorId = await createForwarded("only1-auto");
      await forwarder.relayDriverAccept(mirrorId, { driverId });
      await forwarder.syncNativeStatus(mirrorId, {
        nativeStatus: "confirmed_by_platform",
        payload: { providerSequence: 1, acceptedDriverId: driver2 },
      });
      expect(forwarder.hasForwardedAcceptance(driverId)).toBe(false);
      const offer = await mobility.executeAutoDispatch(orderId);
      expect(mobility.getDriverTask(offer.taskId!).status).toBe("accepted");
      expect(mobility.getOrder(orderId).status).toBe("driver_accepted");
    }

    // 3. Control: explicit 001 wins -> 409 DRIVER_ALREADY_ACCEPTED (including after reportSyncFailure)
    {
      const { mobility, forwarder, createManualPendingTask, createForwarded } =
        await createOwnedAcceptanceFixture();
      const taskId = await createManualPendingTask();
      const mirrorId = await createForwarded("explicit-win");
      await forwarder.relayDriverAccept(mirrorId, { driverId });
      await forwarder.syncNativeStatus(mirrorId, {
        nativeStatus: "confirmed_by_platform",
        payload: { providerSequence: 1, acceptedDriverId: driverId },
      });
      expect(forwarder.hasForwardedAcceptance(driverId)).toBe(true);
      await expect(
        mobility.acceptDriverTask(taskId, { acceptedAt: fixedNow }),
      ).rejects.toMatchObject({ status: 409, code: "DRIVER_ALREADY_ACCEPTED" });
      await forwarder.reportSyncFailure(mirrorId, {
        errorCode: "SIM",
        errorMessage: "SIM",
        retryable: true,
      });
      expect(forwarder.hasForwardedAcceptance(driverId)).toBe(true);
      await expect(
        mobility.acceptDriverTask(taskId, { acceptedAt: fixedNow }),
      ).rejects.toMatchObject({ status: 409, code: "DRIVER_ALREADY_ACCEPTED" });
    }

    // 4. Control: lost_race -> allowed (including after reportSyncFailure)
    {
      const { mobility, forwarder, createManualPendingTask, createForwarded } =
        await createOwnedAcceptanceFixture();
      const taskId = await createManualPendingTask();
      const mirrorId = await createForwarded("lost-race");
      await forwarder.relayDriverAccept(mirrorId, { driverId });
      await forwarder.syncNativeStatus(mirrorId, {
        nativeStatus: "lost_race",
        payload: { providerSequence: 1 },
      });
      await forwarder.reportSyncFailure(mirrorId, {
        errorCode: "SIM",
        errorMessage: "SIM",
        retryable: true,
      });
      expect(forwarder.hasForwardedAcceptance(driverId)).toBe(false);
      await mobility.acceptDriverTask(taskId, { acceptedAt: fixedNow });
      expect(mobility.getDriverTask(taskId).status).toBe("accepted");
    }

    // 5. Control: no local winner (confirmed without driverId after dual accept) -> allowed
    {
      const {
        mobility,
        forwarder,
        adapter,
        createManualPendingTask,
        createForwarded,
      } = await createOwnedAcceptanceFixture();
      const taskId = await createManualPendingTask();
      const mirrorId = await createForwarded("no-local-winner");
      let go!: () => void;
      let n = 0;
      const barrier = new Promise<void>((resolve) => {
        go = resolve;
      });
      const origAccept = adapter.accept.bind(adapter);
      adapter.accept = async (input) => {
        if (++n === 2) go();
        await barrier;
        return origAccept(input);
      };
      try {
        await Promise.all([
          forwarder.relayDriverAccept(mirrorId, { driverId }),
          forwarder.relayDriverAccept(mirrorId, { driverId: driver2 }),
        ]);
      } finally {
        adapter.accept = origAccept;
      }
      await forwarder.syncNativeStatus(mirrorId, {
        nativeStatus: "confirmed_by_platform",
        payload: { providerSequence: 1 },
      });
      expect(forwarder.hasForwardedAcceptance(driverId)).toBe(false);
      expect(forwarder.hasForwardedAcceptance(driver2)).toBe(false);
      await forwarder.reportSyncFailure(mirrorId, {
        errorCode: "SIM",
        errorMessage: "SIM",
        retryable: true,
      });
      expect(forwarder.hasForwardedAcceptance(driverId)).toBe(false);
      expect(forwarder.hasForwardedAcceptance(driver2)).toBe(false);
      await mobility.acceptDriverTask(taskId, { acceptedAt: fixedNow });
      expect(mobility.getDriverTask(taskId).status).toBe("accepted");
    }
  });

  it("keeps memory, PG lockAndCheckForwardedTrip, and driver task views consistent across claims, sync_failed masking, corrections, completions, replays, and new rounds", async () => {
    const db = createSharedOccupancyDb();
    const a = await db.newInstance();
    const b = await db.newInstance();
    const c = await db.newInstance();
    let reqSeq = 0;
    const req = (prefix = "occ") => `${prefix}-${++reqSeq}`;
    const expectBusy = async (expected: [boolean, boolean], label: string) => {
      const fresh = await db.newInstance();
      const mem = [
        fresh.service.hasForwardedAcceptance(driverId),
        fresh.service.hasForwardedAcceptance(driver2),
      ];
      const pg = [await db.pgBusy(driverId), await db.pgBusy(driver2)];
      expect({ label, mem, pg }).toEqual({
        label,
        mem: expected,
        pg: expected,
      });
      return fresh;
    };
    const makeOrder = async (tag: string) => {
      const id = (
        await a.ctrl.ingestInboundOrder(
          {
            ...f.inboundOrder,
            externalOrderId: `R10-OCC-${tag}-${Date.now()}-${reqSeq}`,
            payload: {
              ...f.inboundOrder.payload,
              serviceBucket: "business_dispatch",
            },
          },
          req("ing"),
        )
      ).data.mirrorOrderId;
      await a.ctrl.broadcastOrder(
        id,
        { candidateDriverIds: [driverId, driver2] },
        req("bc"),
      );
      return id;
    };
    const dualAccept = async (id: string) => {
      let go!: () => void;
      let n = 0;
      const barrier = new Promise<void>((resolve) => {
        go = resolve;
      });
      await Promise.all(
        [a, b].map(async (inst, j) => {
          const ad = (
            inst.service as unknown as {
              findAdapter: (p: string) => {
                accept: (q: unknown) => Promise<unknown>;
              };
            }
          ).findAdapter(f.inboundOrder.platformCode);
          const orig = ad.accept.bind(ad);
          ad.accept = async (q: unknown) => {
            if (++n === 2) go();
            await barrier;
            return orig(q);
          };
          try {
            await inst.service.relayDriverAccept(
              id,
              { driverId: j === 0 ? driverId : driver2 },
              req("take"),
            );
          } finally {
            ad.accept = orig;
          }
        }),
      );
    };

    // 1. Provisional claimed claim does NOT occupy; dispatched claim DOES occupy
    {
      const id = await makeOrder("claims");
      const base = structuredClone(db.readDurable(id)!);
      db.table.set(id, {
        ...base,
        acceptRelayClaims: {
          [driverId]: {
            offerEpoch: 1,
            driverId,
            requestId: "r-claimed",
            instanceId: "i1",
            claimId: "c-claimed",
            state: "claimed",
            claimedAt: fixedNow,
            dispatchedAt: null,
          },
        },
      });
      await expectBusy([false, false], "provisional claimed");

      db.table.set(id, {
        ...base,
        acceptRelayClaims: {
          [driverId]: {
            offerEpoch: 1,
            driverId,
            requestId: "r-dispatched",
            instanceId: "i1",
            claimId: "c-dispatched",
            state: "dispatched",
            claimedAt: fixedNow,
            dispatchedAt: fixedNow,
          },
        },
      });
      await expectBusy([true, false], "in-flight dispatched");
      db.table.delete(id);
    }

    // 2. Dual accept -> undecided -> confirm 004 -> reportSyncFailure -> newer correction 001 (sync & recon) -> completed -> reportSyncFailure -> replay rejected
    {
      const id = await makeOrder("dual-lifecycle");
      await dualAccept(id);
      await expectBusy([true, true], "dual accept undecided");

      await a.ctrl.reportSyncFailure(
        id,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        req("pre-fail"),
      );
      await expectBusy([true, true], "pre-outcome sync_failed still fences");

      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1, acceptedDriverId: driver2 },
        },
        req("c1-004"),
      );
      const afterConfirm = await expectBusy([false, true], "confirmed 004");
      expect(
        await afterConfirm.service.listDriverTaskViewsForRead(driverId),
      ).toEqual([]);
      expect(
        (await afterConfirm.service.listDriverTaskViewsForRead(driver2)).map(
          (v) => v.localStatus,
        ),
      ).toEqual(["confirmed_by_platform"]);

      await a.ctrl.reportSyncFailure(
        id,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        req("masked-004"),
      );
      await expectBusy([false, true], "confirmed 004 masked by sync_failed");

      // Legal newer correction via completeReconciliation switches winner to 001
      await b.ctrl.completeReconciliation(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          mismatchCount: 0,
          payload: { providerSequence: 2, acceptedDriverId: driverId },
        },
        req("recon-001"),
      );
      await expectBusy([true, false], "newer recon confirmed 001");

      // Stale replay of #1 for 004 must fail 409 and NOT change occupancy
      await expect(
        c.ctrl.syncNativeStatus(
          id,
          {
            nativeStatus: "confirmed_by_platform",
            payload: { providerSequence: 1, acceptedDriverId: driver2 },
          },
          req("stale-004"),
        ),
      ).rejects.toMatchObject({ code: "FORWARDED_ORDER_ALREADY_RESOLVED" });
      await expectBusy([true, false], "after stale #1 rejected");

      // Completed #3 releases, stays released after reportSyncFailure
      await c.ctrl.syncNativeStatus(
        id,
        { nativeStatus: "completed", payload: { providerSequence: 3 } },
        req("done-3"),
      );
      await expectBusy([false, false], "completed");
      await a.ctrl.reportSyncFailure(
        id,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        req("done-fail"),
      );
      await expectBusy([false, false], "completed masked by sync_failed");

      // Re-broadcast starts round 2 cleanly with no epoch 1 occupancy leak
      await a.ctrl.broadcastOrder(
        id,
        { candidateDriverIds: [driverId, driver2] },
        req("bc-r2"),
      );
      await expectBusy([false, false], "round 2 broadcasted");
      await a.service.relayDriverAccept(id, { driverId }, req("r2-take"));
      await expectBusy([true, false], "round 2 accepted 001");
      db.table.delete(id);
    }

    // 3. Cancelled after confirmed 001 + reportSyncFailure stays released
    {
      const id = await makeOrder("cancel-after-confirm");
      await a.service.relayDriverAccept(id, { driverId }, req("cac-take"));
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { providerSequence: 1, acceptedDriverId: driverId },
        },
        req("cac-conf"),
      );
      await expectBusy([true, false], "cac confirmed 001");
      await c.ctrl.syncNativeStatus(
        id,
        {
          nativeStatus: "cancelled_by_platform",
          payload: { providerSequence: 2 },
        },
        req("cac-cancel"),
      );
      await expectBusy([false, false], "cac cancelled");
      await a.ctrl.reportSyncFailure(
        id,
        { errorCode: "SIM", errorMessage: "SIM", retryable: true },
        req("cac-fail"),
      );
      await expectBusy([false, false], "cac cancelled masked by sync_failed");
      db.table.delete(id);
    }

    // 4. Legacy sync_failed row (no nativeEventOrderState) with recordedPlatformOutcome confirmed + null acceptedDriverId
    {
      const id = await makeOrder("legacy-masked-nonlocal");
      const base = structuredClone(db.readDurable(id)!);
      db.table.set(id, {
        ...base,
        status: "sync_failed",
        acceptedDriverId: null,
        acceptRelayClaims: {
          [driverId]: {
            offerEpoch: 1,
            driverId,
            requestId: "r-legacy",
            instanceId: "i1",
            claimId: "c-legacy",
            state: "dispatched",
            claimedAt: fixedNow,
            dispatchedAt: fixedNow,
          },
        },
        lastSyncError: {
          code: "SIM",
          message: "SIM",
          retryable: true,
          failedAt: fixedNow,
          nativeStatus: "confirmed_by_platform",
          payload: { recordedPlatformOutcome: "confirmed_by_platform" },
        },
      });
      await expectBusy([false, false], "legacy masked non-local confirmation");
      db.table.delete(id);
    }

    // 5. SQL pre-filter matches nativeEventOrderState.confirmedLocalDriverId directly
    {
      const id = await makeOrder("prefilter-confirmed-local");
      const base = structuredClone(db.readDurable(id)!);
      const record = {
        ...base,
        status: "sync_failed" as const,
        acceptedDriverId: null,
        acceptRelayClaim: null,
        acceptRelayClaims: null,
        nativeEventOrderState: {
          offerEpoch: 1,
          outcome: "confirmed_by_platform" as const,
          maxSequence: 1,
          maxOccurredAtKey: null,
          latestEventRef: null,
          seenEventRefs: [],
          confirmationDecision: "local" as const,
          confirmedLocalDriverId: driver2,
        },
      };
      db.table.set(id, record as ForwardedOrderRecord);
      await expectBusy([false, true], "prefilter confirmedLocalDriverId");
      db.table.delete(id);
    }
  });
});
