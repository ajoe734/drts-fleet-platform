import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../../src/app.module";

import type {
  DriverTaskRecord,
  PlatformPresenceRecord,
  UnifiedDriverTaskView,
} from "@drts/contracts";

import { ApiRequestError } from "../../src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverLeaveRepository } from "../../src/modules/driver-leave/driver-leave.repository";
import { DriverProfileController } from "../../src/modules/driver-profile/driver-profile.controller";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { DriverSosController } from "../../src/modules/driver-sos/driver-sos.controller";
import { DriverSosRepository } from "../../src/modules/driver-sos/driver-sos.repository";
import { DriverSosService } from "../../src/modules/driver-sos/driver-sos.service";
import { ForwarderController } from "../../src/modules/forwarder/forwarder.controller";
import { ForwarderService } from "../../src/modules/forwarder/forwarder.service";
import {
  buildOwnedTaskRecordAvailableActions,
  buildTaskAvailableActions,
  deriveDriverOpsInstructions,
  mapPersistedSuppressionToPublic,
  parsePersistedSuppressionRow,
} from "../../src/modules/incident/driver-ops-instruction";
import { IncidentService } from "../../src/modules/incident/incident.service";
import { OwnedMobilityController } from "../../src/modules/owned-mobility/owned-mobility.controller";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { PlatformEarningsController } from "../../src/modules/platform-earnings/platform-earnings.controller";
import { PlatformEarningsService } from "../../src/modules/platform-earnings/platform-earnings.service";
import { PlatformPresenceController } from "../../src/modules/platform-presence/platform-presence.controller";
import { PlatformPresenceService } from "../../src/modules/platform-presence/platform-presence.service";
import { RegulatoryRegistryController } from "../../src/modules/regulatory-registry/regulatory-registry.controller";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";

function makeDriverIdentity(driverId: string): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: "driver_user",
    actorId: driverId,
    realm: "driver",
    tenantId: null,
    roleFamilies: ["driver"],
    roles: ["driver"],
    scopes: ["driver:read", "driver:write", "dispatch:read", "incident:write"],
    requestId: `req-${driverId}`,
  };
}

function makeOpsManagerIdentity(): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: "ops_user",
    actorId: "ops-mgr-001",
    realm: "ops",
    tenantId: null,
    roleFamilies: ["ops"],
    roles: ["ops_manager"],
    scopes: ["incident:read", "incident:write", "driver:read"],
    requestId: "req-ops-mgr",
  };
}

describe("DRIVER-OPS-INSTRUCTION-AND-ACTION-RECEIPTS-20261209", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  describe("D1: Storage separation & unique public DriverMatchingSuppression mapping", () => {
    it("maps PG incident rows and DRIVER_ON_LEAVE rows without inventing incidents or leaking legacy fields", () => {
      const now = Date.parse("2026-12-14T02:00:00.000Z");
      const future = "2026-12-15T02:00:00.000Z";
      const incidentRow = parsePersistedSuppressionRow({
        source_incident_id: "INC-000042",
        driver_id: "drv-01",
        active: true,
        reason_code: "incident",
        expires_at: future,
        lifted_at: null,
        updated_at: "2026-12-14T01:00:00.000Z",
        record: {
          createdByActorId: "ops-user-01",
          auditId: "audit-inc-042",
        },
      });
      expect(incidentRow).not.toBeNull();

      const driverView = mapPersistedSuppressionToPublic(incidentRow!, {
        nowMs: now,
        audience: "driver",
      });
      expect(driverView).toEqual({
        suppressionId: "incident:INC-000042",
        driverId: "drv-01",
        platformCode: null,
        serviceBucket: null,
        reason: "incident_hold",
        reasonMessage: expect.any(String),
        status: "active",
        createdAt: "2026-12-14T01:00:00.000Z",
        releasedAt: null,
        createdByActorId: "ops-user-01",
        expiresAt: future,
        releaseAction: null,
        auditId: "audit-inc-042",
      });
      expect("active" in driverView).toBe(false);
      expect("reasonCode" in driverView).toBe(false);

      const leaveRow = parsePersistedSuppressionRow({
        source_incident_id: "leave-20261214-01",
        driver_id: "drv-01",
        active: true,
        reason_code: "DRIVER_ON_LEAVE",
        expires_at: future,
        lifted_at: null,
        updated_at: "2026-12-14T01:00:00.000Z",
        record: {
          driverId: "drv-01",
          reason: "DRIVER_ON_LEAVE",
          leaveId: "leave-20261214-01",
          effectiveStart: "2026-12-14T00:00:00.000Z",
          effectiveEnd: future,
        },
      });
      expect(leaveRow).not.toBeNull();
      const leavePublic = mapPersistedSuppressionToPublic(leaveRow!, {
        nowMs: now,
        audience: "driver",
      });
      expect(leavePublic.suppressionId).toBe("leave:leave-20261214-01");
      expect(leavePublic.reason).toBe("shift_offline");
      expect(leavePublic.status).toBe("active");
      expect(leavePublic.releaseAction).toBeNull();
    });

    it("activates, extends with real ActionReceipt, and lifts suppression through IncidentService", () => {
      const auditService = new AuditNotificationService();
      const incidentService = new IncidentService(auditService);
      const opsMgr = makeOpsManagerIdentity();

      const created = incidentService.createIncident(
        {
          title: "Driver safety hold",
          description: "Inspect reported incident.",
          category: "safety",
          severity: "high",
          reportedBy: "ops-mgr-001",
          relatedDriverId: "drv-inc-01",
        },
        "req-create-inc-1",
        opsMgr,
      );

      expect(created.matchingSuppression).toMatchObject({
        suppressionId: `incident:${created.incidentId}`,
        driverId: "drv-inc-01",
        reason: "incident_hold",
        status: "active",
        releasedAt: null,
      });
      expect(created.matchingSuppression?.auditId).toBeTruthy();
      expect(created.opsInstructions?.[0]).toMatchObject({
        instructionId: `inst:suppression:incident:${created.incidentId}`,
        kind: "incident_hold",
        driverId: "drv-inc-01",
      });
      expect(created.actionReceipt).toMatchObject({
        actionId: "req-create-inc-1",
        status: "completed",
        resourceType: "incident",
        resourceId: created.incidentId,
      });

      const extended = incidentService.extendMatchingSuppression(
        created.incidentId,
        { extendByHours: 6, reason: "Review pending" },
        opsMgr,
        "req-ext-inc-1",
      );
      expect(extended.matchingSuppression?.status).toBe("active");
      expect(extended.matchingSuppression?.expiresAt).not.toBe(
        created.matchingSuppression?.expiresAt,
      );
      expect(extended.actionReceipt).toMatchObject({
        actionId: "req-ext-inc-1",
        actionName: "extend_matching_suppression",
        status: "completed",
      });
      expect(extended.actionReceipt?.auditId).toBeTruthy();

      const resolved = incidentService.updateIncident(
        created.incidentId,
        { status: "resolved", resolutionNote: "Cleared" },
        "req-res-inc-1",
        opsMgr,
      );
      expect(resolved.matchingSuppression?.status).toBe("released");
      expect(resolved.matchingSuppression?.releasedAt).toBeTruthy();
      expect(resolved.opsInstructions ?? []).toEqual([]);
    });

    it("gates dispatch eligibility on persisted active suppressions including DRIVER_ON_LEAVE and clears on expiry/lift", async () => {
      const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const past = new Date(Date.now() - 60 * 1000).toISOString();
      let currentRows = [
        {
          source_incident_id: "leave-drv-1",
          driver_id: "drv-elig-1",
          active: true,
          reason_code: "DRIVER_ON_LEAVE",
          expires_at: future,
          lifted_at: null,
          updated_at: new Date().toISOString(),
          record: {
            driverId: "drv-elig-1",
            reason: "DRIVER_ON_LEAVE",
            leaveId: "leave-drv-1",
          },
        },
        {
          source_incident_id: "INC-expired",
          driver_id: "drv-elig-2",
          active: true,
          reason_code: "incident",
          expires_at: past,
          lifted_at: null,
          updated_at: past,
          record: {},
        },
      ];
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async (driverId?: string) =>
          driverId
            ? currentRows.filter((row) => row.driver_id === driverId)
            : currentRows,
      };
      const registry = new RegulatoryRegistryService(
        undefined,
        undefined,
        undefined,
        repoStub as never,
      );

      await registry.prepareMatchingSuppressions();
      expect(registry.hasActiveMatchingSuppression("drv-elig-1")).toBe(true);
      expect(registry.hasActiveMatchingSuppression("drv-elig-2")).toBe(false);
      expect(
        registry.getPublicMatchingSuppressions("drv-elig-1", "driver")[0],
      ).toMatchObject({
        suppressionId: "leave:leave-drv-1",
        reason: "shift_offline",
        status: "active",
        releaseAction: null,
      });

      await expect(
        registry.assertCurrentMatchingSuppressionClear("drv-elig-1"),
      ).rejects.toThrowError(ApiRequestError);

      // Lifted -> clears eligibility
      currentRows = [
        {
          ...currentRows[0]!,
          active: false,
          lifted_at: new Date().toISOString(),
        },
      ];
      await registry.prepareMatchingSuppressions("drv-elig-1");
      expect(registry.hasActiveMatchingSuppression("drv-elig-1")).toBe(false);
    });
  });

  describe("D3: Deterministic instruction derivation, cross-driver isolation, and mixed task authority", () => {
    it("derives stable traceable instructions and enforces strict driver isolation and no driver-side lift", () => {
      const presences: PlatformPresenceRecord[] = [
        {
          driverId: "drv-a",
          platformCode: "uber",
          accountId: "uber-a",
          status: "online",
          eligibility: "eligible",
          tokenExpiresAt: null,
          reauthRequired: true,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-14T01:00:00.000Z",
          bindingState: "reauth_required",
          availableActions: [
            { action: "reauth", enabled: true, riskLevel: "medium" },
          ],
        },
        {
          driverId: "drv-b",
          platformCode: "grab",
          accountId: "grab-b",
          status: "online",
          eligibility: "eligible",
          tokenExpiresAt: null,
          reauthRequired: true,
          lastOnlineAt: null,
          lastOfflineAt: null,
          lastHeartbeatAt: null,
          updatedAt: "2026-12-14T01:00:00.000Z",
          bindingState: "reauth_required",
        },
      ];
      const tasks: UnifiedDriverTaskView[] = [
        {
          taskId: "fwd-001",
          orderId: "ord-fwd-001",
          orderDomain: "forwarded",
          sourcePlatform: "grab_taiwan",
          platformDisplayName: "Grab Taiwan",
          externalOrderId: "ext-1",
          nativeStatus: "manual_fallback",
          localStatus: "sync_failed",
          driverActionState: "blocked",
          allowedActions: [],
          routeLocked: true,
          fareAuthority: "external_platform",
          settlementAuthority: "external_platform",
          driverPayoutAuthority: "external_platform",
          requiresManualFallback: true,
          requiresReauth: false,
          syncIssueSummary: "Manual fallback required",
          blockingReason: null,
          pickupSummary: "A",
          dropoffSummary: "B",
          deadlineAt: null,
          updatedAt: "2026-12-14T01:05:00.000Z",
        },
      ];

      const first = deriveDriverOpsInstructions({
        driverId: "drv-a",
        presences,
        tasks,
        audience: "driver",
      });
      const second = deriveDriverOpsInstructions({
        driverId: "drv-a",
        presences,
        tasks,
        audience: "driver",
      });
      expect(first).toEqual(second);
      expect(first.every((item) => item.driverId === "drv-a")).toBe(true);
      expect(first.map((item) => item.kind)).toEqual(
        expect.arrayContaining([
          "reauth_required",
          "manual_fallback_pending",
          "sync_failed",
        ]),
      );
      expect(first.some((item) => item.platformCode === "grab")).toBe(false);
    });

    it("never grants owned lifecycle actions on forwarded tasks and blocks suppressed accepts", () => {
      const forwardedActions = buildTaskAvailableActions(
        {
          orderDomain: "forwarded",
          localStatus: "broadcasted",
          allowedActions: ["accept", "reject", "start", "complete"],
          requiresManualFallback: false,
          requiresReauth: false,
          blockingReason: null,
        },
        { isSuppressed: true, isDriverWriter: true },
      );

      expect(forwardedActions).toEqual([
        {
          action: "accept",
          enabled: false,
          riskLevel: "low",
          disabledReasonCode: "MATCHING_SUPPRESSED",
        },
        {
          action: "reject",
          enabled: true,
          riskLevel: "medium",
          requiresReason: false,
        },
      ]);

      const ownedMirrorRecordActions = buildOwnedTaskRecordAvailableActions({
        status: "accepted",
        sourcePlatform: "uber",
      });
      expect(ownedMirrorRecordActions).toEqual([]);
    });
  });

  describe("D2: ActionReceipt & UiRefreshMetadata across driver controllers", () => {
    it("surfaces real ActionReceipt and UiRefreshMetadata on OwnedMobilityController & ForwarderController without faking success", async () => {
      const auditService = new AuditNotificationService();
      const driverA = makeDriverIdentity("drv-ctrl-a");
      const ownedTask: DriverTaskRecord = {
        taskId: "task-owned-1",
        orderId: "ord-owned-1",
        dispatchJobId: "dj-1",
        assignmentId: "asg-1",
        driverId: "drv-ctrl-a",
        vehicleId: "veh-1",
        sourcePlatform: null,
        routeProvided: true,
        waypoints: [],
        status: "accepted",
        acceptedAt: "2026-12-14T01:00:00.000Z",
        departedAt: null,
        arrivedPickupAt: null,
        startedAt: null,
        completedAt: null,
        actualDistanceKm: null,
        actualDurationSec: null,
        fare: null,
        proof: null,
      };
      const ownedServiceStub = {
        listDriverTasksForRead: vi.fn().mockResolvedValue([ownedTask]),
        getDriverTaskForRead: vi.fn().mockResolvedValue(ownedTask),
        prepareOrderAction: vi.fn().mockResolvedValue(undefined),
        getDriverTask: vi.fn().mockReturnValue(ownedTask),
        acceptDriverTask: vi.fn().mockResolvedValue(ownedTask),
      } as unknown as OwnedMobilityService;

      const ownedController = new OwnedMobilityController(
        ownedServiceStub,
        {} as never,
        undefined,
        auditService,
      );

      const listEnvelope = await ownedController.listDriverTasks(
        driverA,
        undefined,
        "req-tasks-1",
      );
      expect(listEnvelope.data.refresh).toMatchObject({
        dataFreshness: "fresh",
        source: "live",
      });

      const acceptEnvelope = await ownedController.acceptDriverTask(
        "task-owned-1",
        { acceptedAt: "2026-12-14T01:01:00.000Z" },
        driverA,
        "req-accept-owned-1",
      );
      expect((acceptEnvelope.data as DriverTaskRecord).actionReceipt).toMatchObject({
        actionId: "req-accept-owned-1",
        status: "completed",
        resourceType: "driver_task",
        resourceId: "task-owned-1",
      });
      expect(
        (acceptEnvelope.data as DriverTaskRecord).actionReceipt?.auditId,
      ).toBeTruthy();

      // Cross-driver read must be rejected
      await expect(
        ownedController.listDriverTasks(driverA, "drv-ctrl-b", "req-cross"),
      ).rejects.toMatchObject({ status: 403, code: "DRIVER_IDENTITY_MISMATCH" });

      // ForwarderController: lost_race must produce failed ActionReceipt, never fake success
      const forwarderServiceStub = {
        listDriverTaskViewsForRead: vi.fn().mockResolvedValue([]),
        acceptForwardedOrder: vi.fn().mockResolvedValue({
          action: "accept",
          outcome: "lost_race",
          driverMessage: "Another driver accepted first.",
          taskView: null,
          managementCorrelationIds: {
            mirrorOrderId: "fwd-lost-1",
            reconciliationJobId: null,
          },
        }),
      } as unknown as ForwarderService;

      const forwarderController = new ForwarderController(
        forwarderServiceStub,
        auditService,
      );
      const lostRaceEnvelope = await forwarderController.acceptForwardedOrder(
        "fwd-lost-1",
        driverA,
        {},
        "req-fwd-lost-1",
      );
      expect(lostRaceEnvelope.data.actionReceipt).toMatchObject({
        actionId: "req-fwd-lost-1",
        status: "failed",
        resourceType: "forwarded_order",
        resourceId: "fwd-lost-1",
      });
    });

    it("attaches UiRefreshMetadata and ActionReceipt on PlatformPresence, Earnings, Profile, and SOS controllers", async () => {
      const auditService = new AuditNotificationService();
      const driverA = makeDriverIdentity("drv-p-1");

      const sandboxAdapterStub = {
        platformCode: "uber",
        status: "healthy",
        lastCheckedAt: "2026-12-14T01:00:00.000Z",
        bindAccount: vi.fn(
          async (input: { driverId: string; accountId: string }) => ({
            accountId: input.accountId,
            bindingEpoch: "epoch-uber-1",
            confirmedAt: "2026-12-14T01:00:00.000Z",
          }),
        ),
        unbindAccount: vi.fn(async () => ({})),
      };
      const presenceService = new PlatformPresenceService(
        undefined,
        undefined,
        undefined,
        sandboxAdapterStub as never,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditService,
      );
      const presenceSummary = await presenceController.getSummary(
        driverA,
        undefined,
        "req-pp-read",
      );
      expect(presenceSummary.data.refresh).toMatchObject({
        staleAfterMs: 15_000,
        dataFreshness: "fresh",
      });

      const bindResult = await presenceController.bindAccount(
        driverA,
        { platformCode: "uber", accountId: "acct-uber-1" },
        undefined,
        "req-pp-bind",
      );
      expect(bindResult.data.actionReceipt).toMatchObject({
        actionId: "req-pp-bind",
        actionName: "bind_platform_account",
        status: "completed",
      });

      const earningsServiceStub = {
        summary: vi.fn().mockResolvedValue({
          driverId: "drv-p-1",
          totalGross: { amountMinor: 0, currency: "TWD" },
          totalServiceFee: { amountMinor: 0, currency: "TWD" },
          totalSubsidy: { amountMinor: 0, currency: "TWD" },
          totalNet: { amountMinor: 0, currency: "TWD" },
        }),
        byPlatform: vi.fn().mockResolvedValue({
          driverId: "drv-p-1",
          items: [],
        }),
      } as unknown as PlatformEarningsService;
      const earningsController = new PlatformEarningsController(
        earningsServiceStub,
      );
      const earningsSummary = await earningsController.getSummary(
        driverA,
        undefined,
        "req-earn-1",
      );
      expect(earningsSummary.data.refresh).toMatchObject({
        staleAfterMs: 30_000,
        dataFreshness: "fresh",
      });

      const storedProfile = {
        driverId: "drv-p-1",
        name: "Lin Driver",
        driverSurname: "Lin",
        createdAt: "2026-12-14T01:00:00.000Z",
        updatedAt: "2026-12-14T01:00:00.000Z",
      };
      const profileServiceStub = {
        createProfile: vi.fn().mockResolvedValue(storedProfile),
        getProfile: vi.fn().mockReturnValue(storedProfile),
      };
      const profileController = new DriverProfileController(
        profileServiceStub as unknown as DriverProfileService,
        auditService,
      );
      const createdProfile = await profileController.createProfile(
        driverA,
        { name: "Lin Driver", driverSurname: "Lin" },
        "req-prof-1",
      );
      expect(createdProfile.data.actionReceipt).toMatchObject({
        actionId: "req-prof-1",
        actionName: "create_driver_profile",
        status: "completed",
      });
      const readProfile = profileController.getProfile(driverA, "req-prof-get");
      expect(readProfile.data.refresh).toMatchObject({
        staleAfterMs: 30_000,
        dataFreshness: "fresh",
      });

      const incidentService = new IncidentService(auditService);
      const sosService = new DriverSosService(auditService, incidentService);
      const sosController = new DriverSosController(sosService);
      const sosSubmit = await sosController.submitSosEvent(
        {
          clientEventId: "11111111-1111-4111-8111-111111111111",
          eventType: "traffic_accident",
          severity: "major",
          description: "SOS test",
          originalTriggeredAt: "2026-12-14T01:00:00.000Z",
          offlineAtTrigger: false,
        },
        driverA,
        "req-sos-1",
      );
      expect(
        (sosSubmit.data as { actionReceipt?: { actionId: string; status: string } })
          .actionReceipt,
      ).toMatchObject({
        actionId: "req-sos-1",
        status: "completed",
      });
      const sosRead = await sosController.getOwnSosEvent(
        sosSubmit.data.event.sosEventId,
        driverA,
        "req-sos-read",
      );
      expect((sosRead.data as { refresh?: { staleAfterMs: number } }).refresh).toMatchObject({
        staleAfterMs: 15_000,
      });
    });
  });

  describe("SOS persistence contract & PlatformPresenceModule formal NestJS DI", () => {
    it("persists canonical storage columns and round-trips through DriverSosRepository.persistSubmission", async () => {
      const queries: Array<{ text: string; values?: readonly unknown[] }> = [];
      const mockClient = {
        query: vi.fn(async (text: string, values?: readonly unknown[]) => {
          queries.push({ text, values });
          return { rows: [] };
        }),
        release: vi.fn(),
      };
      const mockDb = {
        isEnabled: () => true,
        connect: vi.fn(async () => mockClient),
        query: vi.fn(async (text: string, values?: readonly unknown[]) => {
          queries.push({ text, values });
          return { rows: [] };
        }),
      };

      const auditService = new AuditNotificationService();
      const incidentService = new IncidentService(auditService);
      const sosRepository = new DriverSosRepository(mockDb as never);
      const sosService = new DriverSosService(
        auditService,
        incidentService,
        sosRepository,
      );

      const driver = makeDriverIdentity("drv-sos-persist-1");
      const result = await sosService.submitSosEvent(
        {
          clientEventId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          eventType: "traffic_accident",
          severity: "major",
          description: "Persisted SOS suppression contract test",
          originalTriggeredAt: "2026-12-14T01:30:00.000Z",
          offlineAtTrigger: false,
        },
        driver,
        "req-sos-persist-1",
      );

      const suppressionInsert = queries.find((q) =>
        q.text.includes("INSERT INTO ops.phase1_driver_matching_suppressions"),
      );
      expect(suppressionInsert).toBeDefined();
      const values = suppressionInsert!.values!;
      expect(values[0]).toBe(result.receipt.incidentId);
      expect(values[1]).toBe("drv-sos-persist-1");
      expect(values[2]).toBe(true);
      expect(values[3]).toBe("incident");
      expect(typeof values[4]).toBe("string");
      expect(values[5]).toBeNull();
      expect(typeof values[6]).toBe("string");
      expect(typeof values[7]).toBe("string");

      const parsed = parsePersistedSuppressionRow({
        source_incident_id: String(values[0]),
        driver_id: String(values[1]),
        active: Boolean(values[2]),
        reason_code: String(values[3]),
        expires_at: String(values[4]),
        lifted_at: null,
        updated_at: String(values[6]),
        record: JSON.parse(String(values[7])),
      });
      expect(parsed).not.toBeNull();
      const publicSuppression = mapPersistedSuppressionToPublic(parsed!, {
        audience: "ops",
      });
      expect(publicSuppression).toMatchObject({
        suppressionId: `incident:${result.receipt.incidentId}`,
        driverId: "drv-sos-persist-1",
        status: "active",
        reason: "incident_hold",
        releasedAt: null,
      });
    });

    it("resolves AuditNotificationService inside PlatformPresenceModule via NestJS DI and emits real ActionReceipt", async () => {
      const app = await NestFactory.createApplicationContext(AppModule, {
        logger: ["error"],
        abortOnError: false,
      });
      try {
        const controller = app.get(PlatformPresenceController);
        const auditService = app.get(AuditNotificationService);
        expect(controller).toBeDefined();
        expect(auditService).toBeDefined();

        const driver = makeDriverIdentity("drv-di-presence-1");
        const bound = await controller.bindAccount(
          driver,
          {
            platformCode: "forwarder_sandbox",
            accountId: "sandbox-drv-di-1",
          },
          undefined,
          "req-di-bind-1",
        );

        expect(bound.data.actionReceipt).toMatchObject({
          actionId: "req-di-bind-1",
          actionName: "bind_platform_account",
          status: "completed",
        });
        expect(bound.data.actionReceipt?.auditId).toBeTruthy();

        const logs = auditService.listAuditLogs();
        expect(
          logs.some(
            (log) =>
              log.auditId === bound.data.actionReceipt?.auditId &&
              log.actionName === "bind_platform_account",
          ),
        ).toBe(true);
      } finally {
        await app.close();
      }
    });

    it("blocks suppressed OwnedMobilityController.acceptDriverTask before service side effect while allowing rejectDriverTask and in-progress departDriverTask", async () => {
      const auditService = new AuditNotificationService();
      const driver = makeDriverIdentity("drv-owned-sup-1");
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async (driverId?: string) =>
          !driverId || driverId === "drv-owned-sup-1"
            ? [
                {
                  source_incident_id: "INC-OWNED-SUP-1",
                  driver_id: "drv-owned-sup-1",
                  active: true,
                  reason_code: "incident",
                  expires_at: future,
                  lifted_at: null,
                  updated_at: "2026-12-14T00:00:00.000Z",
                  record: {},
                },
              ]
            : [],
      };
      const registry = new RegulatoryRegistryService(
        undefined,
        auditService,
        undefined,
        repoStub as never,
      );

      const pendingTask: DriverTaskRecord = {
        taskId: "task-pending-sup-1",
        orderId: "ord-pending-sup-1",
        dispatchJobId: "dj-sup-1",
        assignmentId: "asg-sup-1",
        driverId: "drv-owned-sup-1",
        vehicleId: "veh-1",
        sourcePlatform: null,
        routeProvided: true,
        waypoints: [],
        status: "pending_acceptance",
        acceptedAt: null,
        departedAt: null,
        arrivedPickupAt: null,
        startedAt: null,
        completedAt: null,
        actualDistanceKm: null,
        actualDurationSec: null,
        fare: null,
        proof: null,
      };
      const acceptedTask: DriverTaskRecord = {
        ...pendingTask,
        taskId: "task-accepted-sup-1",
        status: "accepted",
        acceptedAt: "2026-12-14T00:01:00.000Z",
      };

      const ownedServiceStub = {
        prepareOrderAction: vi.fn().mockResolvedValue(undefined),
        getDriverTask: vi.fn((id: string) =>
          id === acceptedTask.taskId ? acceptedTask : pendingTask,
        ),
        acceptDriverTask: vi.fn().mockResolvedValue({
          ...pendingTask,
          status: "accepted",
        }),
        rejectDriverTask: vi.fn().mockResolvedValue({
          ...pendingTask,
          status: "rejected",
        }),
        departDriverTask: vi.fn().mockResolvedValue({
          ...acceptedTask,
          status: "enroute_pickup",
        }),
      } as unknown as OwnedMobilityService;

      const controller = new OwnedMobilityController(
        ownedServiceStub,
        {} as never,
        undefined,
        auditService,
        undefined,
        registry,
      );

      await expect(
        controller.acceptDriverTask(
          pendingTask.taskId,
          { acceptedAt: "2026-12-14T00:02:00.000Z" },
          driver,
          "req-owned-sup-accept",
        ),
      ).rejects.toMatchObject({
        status: 409,
        code: "MATCHING_SUPPRESSED",
      });
      expect(ownedServiceStub.acceptDriverTask).not.toHaveBeenCalled();

      const rejected = await controller.rejectDriverTask(
        pendingTask.taskId,
        { reasonCode: "driver_rejected" },
        driver,
        "req-owned-sup-reject",
      );
      expect(rejected.data.status).toBe("rejected");
      expect(ownedServiceStub.rejectDriverTask).toHaveBeenCalledTimes(1);

      const departed = await controller.departDriverTask(
        acceptedTask.taskId,
        { departedAt: "2026-12-14T00:03:00.000Z" },
        driver,
        "req-owned-sup-depart",
      );
      expect(departed.data.status).toBe("enroute_pickup");
      expect(ownedServiceStub.departDriverTask).toHaveBeenCalledTimes(1);
    });

    it("does not enforce future approved leave suppression before effectiveStart and activates/releases across the leave window (Finding 7)", async () => {
      vi.useFakeTimers();
      const nowIso = "2026-12-14T00:00:00.000Z";
      const tomorrowIso = "2026-12-15T00:00:00.000Z";
      const dayAfterTomorrowIso = "2026-12-16T00:00:00.000Z";
      vi.setSystemTime(new Date(nowIso));

      const capturedQueries: Array<{ text: string; values?: readonly unknown[] }> =
        [];
      const leaveDbStub = {
        isEnabled: () => true,
        query: vi.fn(async (text: string, values?: readonly unknown[]) => {
          capturedQueries.push({ text, values });
          return { rows: [] };
        }),
      };
      const leaveRepo = new DriverLeaveRepository(leaveDbStub as never);
      await leaveRepo.upsertMatchingSuppression(
        "safety-op-001",
        "LV-FUT-001",
        tomorrowIso,
        dayAfterTomorrowIso,
      );

      const upsert = capturedQueries.find((q) =>
        q.text.includes("INSERT INTO ops.phase1_driver_matching_suppressions"),
      );
      expect(upsert).toBeDefined();
      const values = upsert!.values!;
      const dbRow = {
        source_incident_id: String(values[0]),
        driver_id: String(values[1]),
        active: true,
        reason_code: "DRIVER_ON_LEAVE",
        expires_at: String(values[2]),
        lifted_at: null,
        updated_at: nowIso,
        record: JSON.parse(String(values[3])),
      };

      const registryRepoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async (driverId?: string) =>
          !driverId || driverId === "safety-op-001" ? [dbRow] : [],
      };
      const registry = new RegulatoryRegistryService(
        undefined,
        new AuditNotificationService(),
        new DriverProfileService(new AuditNotificationService()),
        registryRepoStub as never,
      );

      await registry.prepareMatchingSuppressions("safety-op-001");
      // Before effectiveStart: driver remains eligible and no public active suppression is shown
      expect(registry.hasActiveMatchingSuppression("safety-op-001")).toBe(false);
      expect(
        registry.getDriverAvailability("safety-op-001", "business_dispatch"),
      ).toBe(true);
      expect(
        registry.getPublicMatchingSuppressions("safety-op-001", "driver"),
      ).toEqual([]);

      // During [effectiveStart, endTime): suppression activates
      vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
      expect(registry.hasActiveMatchingSuppression("safety-op-001")).toBe(true);
      expect(
        registry.getDriverAvailability("safety-op-001", "business_dispatch"),
      ).toBe(false);
      expect(
        registry.getPublicMatchingSuppressions("safety-op-001", "driver"),
      ).toMatchObject([
        {
          suppressionId: "leave:LV-FUT-001",
          reason: "shift_offline",
          status: "active",
        },
      ]);

      // After endTime: suppression expires cleanly
      vi.setSystemTime(new Date("2026-12-16T01:00:00.000Z"));
      expect(registry.hasActiveMatchingSuppression("safety-op-001")).toBe(false);
      expect(
        registry.getDriverAvailability("safety-op-001", "business_dispatch"),
      ).toBe(true);
      expect(
        registry.getPublicMatchingSuppressions("safety-op-001", "driver"),
      ).toMatchObject([
        {
          suppressionId: "leave:LV-FUT-001",
          reason: "shift_offline",
          status: "released",
        },
      ]);
    });

    it("never fabricates synthetic incident or leave suppressions from booleans in PlatformPresenceService.summary (Finding 7)", async () => {
      const futureIso = "2026-12-15T00:00:00.000Z";
      const complianceRow = parsePersistedSuppressionRow({
        source_incident_id: "COMP-001",
        driver_id: "drv-pres-truth-1",
        active: true,
        reason_code: "compliance_hold",
        expires_at: futureIso,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {},
      })!;
      let persistedRows = [complianceRow];

      const repoStub = {
        isEnabled: () => true,
        listByDriver: async () => [],
        hasActiveIncidentHold: async () => true,
        listDriverMatchingSuppressions: async () => persistedRows,
      };
      const leaveServiceStub = {
        isDriverOnLeave: async () => true,
      };
      const service = new PlatformPresenceService(
        repoStub as never,
        undefined,
        leaveServiceStub as never,
      );

      const withCompliance = await service.summary("drv-pres-truth-1");
      expect(withCompliance.matchingSuppressions).toHaveLength(1);
      expect(withCompliance.matchingSuppressions?.[0]?.reason).toBe(
        "compliance_hold",
      );

      persistedRows = [];
      const withEmptyRows = await service.summary("drv-pres-truth-1");
      expect(withEmptyRows.matchingSuppressions).toEqual([]);
    });

    it("attaches active matchingSuppression and matchingSuppressions on RegulatoryRegistryController.listDrivers across leave windows and multiple suppressions (R3-E)", async () => {
      vi.useFakeTimers();
      const nowIso = "2026-12-14T00:00:00.000Z";
      const tomorrowIso = "2026-12-15T00:00:00.000Z";
      const dayAfterTomorrowIso = "2026-12-16T00:00:00.000Z";
      vi.setSystemTime(new Date(nowIso));

      const capturedQueries: Array<{ text: string; values?: readonly unknown[] }> =
        [];
      const leaveDbStub = {
        isEnabled: () => true,
        query: vi.fn(async (text: string, values?: readonly unknown[]) => {
          capturedQueries.push({ text, values });
          return { rows: [] };
        }),
      };
      const leaveRepo = new DriverLeaveRepository(leaveDbStub as never);
      await leaveRepo.upsertMatchingSuppression(
        "safety-op-001",
        "LV-FUT-001",
        tomorrowIso,
        dayAfterTomorrowIso,
      );
      const upsert = capturedQueries.find((q) =>
        q.text.includes("INSERT INTO ops.phase1_driver_matching_suppressions"),
      )!;
      const values = upsert.values!;
      const leaveDbRow = {
        source_incident_id: String(values[0]),
        driver_id: String(values[1]),
        active: true,
        reason_code: "DRIVER_ON_LEAVE",
        expires_at: String(values[2]),
        lifted_at: null,
        updated_at: nowIso,
        record: JSON.parse(String(values[3])),
      };
      const incidentDbRow = {
        source_incident_id: "INC-MULTI-1",
        driver_id: "safety-op-001",
        active: true,
        reason_code: "incident_hold",
        expires_at: "2026-12-20T00:00:00.000Z",
        lifted_at: null,
        updated_at: "2026-12-15T06:00:00.000Z",
        record: {
          reasonMessage: "Incident hold active",
          createdAt: "2026-12-15T06:00:00.000Z",
          createdByActorId: "ops-1",
          auditId: "aud-inc-multi-1",
        },
      };
      const releasedDbRow = {
        source_incident_id: "INC-OLD-1",
        driver_id: "safety-op-001",
        active: false,
        reason_code: "incident_hold",
        expires_at: "2026-12-20T00:00:00.000Z",
        lifted_at: "2026-12-14T12:00:00.000Z",
        updated_at: "2026-12-14T12:00:00.000Z",
        record: {
          reasonMessage: "Released old hold",
          createdAt: "2026-12-14T10:00:00.000Z",
          createdByActorId: "ops-1",
        },
      };

      let dbRows: Array<Record<string, unknown>> = [leaveDbRow];
      const registryRepoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async (driverId?: string) =>
          !driverId || driverId === "safety-op-001" ? dbRows : [],
      };
      const auditService = new AuditNotificationService();
      const registry = new RegulatoryRegistryService(
        undefined,
        auditService,
        new DriverProfileService(auditService),
        registryRepoStub as never,
      );
      const controller = new RegulatoryRegistryController(registry);
      const presenceService = new PlatformPresenceService(
        {
          isEnabled: () => true,
          listByDriver: async () => [],
          hasActiveIncidentHold: async () => false,
          listDriverMatchingSuppressions: async () =>
            dbRows
              .map((row) => parsePersistedSuppressionRow(row as never))
              .filter((row): row is NonNullable<typeof row> => Boolean(row)),
        } as never,
        undefined,
        { isDriverOnLeave: async () => false } as never,
      );

      // Before effectiveStart: eligible, no active matchingSuppression
      const before = await controller.listDrivers();
      const beforeDriver = before.data.items.find(
        (d) => d.driverId === "safety-op-001",
      )!;
      expect(beforeDriver.dispatchEligible).toBe(true);
      expect(beforeDriver.matchingSuppression).toBeUndefined();

      // During active leave window (2026-12-15T12:00Z): ineligible + active leave:LV-FUT-001
      vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
      const during = await controller.listDrivers();
      const duringDriver = during.data.items.find(
        (d) => d.driverId === "safety-op-001",
      )!;
      expect(duringDriver.dispatchEligible).toBe(false);
      expect(duringDriver.matchingSuppression).toMatchObject({
        suppressionId: "leave:LV-FUT-001",
        driverId: "safety-op-001",
        status: "active",
      });
      const presenceDuring =
        await presenceService.summaryForNonDriver("safety-op-001");
      expect(presenceDuring.matchingSuppressions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            suppressionId: "leave:LV-FUT-001",
            status: "active",
          }),
        ]),
      );

      // Multiple suppressions (1 released + 2 active): only active ones on matchingSuppressions
      dbRows = [releasedDbRow, leaveDbRow, incidentDbRow];
      const multi = await controller.listDrivers();
      const multiDriver = multi.data.items.find(
        (d) => d.driverId === "safety-op-001",
      )!;
      expect(multiDriver.matchingSuppression).toMatchObject({
        suppressionId: "incident:INC-MULTI-1",
        status: "active",
      });
      expect(multiDriver.matchingSuppressions).toHaveLength(2);
      expect(
        multiDriver.matchingSuppressions?.map((s) => s.suppressionId),
      ).toEqual(["incident:INC-MULTI-1", "leave:LV-FUT-001"]);

      // After expiry and without incident: eligible again, no active suppression
      dbRows = [leaveDbRow];
      vi.setSystemTime(new Date("2026-12-16T01:00:00.000Z"));
      const after = await controller.listDrivers();
      const afterDriver = after.data.items.find(
        (d) => d.driverId === "safety-op-001",
      )!;
      expect(afterDriver.dispatchEligible).toBe(true);
      expect(afterDriver.matchingSuppression).toBeUndefined();
    });

    it("does not block DRTS owned task accept or global driver eligibility on single-platform (grab_taiwan) suppression, while enforcing serviceBucket and global incident_hold (R4-G)", async () => {
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      let dbRows: Array<Record<string, unknown>> = [
        {
          source_incident_id: "EXT-GRAB-1",
          driver_id: "drv-owned-r4g",
          active: true,
          reason_code: "external_platform_suspension",
          expires_at: future,
          lifted_at: null,
          updated_at: "2026-12-14T00:00:00.000Z",
          record: {
            sourceIncidentId: "EXT-GRAB-1",
            driverId: "drv-owned-r4g",
            active: true,
            reasonCode: "external_platform_suspension",
            platformCode: "grab_taiwan",
            expiresAt: future,
            liftedAt: null,
          },
        },
      ];
      const registryRepoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async (driverId?: string) =>
          !driverId || driverId === "drv-owned-r4g" ? dbRows : [],
      };
      const auditService = new AuditNotificationService();
      const registry = new RegulatoryRegistryService(
        undefined,
        auditService,
        new DriverProfileService(auditService),
        registryRepoStub as never,
      );
      await registry.prepareMatchingSuppressions("drv-owned-r4g");

      expect(
        registry.hasActiveMatchingSuppression("drv-owned-r4g", Date.now()),
      ).toBe(false);
      expect(
        registry.hasActiveMatchingSuppression("drv-owned-r4g", Date.now(), {
          platformCode: "grab_taiwan",
        }),
      ).toBe(true);
      expect(
        registry.hasActiveMatchingSuppression("drv-owned-r4g", Date.now(), {
          platformCode: "drts",
        }),
      ).toBe(false);

      const sampleOwnedTask = {
        taskId: "task-r4g-1",
        orderId: "ord-r4g-1",
        dispatchJobId: "job-r4g-1",
        assignmentId: "asn-r4g-1",
        driverId: "drv-owned-r4g",
        vehicleId: "veh-1",
        sourcePlatform: null,
        routeProvided: false,
        waypoints: [],
        status: "pending_acceptance",
        acceptedAt: null,
        departedAt: null,
        arrivedPickupAt: null,
        startedAt: null,
        completedAt: null,
        actualDistanceKm: null,
        actualDurationSec: null,
        fare: null,
        proof: null,
        updatedAt: "2026-12-14T00:00:00.000Z",
      };
      const ownedServiceStub = {
        prepareOrderAction: vi.fn().mockResolvedValue(undefined),
        getDriverTask: () => sampleOwnedTask,
        getDriverTaskForRead: async () => sampleOwnedTask,
        getOrderForRead: async () => ({
          orderId: "ord-r4g-1",
          serviceBucket: "point_to_point",
        }),
        acceptDriverTask: async () => ({
          taskId: "task-r4g-1",
          orderId: "ord-r4g-1",
          driverId: "drv-owned-r4g",
          status: "accepted",
          updatedAt: "2026-12-14T00:00:01.000Z",
        }),
      };
      const ownedController = new OwnedMobilityController(
        ownedServiceStub as never,
        {} as never,
        undefined,
        auditService,
        undefined,
        registry,
      );

      const taskEnvelope = await ownedController.getDriverTask(
        "task-r4g-1",
        makeDriverIdentity("drv-owned-r4g"),
        "req-r4g-owned-get",
      );
      expect(
        taskEnvelope.data.availableActions?.find((a) => a.action === "accept"),
      ).toMatchObject({ action: "accept", enabled: true });

      const acceptedOwned = await ownedController.acceptDriverTask(
        "task-r4g-1",
        {},
        makeDriverIdentity("drv-owned-r4g"),
        "req-r4g-owned-acc",
      );
      expect(acceptedOwned.data.status).toBe("accepted");

      // Matching serviceBucket suppression (drts + point_to_point) MUST block; non-matching bucket MUST NOT
      dbRows = [
        {
          source_incident_id: "BUCKET-HOLD-1",
          driver_id: "drv-owned-r4g",
          active: true,
          reason_code: "manual_ops_hold",
          expires_at: future,
          lifted_at: null,
          updated_at: "2026-12-14T00:00:00.000Z",
          record: {
            sourceIncidentId: "BUCKET-HOLD-1",
            driverId: "drv-owned-r4g",
            active: true,
            reasonCode: "manual_ops_hold",
            serviceBucket: "charter",
            expiresAt: future,
            liftedAt: null,
          },
        },
      ];
      const allowedOtherBucket = await ownedController.acceptDriverTask(
        "task-r4g-1",
        {},
        makeDriverIdentity("drv-owned-r4g"),
        "req-r4g-owned-other-bucket",
      );
      expect(allowedOtherBucket.data.status).toBe("accepted");

      dbRows = [
        {
          source_incident_id: "BUCKET-HOLD-2",
          driver_id: "drv-owned-r4g",
          active: true,
          reason_code: "manual_ops_hold",
          expires_at: future,
          lifted_at: null,
          updated_at: "2026-12-14T00:00:00.000Z",
          record: {
            sourceIncidentId: "BUCKET-HOLD-2",
            driverId: "drv-owned-r4g",
            active: true,
            reasonCode: "manual_ops_hold",
            serviceBucket: "point_to_point",
            expiresAt: future,
            liftedAt: null,
          },
        },
      ];
      await expect(
        ownedController.acceptDriverTask(
          "task-r4g-1",
          {},
          makeDriverIdentity("drv-owned-r4g"),
          "req-r4g-owned-same-bucket",
        ),
      ).rejects.toMatchObject({
        status: 409,
        code: "MATCHING_SUPPRESSED",
      });
    });
  });
});
