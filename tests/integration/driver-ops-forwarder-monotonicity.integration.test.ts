import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ForwardedOrderDriverActionAuditBinding,
  ForwardedOrderRecord,
} from "@drts/contracts";

import type { BootstrapRequestIdentity } from "../../apps/api/src/common/auth";
import { DatabaseService } from "../../apps/api/src/common/db";
import { OpsDispatchEventsService } from "../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverLeaveRepository } from "../../apps/api/src/modules/driver-leave/driver-leave.repository";
import { DriverLeaveService } from "../../apps/api/src/modules/driver-leave/driver-leave.service";
import { DriverProfileService } from "../../apps/api/src/modules/driver-profile/driver-profile.service";
import { ForwarderController } from "../../apps/api/src/modules/forwarder/forwarder.controller";
import { ForwarderRepository } from "../../apps/api/src/modules/forwarder/forwarder.repository";
import { ForwarderService } from "../../apps/api/src/modules/forwarder/forwarder.service";
import { SandboxAdapter } from "../../apps/api/src/modules/forwarder/sandbox.adapter";
import { FORWARDER_SANDBOX_FIXTURES } from "../../apps/api/src/modules/forwarder/sandbox.fixtures";
import { PlatformPresenceController } from "../../apps/api/src/modules/platform-presence/platform-presence.controller";
import { PlatformPresenceRepository } from "../../apps/api/src/modules/platform-presence/platform-presence.repository";
import { PlatformPresenceService } from "../../apps/api/src/modules/platform-presence/platform-presence.service";
import { RegulatoryRegistryRepository } from "../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";

function driverIdentity(driverId: string): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: "driver_user",
    actorId: driverId,
    realm: "driver",
    tenantId: null,
    roleFamilies: ["driver"],
    roles: ["driver"],
    scopes: ["dispatch:read", "driver:read", "driver:write"],
    requestId: null,
  };
}

function buildOrderFixture(
  overrides: Partial<ForwardedOrderRecord> & {
    mirrorOrderId: string;
    externalOrderId: string;
    updatedAt: string;
  },
): ForwardedOrderRecord {
  const { mirrorOrderId, externalOrderId, updatedAt, ...rest } = overrides;
  return {
    mirrorOrderId,
    platformCode: "forwarder_sandbox",
    externalOrderId,
    orderDomain: "forwarded",
    dispatchSemantics: "forwarder_broadcast",
    status: "broadcasted",
    candidateDriverIds: ["drv-demo-001", "drv-demo-004"],
    acceptedDriverId: null,
    lastNativeStatus: null,
    payload: {
      serviceBucket: "business_dispatch",
      pickupAddress: "Taichung Station",
    },
    authoritativeSnapshot: {
      serviceBucket: "business_dispatch",
    },
    financeContext: {
      fareAuthority: "external_platform",
      settlementAuthority: "external_platform",
      driverPayoutAuthority: "external_platform",
      localLedgerMode: "shadow_only",
    },
    lastSyncError: null,
    manualFallback: {
      required: false,
      reason: null,
      requestedAt: null,
      requestedBy: null,
      notes: null,
    },
    reconciliationJob: null,
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt,
    ...rest,
  };
}

function buildAuditBinding(
  overrides: Partial<ForwardedOrderDriverActionAuditBinding> = {},
): ForwardedOrderDriverActionAuditBinding {
  return {
    auditId: `aud-${randomUUID()}`,
    requestId: "same-request",
    actionName: "relay_driver_accept",
    driverId: "drv-demo-001",
    offerEpoch: 1,
    action: "accept",
    actorType: "ops_user",
    tenantId: null,
    createdAt: "2026-12-14T00:01:00.000Z",
    ...overrides,
  };
}

// R11-C real-PG dual-connection verification against migrated
// ops.phase1_forwarded_orders (V0012). Executed in hosted CI `ci-integ`
// where DATABASE_URL is migrated; skipped locally when DATABASE_URL is unset
// per AGENTS.md VM restriction.
describe.skipIf(!process.env.DATABASE_URL)(
  "ForwarderRepository SQL monotonicity & dual-instance R11-C against real PostgreSQL",
  () => {
    const databases: DatabaseService[] = [];
    const createdMirrorOrderIds: string[] = [];

    function createDualConnections() {
      const dbA = new DatabaseService();
      const dbB = new DatabaseService();
      databases.push(dbA, dbB);
      return {
        dbA,
        dbB,
        repoA: new ForwarderRepository(dbA),
        repoB: new ForwarderRepository(dbB),
      };
    }

    function trackOrderId(prefix: string) {
      const id = `${prefix}-${randomUUID()}`;
      createdMirrorOrderIds.push(id);
      return id;
    }

    async function nextTimestampAfter(
      repo: ForwarderRepository,
      mirrorOrderId: string,
      offsetMs = 5_000,
    ): Promise<string> {
      const current = await repo.findOrderByMirrorId(mirrorOrderId);
      const currentMs =
        current && typeof current.updatedAt === "string"
          ? Date.parse(current.updatedAt)
          : Number.NaN;
      const baseMs = Number.isFinite(currentMs)
        ? Math.max(Date.now(), currentMs)
        : Date.now();
      return new Date(baseMs + offsetMs).toISOString();
    }

    afterEach(async () => {
      const db = databases[0];
      try {
        if (db && createdMirrorOrderIds.length > 0) {
          await db.query(
            "DELETE FROM ops.phase1_forwarded_orders WHERE mirror_order_id = ANY($1::text[])",
            [createdMirrorOrderIds],
          );
        }
      } finally {
        createdMirrorOrderIds.length = 0;
        await Promise.all(
          databases.splice(0).map((database) => database.onModuleDestroy()),
        );
      }
    });

    it("enforces timestamp, effective offerEpoch, and driverActionAudits monotonicity across two independent PG connections", async () => {
      const { repoA, repoB } = createDualConnections();
      const mirrorOrderId = trackOrderId("FWD-pg-r11c-sql");
      const externalOrderId = `ext-${mirrorOrderId}`;
      const audit1 = buildAuditBinding({
        auditId: "aud-pg-r1",
        requestId: "req-pg-1",
        driverId: "drv-demo-001",
        offerEpoch: 1,
        action: "accept",
      });
      const audit2 = buildAuditBinding({
        auditId: "aud-pg-r2",
        requestId: "req-pg-2",
        driverId: "drv-demo-004",
        offerEpoch: 2,
        action: "reject",
        actionName: "reject_forwarded_order",
      });

      // 1) Legacy records without offerEpoch or driverActionAudits can be inserted & updated across connections
      const legacyOrderId = trackOrderId("FWD-pg-r11c-legacy");
      await repoA.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId: legacyOrderId,
            externalOrderId: `ext-${legacyOrderId}`,
            status: "received",
            updatedAt: "2026-12-14T00:00:01.000Z",
          }),
        ],
      });
      await repoB.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId: legacyOrderId,
            externalOrderId: `ext-${legacyOrderId}`,
            status: "broadcasted",
            updatedAt: "2026-12-14T00:00:02.000Z",
          }),
        ],
      });
      const legacyLoaded = await repoA.findOrderByIdentity(
        "forwarder_sandbox",
        `ext-${legacyOrderId}`,
      );
      expect(legacyLoaded?.status).toBe("broadcasted");

      // 2) Establish epoch-2 row with [audit1, audit2] via repoA
      await repoA.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId,
            externalOrderId,
            status: "accept_pending",
            acceptedDriverId: "drv-demo-001",
            offerEpoch: 2,
            driverActionAudits: [audit1, audit2],
            updatedAt: "2026-12-14T00:02:00.000Z",
          }),
        ],
      });

      // 3) Same-round idempotent write succeeds via repoB
      await repoB.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId,
            externalOrderId,
            status: "confirmed_by_platform",
            acceptedDriverId: "drv-demo-001",
            offerEpoch: 2,
            driverActionAudits: [audit1, audit2],
            updatedAt: "2026-12-14T00:02:01.000Z",
          }),
        ],
      });

      // 4) Timestamp regression is rejected even with valid epoch/audits
      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            buildOrderFixture({
              mirrorOrderId,
              externalOrderId,
              status: "broadcasted",
              offerEpoch: 2,
              driverActionAudits: [audit1, audit2],
              updatedAt: "2026-12-14T00:01:59.000Z",
            }),
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      // 5) offerEpoch regression (2 -> 1 and 2 -> omitted) is rejected EVEN WITH strictly newer updatedAt
      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            buildOrderFixture({
              mirrorOrderId,
              externalOrderId,
              status: "lost_race",
              offerEpoch: 1,
              driverActionAudits: [audit1, audit2],
              updatedAt: "2026-12-14T00:02:10.000Z",
            }),
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            buildOrderFixture({
              mirrorOrderId,
              externalOrderId,
              status: "lost_race",
              driverActionAudits: [audit1],
              updatedAt: "2026-12-14T00:02:11.000Z",
            }),
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      // 6) Dropping any established driverActionAudits binding is rejected EVEN WITH higher offerEpoch & newer updatedAt
      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            buildOrderFixture({
              mirrorOrderId,
              externalOrderId,
              status: "broadcasted",
              offerEpoch: 3,
              driverActionAudits: [audit1],
              updatedAt: "2026-12-14T00:02:12.000Z",
            }),
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            buildOrderFixture({
              mirrorOrderId,
              externalOrderId,
              status: "broadcasted",
              offerEpoch: 3,
              driverActionAudits: [],
              updatedAt: "2026-12-14T00:02:13.000Z",
            }),
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      // 7) Conflicting overwrite of auditId/requestId/actionName (or duplicate conflicting entry) is rejected
      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            buildOrderFixture({
              mirrorOrderId,
              externalOrderId,
              status: "confirmed_by_platform",
              offerEpoch: 2,
              driverActionAudits: [
                audit1,
                { ...audit2, auditId: "aud-pg-hijack" },
              ],
              updatedAt: "2026-12-14T00:02:14.000Z",
            }),
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            buildOrderFixture({
              mirrorOrderId,
              externalOrderId,
              status: "confirmed_by_platform",
              offerEpoch: 2,
              driverActionAudits: [
                audit1,
                audit2,
                { ...audit2, requestId: "req-pg-conflict" },
              ],
              updatedAt: "2026-12-14T00:02:15.000Z",
            }),
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      // 8) Valid addition of a new epoch-3 audit succeeds
      const audit3 = buildAuditBinding({
        auditId: "aud-pg-r3",
        requestId: "same-request",
        driverId: "drv-demo-001",
        offerEpoch: 3,
        action: "accept",
      });
      await repoB.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId,
            externalOrderId,
            status: "accept_pending",
            acceptedDriverId: "drv-demo-001",
            offerEpoch: 3,
            driverActionAudits: [audit1, audit2, audit3],
            updatedAt: "2026-12-14T00:03:00.000Z",
          }),
        ],
      });

      const persistedFinal = await repoA.findOrderByIdentity(
        "forwarder_sandbox",
        externalOrderId,
      );
      expect(persistedFinal?.offerEpoch).toBe(3);
      expect(persistedFinal?.driverActionAudits?.map((a) => a.auditId)).toEqual(
        ["aud-pg-r1", "aud-pg-r2", "aud-pg-r3"],
      );

      // 9) Implicit offerEpoch stored ONLY inside driverActionAudits (top-level offerEpoch omitted)
      //    still blocks an incoming lower explicit offerEpoch=1 with newer updatedAt
      const implicitEpochOrderId = trackOrderId("FWD-pg-r11c-implicit");
      await repoA.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId: implicitEpochOrderId,
            externalOrderId: `ext-${implicitEpochOrderId}`,
            status: "accept_pending",
            driverActionAudits: [
              buildAuditBinding({
                auditId: "aud-implicit-2",
                offerEpoch: 2,
              }),
            ],
            updatedAt: "2026-12-14T00:04:00.000Z",
          }),
        ],
      });
      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            buildOrderFixture({
              mirrorOrderId: implicitEpochOrderId,
              externalOrderId: `ext-${implicitEpochOrderId}`,
              status: "broadcasted",
              offerEpoch: 1,
              driverActionAudits: [
                buildAuditBinding({
                  auditId: "aud-implicit-2",
                  offerEpoch: 2,
                }),
              ],
              updatedAt: "2026-12-14T00:04:10.000Z",
            }),
          ],
        }),
      ).rejects.toThrow(/did not apply/);
    });

    it("prevents stale-instance lost_race sync and direct concurrent epoch-1 write from regressing epoch 2->1->2 or colliding same-request audits on real PG", async () => {
      const { repoA, repoB } = createDualConnections();
      const sharedAuditService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        new OpsDispatchEventsService(new EventEmitter() as never),
        sharedAuditService,
        new DriverProfileService(sharedAuditService),
      );
      const createInstance = async (
        repo: ForwarderRepository,
        auditService: AuditNotificationService = sharedAuditService,
      ) => {
        const sandboxAdapter = new SandboxAdapter();
        const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
        const forwarderService = new ForwarderService(
          regulatoryRegistryService,
          auditService,
          [sandboxAdapter],
          repo,
        );
        await forwarderService.onModuleInit();
        const controller = new ForwarderController(
          forwarderService,
          auditService,
          regulatoryRegistryService,
        );
        return { forwarderService, controller, acceptSpy };
      };

      const driverA = "drv-demo-001";
      const driverB = "drv-demo-004";
      const extOrderId = `r11c-real-pg-${randomUUID()}`;

      // Round 1 on inst1 (conn A)
      const inst1 = await createInstance(repoA);
      const ingested = await inst1.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: extOrderId,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r11c-pg-ing",
      );
      createdMirrorOrderIds.push(ingested.mirrorOrderId);

      await inst1.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r11c-pg-bcast-1",
      );
      const round1Accept = await inst1.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "same-request",
      );
      const round1AuditId = round1Accept.data.actionReceipt!.auditId;

      // Both inst2 (conn A) and stale instEmptyAudit (conn B) load Round 1 state
      const inst2 = await createInstance(repoA, sharedAuditService);
      const instEmptyAudit = await createInstance(
        repoB,
        new AuditNotificationService(),
      );

      // inst2 advances to Round 2 and driverA accepts with colliding "same-request"
      await inst2.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        "req-r11c-pg-lost-r2",
      );
      await inst2.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r11c-pg-bcast-2",
      );
      const round2Accept = await inst2.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "same-request",
      );
      const round2AuditId = round2Accept.data.actionReceipt!.auditId;
      expect(round2AuditId).not.toBe(round1AuditId);

      // Stale instEmptyAudit calls syncNativeStatus(lost_race) on conn B
      await instEmptyAudit.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        "req-r11c-pg-stale-sync",
      );

      const durableAfterStaleSync = await repoB.findOrderByIdentity(
        "forwarder_sandbox",
        extOrderId,
      );
      expect(durableAfterStaleSync?.offerEpoch).toBe(2);
      expect(
        durableAfterStaleSync?.driverActionAudits?.some(
          (entry) => entry.auditId === round2AuditId && entry.offerEpoch === 2,
        ),
      ).toBe(true);

      // Even if a concurrent writer on conn B bypasses readback with a stale epoch-1 draft
      // carrying a strictly newer updatedAt, real PG SQL WHERE rejects it with rowCount=0 -> throw.
      const filteredAudits = durableAfterStaleSync!.driverActionAudits?.filter(
        (entry) => entry.offerEpoch === 1,
      );
      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            {
              ...durableAfterStaleSync!,
              status: "lost_race",
              offerEpoch: 1,
              ...(filteredAudits ? { driverActionAudits: filteredAudits } : {}),
              updatedAt: "2099-01-01T00:00:00.000Z",
            },
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      // Fresh inst3 reloads on conn B and reads Round 2 receipt, then broadcasts Round 3 -> epoch 3
      const inst3 = await createInstance(repoB, new AuditNotificationService());
      const retryOnInst3 = await inst3.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "retry-r11c-pg-inst3",
      );
      expect(retryOnInst3.data.outcome).toBe("lost_race");
      expect(retryOnInst3.data.actionReceipt?.auditId).toBe(round2AuditId);

      await inst3.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r11c-pg-bcast-3",
      );
      const durableAfterBcast3 = await repoA.findOrderByIdentity(
        "forwarder_sandbox",
        extOrderId,
      );
      expect(durableAfterBcast3?.offerEpoch).toBe(3);

      const round3Accept = await inst3.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "same-request",
      );
      const round3AuditId = round3Accept.data.actionReceipt!.auditId;
      expect(round3AuditId).not.toBe(round1AuditId);
      expect(round3AuditId).not.toBe(round2AuditId);
      expect(inst3.acceptSpy).toHaveBeenCalledTimes(1);

      // Verify rejectForwardedOrder audit persistence and same-round coalescing on real PG
      const extOrderIdCoalesce = `r11c-real-pg-coal-${randomUUID()}`;
      const inst4 = await createInstance(repoA);
      const coalOrder = await inst4.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: extOrderIdCoalesce,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r11c-pg-coal-ing",
      );
      createdMirrorOrderIds.push(coalOrder.mirrorOrderId);
      await inst4.forwarderService.broadcastOrder(
        coalOrder.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r11c-pg-coal-bcast",
      );
      const rejectRes = await inst4.controller.rejectForwardedOrder(
        coalOrder.mirrorOrderId,
        driverIdentity(driverA),
        { reason: "unavailable" },
        "req-r11c-pg-coal-rej",
      );
      expect(rejectRes.data.outcome).toBe("rejected");
      expect(rejectRes.data.actionReceipt?.auditId).toBeDefined();

      let releaseCoal!: () => void;
      const coalGate = new Promise<void>((resolve) => {
        releaseCoal = resolve;
      });
      let enteredCoal!: () => void;
      const enteredCoalPromise = new Promise<void>((resolve) => {
        enteredCoal = resolve;
      });
      const inst5 = await createInstance(repoB, new AuditNotificationService());
      inst5.acceptSpy.mockImplementationOnce(async () => {
        enteredCoal();
        await coalGate;
        return {
          acknowledged: true,
          platformCode: "forwarder_sandbox",
          externalOrderId: extOrderIdCoalesce,
          detail: "ok",
        };
      });
      const coalP1 = inst5.controller.acceptForwardedOrder(
        coalOrder.mirrorOrderId,
        driverIdentity(driverB),
        {},
        "req-r11c-pg-coal-1",
      );
      await enteredCoalPromise;
      const coalP2 = inst5.controller.acceptForwardedOrder(
        coalOrder.mirrorOrderId,
        driverIdentity(driverB),
        {},
        "req-r11c-pg-coal-2",
      );
      releaseCoal();
      const [coalR1, coalR2] = await Promise.all([coalP1, coalP2]);
      expect(inst5.acceptSpy).toHaveBeenCalledTimes(1);
      expect(coalR1.data.outcome).toBe("accept_pending");
      expect(coalR2.data.outcome).toBe("accept_pending");
      expect(coalR1.data.actionReceipt?.auditId).toBeTruthy();
      expect(coalR1.data.actionReceipt?.requestId).toBe("req-r11c-pg-coal-1");
      expect(coalR2.data.actionReceipt?.auditId).toBe(
        coalR1.data.actionReceipt?.auditId,
      );
      expect(coalR2.data.actionReceipt?.requestId).toBe("req-r11c-pg-coal-1");
      const persistedCoal = await repoA.findOrderByIdentity(
        "forwarder_sandbox",
        extOrderIdCoalesce,
      );
      expect(persistedCoal?.acceptedDriverId).toBe(driverB);
      expect(
        persistedCoal?.driverActionAudits?.filter(
          (entry) => entry.action === "accept",
        ),
      ).toEqual([
        expect.objectContaining({
          driverId: driverB,
          offerEpoch: persistedCoal?.offerEpoch,
          actionName: "relay_driver_accept",
          requestId: "req-r11c-pg-coal-1",
          auditId: coalR1.data.actionReceipt?.auditId,
        }),
      ]);
      expect(
        persistedCoal?.driverActionAudits?.some(
          (entry) =>
            entry.driverId === driverA &&
            entry.action === "reject" &&
            entry.auditId === rejectRes.data.actionReceipt?.auditId,
        ),
      ).toBe(true);
      expect(
        persistedCoal?.driverActionAudits?.some(
          (entry) =>
            entry.driverId === driverB &&
            entry.action === "accept" &&
            entry.auditId === coalR1.data.actionReceipt?.auditId,
        ),
      ).toBe(true);
    });

    it("enforces exclusive R12-E accept-relay claim ownership, unique claimId release, and no same-instance re-entry across two independent PG connections", async () => {
      const { dbA, repoA, repoB } = createDualConnections();
      const sharedAuditService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        new OpsDispatchEventsService(new EventEmitter() as never),
        sharedAuditService,
        new DriverProfileService(sharedAuditService),
      );
      const createInstance = async (repo: ForwarderRepository) => {
        const sandboxAdapter = new SandboxAdapter();
        const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
        const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
        const forwarderService = new ForwarderService(
          regulatoryRegistryService,
          sharedAuditService,
          [sandboxAdapter],
          repo,
        );
        await forwarderService.onModuleInit();
        const controller = new ForwarderController(
          forwarderService,
          sharedAuditService,
          regulatoryRegistryService,
        );
        return { forwarderService, controller, acceptSpy, origAccept };
      };

      const driverA = "drv-demo-001";
      const extOrderId = `r12e-real-pg-race-${randomUUID()}`;
      const instA = await createInstance(repoA);
      const ingested = await instA.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: extOrderId,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r12e-pg-ing",
      );
      createdMirrorOrderIds.push(ingested.mirrorOrderId);
      await instA.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r12e-pg-bcast",
      );

      const instB = await createInstance(repoB);
      let releaseAcceptGate!: () => void;
      const acceptGate = new Promise<void>((resolve) => {
        releaseAcceptGate = resolve;
      });
      let acceptEntered!: () => void;
      const acceptEnteredPromise = new Promise<void>((resolve) => {
        acceptEntered = resolve;
      });
      instA.acceptSpy.mockImplementationOnce(async (input) => {
        acceptEntered();
        await acceptGate;
        return instA.origAccept(input);
      });

      const pA = instA.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "same-request",
      );
      await acceptEnteredPromise;
      const pB = instB.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "same-request",
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseAcceptGate();

      const [resA, resB] = await Promise.all([pA, pB]);
      expect(instA.acceptSpy).toHaveBeenCalledTimes(1);
      expect(instB.acceptSpy).toHaveBeenCalledTimes(0);
      expect(resA.data.outcome).toBe("accept_pending");
      expect(resB.data.outcome).toBe("accept_pending");
      expect(resA.data.actionReceipt?.auditId).toBeTruthy();
      expect(resB.data.actionReceipt?.auditId).toBe(
        resA.data.actionReceipt?.auditId,
      );

      // Direct real-PG SQL checks for claimId uniqueness & no instanceId re-entry
      const directOrderId = trackOrderId("FWD-pg-r12e-claim");
      await repoA.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId: directOrderId,
            externalOrderId: `ext-${directOrderId}`,
            status: "broadcasted",
            offerEpoch: 1,
            candidateDriverIds: [driverA],
            updatedAt: new Date(Date.now() - 60_000).toISOString(),
          }),
        ],
      });

      expect(
        await repoA.claimAcceptRelay({
          mirrorOrderId: directOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-claim-1",
          instanceId: "inst-same",
          claimId: "claim-1",
        }),
      ).toBe("acquired");

      expect(
        await repoB.claimAcceptRelay({
          mirrorOrderId: directOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-claim-2",
          instanceId: "inst-same",
          claimId: "claim-2",
        }),
      ).toBe("held_by_other");

      // Backdate Claim #1 so Claim #2 can legitimately reclaim on stale expiry
      await dbA.query(
        `
          UPDATE ops.phase1_forwarded_orders
          SET record = jsonb_set(
            record,
            ARRAY['acceptRelayClaims', $3::text, 'claimedAt'],
            to_jsonb($2::text),
            true
          )
          WHERE mirror_order_id = $1
        `,
        [directOrderId, new Date(Date.now() - 60_000).toISOString(), driverA],
      );

      expect(
        await repoB.claimAcceptRelay({
          mirrorOrderId: directOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-claim-2",
          instanceId: "inst-same",
          claimId: "claim-2",
        }),
      ).toBe("acquired");

      // Delayed release of Claim #1 (same instanceId, offerEpoch, driverId) must NOT clear Claim #2
      await repoA.releaseAcceptRelayClaim({
        mirrorOrderId: directOrderId,
        offerEpoch: 1,
        driverId: driverA,
        instanceId: "inst-same",
        claimId: "claim-1",
      });

      expect(
        await repoA.claimAcceptRelay({
          mirrorOrderId: directOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-claim-3",
          instanceId: "inst-other",
          claimId: "claim-3",
        }),
      ).toBe("held_by_other");

      // Valid release of Claim #2 sets 'null'::jsonb; fresh Claim #3 succeeds cleanly
      await repoB.releaseAcceptRelayClaim({
        mirrorOrderId: directOrderId,
        offerEpoch: 1,
        driverId: driverA,
        instanceId: "inst-same",
        claimId: "claim-2",
      });

      expect(
        await repoA.claimAcceptRelay({
          mirrorOrderId: directOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-claim-3",
          instanceId: "inst-other",
          claimId: "claim-3",
        }),
      ).toBe("acquired");

      // Advance offerEpoch to 2; stale offerEpoch 1 claim must return not_acquired
      await repoB.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId: directOrderId,
            externalOrderId: `ext-${directOrderId}`,
            status: "broadcasted",
            offerEpoch: 2,
            candidateDriverIds: [driverA],
            acceptRelayClaims: null,
            updatedAt: await nextTimestampAfter(repoB, directOrderId),
          }),
        ],
      });

      expect(
        await repoA.claimAcceptRelay({
          mirrorOrderId: directOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-stale-round",
          instanceId: "inst-other",
          claimId: "claim-4",
        }),
      ).toBe("not_acquired");
    });

    it("supports legacy broadcasted rows without offerEpoch/audits/claims and isolates per-driver claims across concurrent same-round persistChanges on real PostgreSQL (R14-L & R14-E)", async () => {
      const { repoA, repoB } = createDualConnections();
      const driverA = "drv-demo-001";
      const driverB = "drv-demo-004";

      // 1) R14-L: legacy broadcasted row (no offerEpoch, no driverActionAudits, no acceptRelayClaim(s))
      const legacyOrderId = trackOrderId("FWD-pg-r14l-legacy");
      await repoA.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId: legacyOrderId,
            externalOrderId: `ext-${legacyOrderId}`,
            status: "broadcasted",
            candidateDriverIds: [driverA],
            updatedAt: new Date(Date.now() - 60_000).toISOString(),
          }),
        ],
      });

      // Wrong epoch is still rejected (0-row CAS -> not_acquired)
      expect(
        await repoB.claimAcceptRelay({
          mirrorOrderId: legacyOrderId,
          offerEpoch: 2,
          driverId: driverA,
          requestId: "req-pg-r14l-wrong-epoch",
          instanceId: "inst-b",
          claimId: "claim-r14l-wrong",
        }),
      ).toBe("not_acquired");

      // Effective epoch 1 acquires cleanly
      expect(
        await repoA.claimAcceptRelay({
          mirrorOrderId: legacyOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-r14l-1",
          instanceId: "inst-a",
          claimId: "claim-r14l-1",
        }),
      ).toBe("acquired");

      const legacyAudit1 = buildAuditBinding({
        auditId: "aud-pg-r14l-1",
        requestId: "req-pg-r14l-1",
        driverId: driverA,
        offerEpoch: 1,
        action: "accept",
      });
      await repoA.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId: legacyOrderId,
            externalOrderId: `ext-${legacyOrderId}`,
            status: "accept_pending",
            acceptedDriverId: driverA,
            offerEpoch: 1,
            candidateDriverIds: [driverA],
            driverActionAudits: [legacyAudit1],
            acceptRelayClaims: null,
            updatedAt: await nextTimestampAfter(repoA, legacyOrderId),
          }),
        ],
      });

      expect(
        await repoB.claimAcceptRelay({
          mirrorOrderId: legacyOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-r14l-1",
          instanceId: "inst-b",
          claimId: "claim-r14l-retry",
        }),
      ).toBe("already_completed");

      // Audit monotonicity remains enforced on the migrated legacy row
      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            buildOrderFixture({
              mirrorOrderId: legacyOrderId,
              externalOrderId: `ext-${legacyOrderId}`,
              status: "accept_pending",
              acceptedDriverId: driverA,
              offerEpoch: 1,
              candidateDriverIds: [driverA],
              driverActionAudits: [],
              updatedAt: await nextTimestampAfter(repoB, legacyOrderId),
            }),
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      // 2) R14-E-① & R14-E-②: multi-driver claim isolation + preservation across same-round persistChanges
      const raceOrderId = trackOrderId("FWD-pg-r14e-claims");
      await repoA.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId: raceOrderId,
            externalOrderId: `ext-${raceOrderId}`,
            status: "broadcasted",
            offerEpoch: 1,
            candidateDriverIds: [driverA, driverB],
            updatedAt: new Date(Date.now() - 60_000).toISOString(),
          }),
        ],
      });

      // Driver A and Driver B acquire claims concurrently via separate DB connections without overwriting each other
      expect(
        await repoA.claimAcceptRelay({
          mirrorOrderId: raceOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-r14e-A",
          instanceId: "inst-1",
          claimId: "claim-r14e-A-1",
        }),
      ).toBe("acquired");
      expect(
        await repoB.claimAcceptRelay({
          mirrorOrderId: raceOrderId,
          offerEpoch: 1,
          driverId: driverB,
          requestId: "req-pg-r14e-B",
          instanceId: "inst-2",
          claimId: "claim-r14e-B-1",
        }),
      ).toBe("acquired");

      // Retrying Driver A via connection B still sees A's claim intact (held_by_other)
      expect(
        await repoB.claimAcceptRelay({
          mirrorOrderId: raceOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-r14e-A",
          instanceId: "inst-3",
          claimId: "claim-r14e-A-3",
        }),
      ).toBe("held_by_other");

      // Releasing Driver B's claim leaves Driver A's claim intact
      await repoB.releaseAcceptRelayClaim({
        mirrorOrderId: raceOrderId,
        offerEpoch: 1,
        driverId: driverB,
        instanceId: "inst-2",
        claimId: "claim-r14e-B-1",
      });

      // Same-round broadcasted persistChanges (simulating Driver B reject) must preserve Driver A's in-flight claim
      const rejectAuditB = buildAuditBinding({
        auditId: "aud-pg-r14e-B-rej",
        requestId: "req-pg-r14e-B-rej",
        driverId: driverB,
        offerEpoch: 1,
        action: "reject",
        actionName: "reject_forwarded_order",
      });
      await repoB.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId: raceOrderId,
            externalOrderId: `ext-${raceOrderId}`,
            status: "broadcasted",
            offerEpoch: 1,
            candidateDriverIds: [driverA],
            driverActionAudits: [rejectAuditB],
            acceptRelayClaims: null,
            updatedAt: await nextTimestampAfter(repoB, raceOrderId),
          }),
        ],
      });

      expect(
        await repoB.claimAcceptRelay({
          mirrorOrderId: raceOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-r14e-A",
          instanceId: "inst-3",
          claimId: "claim-r14e-A-retry",
        }),
      ).toBe("held_by_other");

      const persistedRow = await repoA.findOrderByMirrorId(raceOrderId);
      expect(persistedRow?.acceptRelayClaims?.[driverA]?.claimId).toBe(
        "claim-r14e-A-1",
      );
      expect(persistedRow?.acceptRelayClaims?.[driverB]).toBeUndefined();
      expect(persistedRow?.driverActionAudits).toEqual([rejectAuditB]);

      // 3) R15-A/B/C: atomic dispatched-state protection & transaction coordination on real PG
      const dispatchedOrderId = trackOrderId("FWD-pg-r15c-dispatched");
      await repoA.persistChanges({
        forwardedOrders: [
          buildOrderFixture({
            mirrorOrderId: dispatchedOrderId,
            externalOrderId: `ext-${dispatchedOrderId}`,
            status: "broadcasted",
            offerEpoch: 1,
            candidateDriverIds: [driverA],
            updatedAt: new Date(Date.now() - 60_000).toISOString(),
          }),
        ],
      });
      expect(
        await repoA.claimAcceptRelay({
          mirrorOrderId: dispatchedOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-pg-r15c-1",
          instanceId: "inst-pg-1",
          claimId: "claim-r15c-1",
        }),
      ).toBe("acquired");

      const txResult = await repoA.withTransaction(async (executor) => {
        const locked = await repoA.findOrderByMirrorId(
          dispatchedOrderId,
          executor,
          true,
        );
        expect(locked?.mirrorOrderId).toBe(dispatchedOrderId);
        const lockedMs =
          locked && typeof locked.updatedAt === "string"
            ? Date.parse(locked.updatedAt)
            : Number.NaN;
        const dispatchedAt = new Date(
          (Number.isFinite(lockedMs)
            ? Math.max(Date.now(), lockedMs)
            : Date.now()) + 1_000,
        ).toISOString();
        return repoA.markAcceptRelayDispatched(
          {
            mirrorOrderId: dispatchedOrderId,
            offerEpoch: 1,
            driverId: driverA,
            instanceId: "inst-pg-1",
            claimId: "claim-r15c-1",
            dispatchedAt,
          },
          executor,
        );
      });
      expect(txResult.executed).toBe(true);
      if (txResult.executed) {
        expect(txResult.value?.acceptRelayClaims?.[driverA]?.state).toBe(
          "dispatched",
        );
      }

      // Same-epoch broadcasted write dropping dispatched driver or adding their reject audit must fail (R16-B)
      await expect(
        repoB.persistChanges({
          forwardedOrders: [
            buildOrderFixture({
              mirrorOrderId: dispatchedOrderId,
              externalOrderId: `ext-${dispatchedOrderId}`,
              status: "broadcasted",
              offerEpoch: 1,
              candidateDriverIds: [],
              driverActionAudits: [
                buildAuditBinding({
                  auditId: "aud-pg-r16b-rej",
                  requestId: "req-pg-r16b-rej",
                  driverId: driverA,
                  offerEpoch: 1,
                  action: "reject",
                  actionName: "reject_forwarded_order",
                }),
              ],
              updatedAt: await nextTimestampAfter(repoB, dispatchedOrderId),
            }),
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      // Release must NOT remove an already-dispatched claim
      await repoA.releaseAcceptRelayClaim({
        mirrorOrderId: dispatchedOrderId,
        offerEpoch: 1,
        driverId: driverA,
        instanceId: "inst-pg-1",
        claimId: "claim-r15c-1",
      });

      // Even after +20001ms, a dispatched claim blocks same-round reclaim (held_by_other)
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 20_001);
      try {
        expect(
          await repoB.claimAcceptRelay({
            mirrorOrderId: dispatchedOrderId,
            offerEpoch: 1,
            driverId: driverA,
            requestId: "req-pg-r15c-1",
            instanceId: "inst-pg-2",
            claimId: "claim-r15c-2",
          }),
        ).toBe("held_by_other");
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("completes broadcastOrder and acceptForwardedOrder under max=1 pg Pool without exhausting ambient TX client and serializes concurrent accept/broadcast vs setOffline on real PG (R16-A / R16-D / R17-P)", async () => {
      const connectionString = process.env.DATABASE_URL!;
      const apiRequire = createRequire(
        new URL("../../apps/api/package.json", import.meta.url),
      );
      const { Pool } = apiRequire("pg") as {
        Pool: new (options: {
          connectionString: string;
          max: number;
          connectionTimeoutMillis: number;
        }) => NonNullable<ConstructorParameters<typeof DatabaseService>[0]>;
      };
      const poolMax1 = new Pool({
        connectionString,
        max: 1,
        connectionTimeoutMillis: 2000,
      });
      const dbMax1 = new DatabaseService(poolMax1);
      const dbPeer = new DatabaseService();
      databases.push(dbMax1, dbPeer);

      const suffix = randomUUID();
      const testDriverId = `drv-pg-r16a-${suffix}`;
      const testVehicleId = `veh-pg-r16a-${suffix}`;
      const testPlateNo = `PG-${suffix.slice(0, 8).toUpperCase()}`;
      const testContractId = `ctr-pg-r16a-${suffix}`;
      const testPolicyId = `pol-pg-r16a-${suffix}`;
      const testDriverIdObj: BootstrapRequestIdentity = {
        ...driverIdentity(testDriverId),
      };
      const validExpiry = new Date(
        Date.now() + 96 * 60 * 60 * 1000,
      ).toISOString();
      const futureIso = new Date(
        Date.now() + 365 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const nowIso = new Date().toISOString();
      const registries: RegulatoryRegistryService[] = [];

      await new RegulatoryRegistryRepository(dbPeer).persistChanges({
        drivers: [
          {
            driverId: testDriverId,
            name: "PG R16A Driver",
            supportedServiceBuckets: ["standard_taxi", "business_dispatch"],
            workState: "available",
            licensesValid: true,
            licenseExpiry: futureIso,
            professionalDriverLicenseExpiry: futureIso,
            taxiDriverRegistrationExpiry: futureIso,
            lifecycleStatus: "active",
            eligibilityBlockedReasons: [],
            dispatchEligible: true,
            createdAt: nowIso,
            updatedAt: nowIso,
            activatedAt: nowIso,
            suspendedAt: null,
            retiredAt: null,
            profileUpdatedAt: null,
            deviceBindings: [],
          },
        ],
        vehicles: [
          {
            vehicleId: testVehicleId,
            plateNo: testPlateNo,
            licenseType: "multi_purpose_taxi",
            operatingArea: "taichung-port",
            supportedServiceBuckets: ["standard_taxi", "business_dispatch"],
            dispatchableFlag: true,
            exclusivityApproved: true,
            insuranceStatus: "valid",
            createdAt: nowIso,
            updatedAt: nowIso,
            supplyLifecycle: {
              contract: {
                contractId: testContractId,
                lifecycleStatus: "active",
                startAt: "2026-01-01T00:00:00.000Z",
                endAt: futureIso,
                updatedAt: nowIso,
              },
              insurance: {
                policyId: testPolicyId,
                lifecycleStatus: "active",
                startAt: "2026-01-01T00:00:00.000Z",
                endAt: futureIso,
                updatedAt: nowIso,
              },
              exclusivity: {
                lifecycleStatus: "active",
                declarationStatus: "submitted",
                declarationFileId: `file-pg-${suffix.slice(0, 8)}`,
                reviewStatus: "approved",
                operatorId: "partner-pg-r16a",
                providerName: "Acme Dispatch",
                effectiveStart: "2026-01-01T00:00:00.000Z",
                effectiveEnd: futureIso,
                reviewedAt: "2026-01-01T00:00:00.000Z",
                updatedAt: nowIso,
              },
              dispatch: {
                eligible: true,
                blockedReasons: [],
                evaluatedAt: nowIso,
              },
              offboarding: {
                status: "none",
                reason: null,
                requestedAt: null,
                effectiveAt: null,
                completedAt: null,
                requestedBy: null,
                debrandingRequired: false,
                debrandingStatus: "not_required",
                debrandingDueAt: null,
                debrandingCompletedAt: null,
                debrandingTicketId: null,
                notes: null,
              },
              lastTrace: null,
            },
          },
        ],
        contracts: [
          {
            contractId: testContractId,
            vehicleId: testVehicleId,
            partnerId: "partner-pg-r16a",
            partnerType: "enterprise_partner",
            contractType: "service_fleet_contract",
            operatingAreaId: "taichung-port",
            serviceScope: "standard_taxi",
            startAt: "2026-01-01T00:00:00.000Z",
            endAt: futureIso,
            status: "active",
            lifecycleStatus: "active",
            approvedBy: "platform-admin-demo-001",
            approvedAt: "2026-01-01T00:00:00.000Z",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        policies: [
          {
            policyId: testPolicyId,
            vehicleId: testVehicleId,
            policyNo: `POL-PG-${suffix.slice(0, 8).toUpperCase()}`,
            insuranceType: "passenger_liability",
            insurerName: "Demo Insurance",
            coverageAmount: 3000000,
            startAt: "2026-01-01T00:00:00.000Z",
            endAt: futureIso,
            status: "active",
            lifecycleStatus: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        exclusivities: [
          {
            vehicleId: testVehicleId,
            declarationStatus: "submitted",
            declarationFileId: `file-pg-${suffix.slice(0, 8)}`,
            reviewStatus: "approved",
            lifecycleStatus: "active",
            reviewerId: "platform-admin-demo-001",
            reviewedAt: "2026-01-01T00:00:00.000Z",
            exclusiveOperatorId: "partner-pg-r16a",
            exclusiveProviderName: "Acme Dispatch",
            effectiveStart: "2026-01-01T00:00:00.000Z",
            effectiveEnd: futureIso,
            terminationReason: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        supplyPairs: [
          {
            vehicleId: testVehicleId,
            driverId: testDriverId,
            etaMinutes: 8,
          },
        ],
      });

      try {
        const buildPgRuntime = async (db: DatabaseService) => {
          const auditNotificationService = new AuditNotificationService();
          const registryRepo = new RegulatoryRegistryRepository(db);
          const regulatoryRegistryService = new RegulatoryRegistryService(
            new OpsDispatchEventsService(new EventEmitter() as never),
            auditNotificationService,
            new DriverProfileService(auditNotificationService),
            registryRepo,
          );
          registries.push(regulatoryRegistryService);
          await regulatoryRegistryService.onModuleInit();
          await regulatoryRegistryService.prepareDispatchSupply(
            "standard_taxi",
          );
          const forwarderRepository = new ForwarderRepository(db);
          const presenceRepository = new PlatformPresenceRepository(db);
          const driverLeaveRepository = new DriverLeaveRepository(db);
          const driverLeaveService = new DriverLeaveService(
            driverLeaveRepository,
          );
          const sandboxAdapter = new SandboxAdapter();
          const forwarderService = new ForwarderService(
            regulatoryRegistryService,
            auditNotificationService,
            [sandboxAdapter],
            forwarderRepository,
          );
          await forwarderService.onModuleInit();
          const presenceService = new PlatformPresenceService(
            presenceRepository,
            forwarderService,
            driverLeaveService,
            sandboxAdapter,
          );
          const presenceController = new PlatformPresenceController(
            presenceService,
            auditNotificationService,
          );
          const controller = new ForwarderController(
            forwarderService,
            auditNotificationService,
            regulatoryRegistryService,
            presenceService,
          );
          return {
            regulatoryRegistryService,
            forwarderService,
            presenceController,
            controller,
            sandboxAdapter,
          };
        };

        const writer = await buildPgRuntime(dbMax1);
        const peer = await buildPgRuntime(dbPeer);
        expect(
          writer.regulatoryRegistryService
            .getEligibleCandidates("standard_taxi")
            .some((c) => c.driverId === testDriverId),
        ).toBe(true);

        const bound = await writer.presenceController.bindAccount(
          testDriverIdObj,
          { platformCode: "forwarder_sandbox" },
          undefined,
          `req-pg-r16a-bind-${testDriverId}`,
        );
        await writer.presenceController.setOnline(
          testDriverIdObj,
          {
            platformCode: "forwarder_sandbox",
            tokenExpiresAt: validExpiry,
            expectedAccountId: bound.data.accountId,
            expectedBindingEpoch: bound.data.bindingEpoch ?? null,
          },
          undefined,
          `req-pg-r16a-on-${testDriverId}`,
        );

        const order1 = await writer.forwarderService.ingestExternalOrder(
          {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
            externalOrderId: `ext-pg-r16a-1-${randomUUID()}`,
            payload: {
              ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
              serviceBucket: "standard_taxi",
            },
          },
          `req-pg-r16a-ing-1`,
        );
        createdMirrorOrderIds.push(order1.mirrorOrderId);

        const bcast1 = await writer.forwarderService.broadcastOrder(
          order1.mirrorOrderId,
          { candidateDriverIds: [testDriverId] },
          "req-pg-r16a-bcast-1",
        );
        expect(bcast1.candidateDriverIds).toEqual([testDriverId]);

        const accept1 = await writer.controller.acceptForwardedOrder(
          order1.mirrorOrderId,
          testDriverIdObj,
          { expectedOfferEpoch: 1 } as never,
          "req-pg-r16a-acc-1",
        );
        expect(accept1.data.outcome).toBe("accept_pending");

        // Concurrent accept vs setOffline across max=1 writer and peer pool
        const order2 = await writer.forwarderService.ingestExternalOrder(
          {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
            externalOrderId: `ext-pg-r16a-2-${randomUUID()}`,
            payload: {
              ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
              serviceBucket: "standard_taxi",
            },
          },
          "req-pg-r16a-ing-2",
        );
        createdMirrorOrderIds.push(order2.mirrorOrderId);
        await writer.forwarderService.broadcastOrder(
          order2.mirrorOrderId,
          { candidateDriverIds: [testDriverId] },
          "req-pg-r16a-bcast-2",
        );

        const [acceptOutcome, offlineOutcome] = await Promise.allSettled([
          writer.controller.acceptForwardedOrder(
            order2.mirrorOrderId,
            testDriverIdObj,
            { expectedOfferEpoch: 1 } as never,
            "req-pg-r16a-race-acc",
          ),
          peer.presenceController.setOffline(
            testDriverIdObj,
            {
              platformCode: "forwarder_sandbox",
              expectedAccountId: bound.data.accountId,
              expectedBindingEpoch: bound.data.bindingEpoch ?? null,
            },
            undefined,
            "req-pg-r16a-race-off",
          ),
        ]);
        expect(offlineOutcome.status).toBe("fulfilled");
        if (acceptOutcome.status === "fulfilled") {
          expect(acceptOutcome.value.data.outcome).toBe("accept_pending");
        } else {
          expect(acceptOutcome.reason).toMatchObject({
            status: 403,
            code: "ACTION_NOT_AUTHORIZED",
          });
        }

        // Re-online and test concurrent broadcastOrder vs setOffline across max=1 writer and peer pool
        const reOnline = await writer.presenceController.setOnline(
          testDriverIdObj,
          {
            platformCode: "forwarder_sandbox",
            tokenExpiresAt: validExpiry,
            expectedAccountId: bound.data.accountId,
            expectedBindingEpoch: bound.data.bindingEpoch ?? null,
          },
          undefined,
          `req-pg-r16a-re-on-${testDriverId}`,
        );
        const order3 = await writer.forwarderService.ingestExternalOrder(
          {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
            externalOrderId: `ext-pg-r16a-3-${randomUUID()}`,
            payload: {
              ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
              serviceBucket: "standard_taxi",
            },
          },
          "req-pg-r16a-ing-3",
        );
        createdMirrorOrderIds.push(order3.mirrorOrderId);

        const [bcastOutcome, bcastOfflineOutcome] = await Promise.allSettled([
          writer.forwarderService.broadcastOrder(
            order3.mirrorOrderId,
            { candidateDriverIds: [testDriverId] },
            "req-pg-r16a-race-bcast",
          ),
          peer.presenceController.setOffline(
            testDriverIdObj,
            {
              platformCode: "forwarder_sandbox",
              expectedAccountId: reOnline.data.accountId,
              expectedBindingEpoch: reOnline.data.bindingEpoch ?? null,
            },
            undefined,
            "req-pg-r16a-race-bcast-off",
          ),
        ]);
        expect(bcastOfflineOutcome.status).toBe("fulfilled");
        const order3Row = await new ForwarderRepository(
          dbPeer,
        ).findOrderByMirrorId(order3.mirrorOrderId);
        if (bcastOutcome.status === "fulfilled") {
          expect(bcastOutcome.value.candidateDriverIds).toEqual([testDriverId]);
          expect(order3Row?.status).toBe("broadcasted");
          await expect(
            writer.controller.acceptForwardedOrder(
              order3.mirrorOrderId,
              testDriverIdObj,
              { expectedOfferEpoch: 1 } as never,
              "req-pg-r16a-race-bcast-acc",
            ),
          ).rejects.toMatchObject({
            status: 403,
            code: "ACTION_NOT_AUTHORIZED",
          });
        } else {
          expect(bcastOutcome.reason).toMatchObject({
            status: 400,
            code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
          });
          expect(order3Row?.status).toBe("received");
          expect(order3Row?.candidateDriverIds).toEqual([]);
        }
      } finally {
        for (const registry of registries) {
          await registry.onModuleDestroy();
        }
        await dbPeer.query(
          "DELETE FROM ops.phase1_platform_presence WHERE driver_id = $1",
          [testDriverId],
        );
        await dbPeer.query(
          "DELETE FROM ops.phase1_driver_leave_requests WHERE driver_id = $1",
          [testDriverId],
        );
        await dbPeer.query(
          "DELETE FROM ops.phase1_driver_matching_suppressions WHERE driver_id = $1",
          [testDriverId],
        );
        await dbPeer.query(
          "DELETE FROM reg.phase1_registry_supply_pairs WHERE driver_id = $1 OR vehicle_id = $2",
          [testDriverId, testVehicleId],
        );
        await dbPeer.query(
          "DELETE FROM reg.phase1_registry_exclusivities WHERE vehicle_id = $1",
          [testVehicleId],
        );
        await dbPeer.query(
          "DELETE FROM reg.phase1_registry_policies WHERE vehicle_id = $1",
          [testVehicleId],
        );
        await dbPeer.query(
          "DELETE FROM reg.phase1_registry_contracts WHERE vehicle_id = $1",
          [testVehicleId],
        );
        await dbPeer.query(
          "DELETE FROM reg.phase1_registry_vehicles WHERE vehicle_id = $1",
          [testVehicleId],
        );
        await dbPeer.query(
          "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = $1",
          [testDriverId],
        );
      }
    });
  },
);
