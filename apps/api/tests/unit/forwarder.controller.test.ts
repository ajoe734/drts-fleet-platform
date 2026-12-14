import { describe, expect, it, vi } from "vitest";

import type { DriverMatchingSuppression } from "@drts/contracts";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { ForwarderController } from "../../src/modules/forwarder/forwarder.controller";
import { ForwarderService } from "../../src/modules/forwarder/forwarder.service";
import { SandboxAdapter } from "../../src/modules/forwarder/sandbox.adapter";
import { FORWARDER_SANDBOX_FIXTURES } from "../../src/modules/forwarder/sandbox.fixtures";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";

function driverIdentity(driverId: string): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: "driver_user",
    actorId: driverId,
    realm: "driver",
    tenantId: null,
    roleFamilies: ["driver"],
    roles: ["driver"],
    scopes: [],
    requestId: null,
  };
}

function opsIdentity(): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: "ops_user",
    actorId: "ops-user-001",
    realm: "ops",
    tenantId: null,
    roleFamilies: ["ops"],
    roles: ["ops"],
    scopes: [],
    requestId: null,
  };
}

describe("ForwarderController", () => {
  it("wraps Grab Taiwan webhook ingestion in the standard success envelope", async () => {
    const forwarderService = {
      ingestGrabTaiwanWebhook: vi.fn(async () => ({
        mirrorOrderId: "FWD-001",
        status: "received",
      })),
    };
    const controller = new ForwarderController(forwarderService as never);

    const response = await controller.ingestGrabTaiwanWebhook(
      { orderId: "grab-order-001" },
      {
        "x-grab-signature": "stub-signature",
        "x-request-id": "req-grab-ctl-001",
      },
      "req-grab-ctl-001",
    );

    expect(forwarderService.ingestGrabTaiwanWebhook).toHaveBeenCalledWith(
      { orderId: "grab-order-001" },
      {
        "x-grab-signature": "stub-signature",
        "x-request-id": "req-grab-ctl-001",
      },
      "req-grab-ctl-001",
    );
    expect(response).toEqual({
      data: {
        mirrorOrderId: "FWD-001",
        status: "received",
      },
      meta: {
        requestId: "req-grab-ctl-001",
        timestamp: expect.any(String),
      },
    });
  });

  it("scopes the unified driver task view list to the bootstrap driver identity", async () => {
    const forwarderService = {
      listDriverTaskViewsForRead: vi.fn(() => [
        {
          taskId: "task-001",
          orderId: "task-001",
          orderDomain: "forwarded",
        },
      ]),
    };
    const controller = new ForwarderController(forwarderService as never);

    const response = await controller.listDriverTaskViews(
      driverIdentity("driver-001"),
      undefined,
      "req-driver-task-views-001",
    );

    expect(forwarderService.listDriverTaskViewsForRead).toHaveBeenCalledWith(
      "driver-001",
    );
    expect(response).toEqual({
      data: {
        items: [
          {
            taskId: "task-001",
            orderId: "task-001",
            orderDomain: "forwarded",
            availableActions: [],
            opsInstructions: [],
          },
        ],
        refresh: {
          generatedAt: expect.any(String),
          staleAfterMs: 5000,
          dataFreshness: "fresh",
          source: "live",
        },
        opsInstructions: [],
        matchingSuppressions: [],
      },
      meta: {
        requestId: "req-driver-task-views-001",
        timestamp: expect.any(String),
      },
    });
  });

  it("falls back to the driverId query param when the caller is not a driver bootstrap identity", async () => {
    const forwarderService = {
      listDriverTaskViewsForRead: vi.fn(() => []),
    };
    const controller = new ForwarderController(forwarderService as never);

    await controller.listDriverTaskViews(
      opsIdentity(),
      "driver-supervised-002",
      "req-ops-list-001",
    );

    expect(forwarderService.listDriverTaskViewsForRead).toHaveBeenCalledWith(
      "driver-supervised-002",
    );
  });

  it("rejects unauthenticated calls with no driverId query", async () => {
    const forwarderService = {
      listDriverTaskViewsForRead: vi.fn(),
    };
    const controller = new ForwarderController(forwarderService as never);

    await expect(
      controller.listDriverTaskViews(null, undefined, "req-anon-001"),
    ).rejects.toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_ID_REQUIRED",
          }),
        }),
      }),
    );
    expect(forwarderService.listDriverTaskViewsForRead).not.toHaveBeenCalled();
  });

  it("scopes detail lookups to the bootstrap driver identity", async () => {
    const forwarderService = {
      getDriverTaskViewForRead: vi.fn(() => ({
        taskId: "FWD-detail-001",
        orderDomain: "forwarded",
      })),
    };
    const controller = new ForwarderController(forwarderService as never);

    await controller.getDriverTaskView(
      "FWD-detail-001",
      driverIdentity("driver-detail-001"),
      undefined,
      "req-driver-detail-001",
    );

    expect(forwarderService.getDriverTaskViewForRead).toHaveBeenCalledWith(
      "driver-detail-001",
      "FWD-detail-001",
    );
  });

  it("rejects detail lookups when no driver identity or query is supplied", async () => {
    const forwarderService = {
      getDriverTaskViewForRead: vi.fn(),
    };
    const controller = new ForwarderController(forwarderService as never);

    await expect(
      controller.getDriverTaskView(
        "FWD-detail-002",
        null,
        undefined,
        "req-anon-detail-001",
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_ID_REQUIRED",
          }),
        }),
      }),
    );
    expect(forwarderService.getDriverTaskViewForRead).not.toHaveBeenCalled();
  });

  it("wraps driver-safe forwarded accept responses and scopes them to the bootstrap driver identity", async () => {
    const forwarderService = {
      acceptForwardedOrder: vi.fn(async () => ({
        action: "accept",
        outcome: "accept_pending",
        driverMessage: "已送出接單，平台確認前請先不要出發。",
        taskView: {
          taskId: "FWD-accept-001",
          orderDomain: "forwarded",
          allowedActions: [],
        },
        managementCorrelationIds: {
          mirrorOrderId: "FWD-accept-001",
          reconciliationJobId: null,
        },
      })),
    };
    const controller = new ForwarderController(forwarderService as never);

    const response = await controller.acceptForwardedOrder(
      "FWD-accept-001",
      driverIdentity("driver-accept-001"),
      { driverId: "driver-spoofed-999" },
      "req-driver-accept-001",
    );

    expect(forwarderService.acceptForwardedOrder).toHaveBeenCalledWith(
      "FWD-accept-001",
      "driver-accept-001",
      "req-driver-accept-001",
    );
    expect(response).toEqual({
      data: {
        action: "accept",
        outcome: "accept_pending",
        driverMessage: "已送出接單，平台確認前請先不要出發。",
        taskView: {
          taskId: "FWD-accept-001",
          orderDomain: "forwarded",
          allowedActions: [],
          availableActions: [],
          opsInstructions: [],
        },
        managementCorrelationIds: {
          mirrorOrderId: "FWD-accept-001",
          reconciliationJobId: null,
        },
      },
      meta: {
        requestId: "req-driver-accept-001",
        timestamp: expect.any(String),
      },
    });
  });

  it("wraps driver-safe forwarded reject responses using the explicit driverId for non-driver callers", async () => {
    const forwarderService = {
      rejectForwardedOrder: vi.fn(() => ({
        action: "reject",
        outcome: "rejected",
        driverMessage: "已婉拒這筆訂單。",
        taskView: null,
        managementCorrelationIds: {
          mirrorOrderId: "FWD-reject-001",
          reconciliationJobId: null,
        },
      })),
    };
    const controller = new ForwarderController(forwarderService as never);

    const response = await controller.rejectForwardedOrder(
      "FWD-reject-001",
      opsIdentity(),
      {
        driverId: "driver-reject-001",
        reason: "Too far away",
      },
      "req-driver-reject-001",
    );

    expect(forwarderService.rejectForwardedOrder).toHaveBeenCalledWith(
      "FWD-reject-001",
      "driver-reject-001",
      "Too far away",
      "req-driver-reject-001",
    );
    expect(response).toEqual({
      data: {
        action: "reject",
        outcome: "rejected",
        driverMessage: "已婉拒這筆訂單。",
        taskView: null,
        managementCorrelationIds: {
          mirrorOrderId: "FWD-reject-001",
          reconciliationJobId: null,
        },
      },
      meta: {
        requestId: "req-driver-reject-001",
        timestamp: expect.any(String),
      },
    });
  });

  it("emits formal refresh, opsInstructions, matchingSuppressions, availableActions, and actionReceipt when registry and audit services are wired", async () => {
    const activeSuppression: DriverMatchingSuppression = {
      suppressionId: "incident:INC-FWD-001",
      driverId: "driver-suppressed-001",
      platformCode: null,
      serviceBucket: null,
      reason: "incident_hold",
      reasonMessage: "Active incident hold",
      status: "active",
      createdAt: "2026-12-14T00:00:00.000Z",
      releasedAt: null,
      createdByActorId: "ops-01",
      expiresAt: "2026-12-15T00:00:00.000Z",
      releaseAction: null,
      auditId: "aud-sup-001",
    };
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = {
      prepareMatchingSuppressions: vi.fn(async () => undefined),
      getPublicMatchingSuppressions: vi.fn(() => [activeSuppression]),
    };
    const forwarderService = {
      listDriverTaskViewsForRead: vi.fn(() => [
        {
          taskId: "FWD-sup-001",
          orderId: "FWD-sup-001",
          orderDomain: "forwarded",
          localStatus: "broadcasted",
          allowedActions: ["accept", "reject", "start", "complete"],
          requiresManualFallback: false,
          requiresReauth: false,
          blockingReason: null,
        },
      ]),
      acceptForwardedOrder: vi.fn(async () => ({
        action: "accept",
        outcome: "accept_pending",
        driverMessage: "已送出接單，平台確認前請先不要出發。",
        taskView: {
          taskId: "FWD-sup-001",
          orderDomain: "forwarded",
          localStatus: "broadcasted",
          allowedActions: ["accept", "reject"],
          requiresManualFallback: false,
          requiresReauth: false,
          blockingReason: null,
        },
        managementCorrelationIds: {
          mirrorOrderId: "FWD-sup-001",
          reconciliationJobId: null,
        },
      })),
      rejectForwardedOrder: vi.fn(() => ({
        action: "reject",
        outcome: "rejected",
        driverMessage: "已婉拒這筆訂單。",
        taskView: null,
        managementCorrelationIds: {
          mirrorOrderId: "FWD-sup-001",
          reconciliationJobId: null,
        },
      })),
    };
    const controller = new ForwarderController(
      forwarderService as never,
      auditNotificationService,
      regulatoryRegistryService as never,
    );

    const listResponse = await controller.listDriverTaskViews(
      driverIdentity("driver-suppressed-001"),
      undefined,
      "req-sup-list-001",
    );

    expect(
      regulatoryRegistryService.prepareMatchingSuppressions,
    ).toHaveBeenCalledWith("driver-suppressed-001");
    expect(listResponse).toEqual({
      data: {
        items: [
          {
            taskId: "FWD-sup-001",
            orderId: "FWD-sup-001",
            orderDomain: "forwarded",
            localStatus: "broadcasted",
            allowedActions: ["accept", "reject", "start", "complete"],
            requiresManualFallback: false,
            requiresReauth: false,
            blockingReason: null,
            availableActions: [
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
            ],
            opsInstructions: [
              {
                instructionId: "inst:suppression:incident:INC-FWD-001",
                kind: "incident_hold",
                severity: "critical",
                title: "Incident matching hold active",
                message: "Active incident hold",
                driverId: "driver-suppressed-001",
                platformCode: null,
                effectiveAt: "2026-12-14T00:00:00.000Z",
                expiresAt: "2026-12-15T00:00:00.000Z",
                availableActions: [],
              },
            ],
          },
        ],
        refresh: {
          generatedAt: expect.any(String),
          staleAfterMs: 5000,
          dataFreshness: "fresh",
          source: "live",
        },
        opsInstructions: [
          {
            instructionId: "inst:suppression:incident:INC-FWD-001",
            kind: "incident_hold",
            severity: "critical",
            title: "Incident matching hold active",
            message: "Active incident hold",
            driverId: "driver-suppressed-001",
            platformCode: null,
            effectiveAt: "2026-12-14T00:00:00.000Z",
            expiresAt: "2026-12-15T00:00:00.000Z",
            availableActions: [],
          },
        ],
        matchingSuppressions: [activeSuppression],
      },
      meta: {
        requestId: "req-sup-list-001",
        timestamp: expect.any(String),
      },
    });

    await expect(
      controller.acceptForwardedOrder(
        "FWD-sup-001",
        driverIdentity("driver-suppressed-001"),
        {},
        "req-sup-accept-001",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(forwarderService.acceptForwardedOrder).not.toHaveBeenCalled();

    const rejectResponse = await controller.rejectForwardedOrder(
      "FWD-sup-001",
      driverIdentity("driver-suppressed-001"),
      { reason: "Blocked" },
      "req-sup-reject-001",
    );
    expect(rejectResponse).toEqual({
      data: {
        action: "reject",
        outcome: "rejected",
        driverMessage: "已婉拒這筆訂單。",
        taskView: null,
        managementCorrelationIds: {
          mirrorOrderId: "FWD-sup-001",
          reconciliationJobId: null,
        },
        actionReceipt: {
          actionId: "req-sup-reject-001",
          auditId: expect.any(String),
          status: "completed",
          resourceType: "forwarded_order",
          resourceId: "FWD-sup-001",
          message: "已婉拒這筆訂單。",
          requestId: "req-sup-reject-001",
          actorId: "driver-suppressed-001",
          actorType: "system",
          tenantId: null,
          actionName: "driver_reject_forwarded_order",
          createdAt: expect.any(String),
        },
      },
      meta: {
        requestId: "req-sup-reject-001",
        timestamp: expect.any(String),
      },
    });

    const recordedAuditIds = new Set(
      auditNotificationService
        .listAuditLogs()
        .map((entry) => entry.auditId),
    );
    expect(
      recordedAuditIds.has(rejectResponse.data.actionReceipt!.auditId),
    ).toBe(true);
  });

  it("blocks suppressed acceptForwardedOrder & relayDriverAccept before adapter.accept with real ForwarderService + SandboxAdapter, preserves reject and completed readback, and never fakes reject receipt on confirmed orders", async () => {
    const driverId = "drv-demo-001";
    const futureExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    let currentSuppressionRows: Array<Record<string, unknown>> = [];
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async (targetDriverId?: string) =>
        targetDriverId
          ? currentSuppressionRows.filter((row) => row.driver_id === targetDriverId)
          : currentSuppressionRows,
    };

    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      repoStub as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      FORWARDER_SANDBOX_FIXTURES.inboundOrder,
      "req-f2-ingest-1",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-f2-bcast-1",
    );

    const ingestedReject = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-reject`,
      },
      "req-f2-ingest-2",
    );
    await forwarderService.broadcastOrder(
      ingestedReject.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-f2-bcast-2",
    );

    // Driver becomes suppressed after broadcast
    currentSuppressionRows = [
      {
        source_incident_id: "INC-F2-001",
        driver_id: driverId,
        active: true,
        reason_code: "incident",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "INC-F2-001",
          driverId,
          active: true,
          reasonCode: "incident",
          expiresAt: futureExpiry,
          liftedAt: null,
          auditId: "11111111-1111-4111-8111-111111111111",
        },
      },
    ];

    const viewsEnvelope = await controller.listDriverTaskViews(
      driverIdentity(driverId),
      undefined,
      "req-f2-views-1",
    );
    const viewAccept = viewsEnvelope.data.items[0]?.availableActions?.find(
      (item) => item.action === "accept",
    );
    expect(viewAccept).toMatchObject({
      action: "accept",
      enabled: false,
      disabledReasonCode: "MATCHING_SUPPRESSED",
    });

    // Suppressed acceptForwardedOrder must fail BEFORE calling adapter.accept
    await expect(
      controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverId),
        {},
        "req-f2-suppressed-accept",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(adapterAcceptSpy).not.toHaveBeenCalled();

    // Suppressed relayDriverAccept must also fail BEFORE calling adapter.accept
    await expect(
      controller.relayDriverAccept(
        ingested.mirrorOrderId,
        { driverId },
        "req-f2-suppressed-relay",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(adapterAcceptSpy).not.toHaveBeenCalled();

    // Rejecting a broadcasted order remains allowed while suppressed
    const rejectedEnvelope = await controller.rejectForwardedOrder(
      ingestedReject.mirrorOrderId,
      driverIdentity(driverId),
      { reason: "Suppressed" },
      "req-f2-reject-allowed",
    );
    expect(rejectedEnvelope.data.outcome).toBe("rejected");
    expect(rejectedEnvelope.data.actionReceipt).toMatchObject({
      actionName: "driver_reject_forwarded_order",
      status: "completed",
    });

    // Lift suppression -> normal accept succeeds once -> sync confirmed_by_platform -> readback works, and rejectForwardedOrder on confirmed order NEVER emits a fake reject receipt/audit!
    currentSuppressionRows = [];
    const acceptedEnvelope = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      {},
      "req-f2-accept-ok",
    );
    expect(acceptedEnvelope.data.outcome).toBe("accept_pending");
    expect(acceptedEnvelope.data.actionReceipt).toMatchObject({
      actionName: "driver_accept_forwarded_order",
      status: "accepted",
    });
    expect(adapterAcceptSpy).toHaveBeenCalledTimes(1);

    await forwarderService.syncNativeStatus(ingested.mirrorOrderId, {
      nativeStatus: "confirmed_by_platform",
    });

    // Even if suppressed later, already-accepted order readback succeeds without calling adapter.accept again
    currentSuppressionRows = [
      {
        source_incident_id: "INC-F2-002",
        driver_id: driverId,
        active: true,
        reason_code: "incident",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:05:00.000Z",
        record: {},
      },
    ];
    const readbackAccept = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      {},
      "req-f2-accept-readback",
    );
    expect(readbackAccept.data.outcome).toBe("confirmed_by_platform");
    expect(adapterAcceptSpy).toHaveBeenCalledTimes(1);
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter((entry) => entry.requestId === "req-f2-accept-readback"),
    ).toEqual([]);

    // Finding 3: rejectForwardedOrder after confirmed_by_platform must NOT emit completed reject receipt or audit log
    const confirmedRejectResponse = await controller.rejectForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      { reason: "Too late" },
      "req-f3-false-reject",
    );
    expect(confirmedRejectResponse.data.outcome).toBe("confirmed_by_platform");
    expect(confirmedRejectResponse.data.actionReceipt).toBeUndefined();
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter((entry) => entry.requestId === "req-f3-false-reject"),
    ).toEqual([]);
  });

  it("blocks forwarded accept when matching suppression activates mid-read or on direct ForwarderService calls before adapter.accept (R7-A)", async () => {
    const driverId = "drv-demo-001";
    const futureExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    let currentSuppressionRows: Array<Record<string, unknown>> = [];
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async (targetDriverId?: string) =>
        targetDriverId
          ? currentSuppressionRows.filter((row) => row.driver_id === targetDriverId)
          : currentSuppressionRows,
    };

    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      repoStub as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r7a-mid`,
      },
      "req-r7a-fwd-ing",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r7a-fwd-bcast",
    );

    const suppressionRow = {
      source_incident_id: "INC-F2-001",
      driver_id: driverId,
      active: true,
      reason_code: "incident",
      expires_at: futureExpiry,
      lifted_at: null,
      updated_at: "2026-12-14T08:30:00.000Z",
      record: {
        sourceIncidentId: "INC-F2-001",
        driverId,
        active: true,
        reasonCode: "incident",
        expiresAt: futureExpiry,
        liftedAt: null,
        auditId: "11111111-1111-4111-8111-111111111111",
      },
    };

    // Suppression arrives right before getDriverTaskViewForRead returns
    const origGetViewForRead = forwarderService.getDriverTaskViewForRead.bind(
      forwarderService,
    );
    vi.spyOn(forwarderService, "getDriverTaskViewForRead").mockImplementationOnce(
      async (targetDriverId, targetTaskId) => {
        const view = await origGetViewForRead(targetDriverId, targetTaskId);
        currentSuppressionRows = [suppressionRow];
        await regulatoryRegistryService.prepareMatchingSuppressions(driverId);
        return view;
      },
    );

    await expect(
      controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverId),
        {},
        "req-r7a-fwd-ctrl-mid",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(adapterAcceptSpy).toHaveBeenCalledTimes(0);
    expect(
      forwarderService.getDriverTaskView(driverId, ingested.mirrorOrderId)
        .localStatus,
    ).toBe("broadcasted");

    // Direct service entry points must also re-verify before adapter.accept
    await expect(
      forwarderService.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverId,
        "req-r7a-fwd-svc-accept",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    await expect(
      forwarderService.relayDriverAccept(
        ingested.mirrorOrderId,
        { driverId },
        "req-r7a-fwd-svc-relay",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(adapterAcceptSpy).toHaveBeenCalledTimes(0);

    // Reject while suppressed remains allowed; lifted suppression restores normal accept
    currentSuppressionRows = [];
    const okResponse = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      {},
      "req-r7a-fwd-ok",
    );
    expect(okResponse.data.outcome).toBe("accept_pending");
    expect(adapterAcceptSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks acceptForwardedOrder, relayDriverAccept, and rejectForwardedOrder before side effects when view descriptors are disabled (e.g. authStatus=reauth_required) (R2-B)", async () => {
    const driverId = "drv-demo-001";
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async () => [],
    };
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      repoStub as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingestReauthBroadcastedOrder = async (suffix: string) => {
      const ingested = await forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-${suffix}`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            authStatus: "reauth_required",
          },
        },
        `req-r2b-ingest-${suffix}`,
      );
      await forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        `req-r2b-bcast-${suffix}`,
      );
      const taskView = await controller.getDriverTaskView(
        ingested.mirrorOrderId,
        driverIdentity(driverId),
        undefined,
        `req-r2b-view-${suffix}`,
      );
      expect(taskView.data.availableActions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: "accept",
            enabled: false,
            disabledReasonCode: "PLATFORM_REAUTH_REQUIRED",
          }),
          expect.objectContaining({
            action: "reject",
            enabled: false,
            disabledReasonCode: "PLATFORM_REAUTH_REQUIRED",
          }),
        ]),
      );
      expect(taskView.data.requiresReauth).toBe(true);
      expect(taskView.data.opsInstructions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "reauth_required",
            driverId,
            platformCode: "forwarder_sandbox",
            taskId: ingested.mirrorOrderId,
          }),
        ]),
      );
      const taskViewsList = await controller.listDriverTaskViews(
        driverIdentity(driverId),
        undefined,
        `req-r3d-list-${suffix}`,
      );
      expect(taskViewsList.data.opsInstructions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "reauth_required",
            taskId: ingested.mirrorOrderId,
            platformCode: "forwarder_sandbox",
          }),
        ]),
      );
      const listedItem = taskViewsList.data.items.find(
        (item) => item.taskId === ingested.mirrorOrderId,
      );
      expect(listedItem?.opsInstructions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "reauth_required",
            taskId: ingested.mirrorOrderId,
            platformCode: "forwarder_sandbox",
          }),
        ]),
      );
      return ingested.mirrorOrderId;
    };

    const acceptOrderId = await ingestReauthBroadcastedOrder("r2b-accept");
    const relayOrderId = await ingestReauthBroadcastedOrder("r2b-relay");
    const rejectOrderId = await ingestReauthBroadcastedOrder("r2b-reject");

    // 1. acceptForwardedOrder rejected before adapter.accept
    await expect(
      controller.acceptForwardedOrder(
        acceptOrderId,
        driverIdentity(driverId),
        {},
        "req-r2b-try-accept",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    expect(adapterAcceptSpy).not.toHaveBeenCalled();
    expect(forwarderService.getOrder(acceptOrderId).status).toBe("broadcasted");
    expect(forwarderService.getOrder(acceptOrderId).candidateDriverIds).toEqual([
      driverId,
    ]);

    // 2. relayDriverAccept rejected before adapter.accept
    await expect(
      controller.relayDriverAccept(
        relayOrderId,
        { driverId },
        "req-r2b-try-relay",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    expect(adapterAcceptSpy).not.toHaveBeenCalled();
    expect(forwarderService.getOrder(relayOrderId).status).toBe("broadcasted");

    // 3. rejectForwardedOrder rejected before removing candidate or emitting receipt/audit
    await expect(
      controller.rejectForwardedOrder(
        rejectOrderId,
        driverIdentity(driverId),
        { reason: "blocked by reauth" },
        "req-r2b-try-reject",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    expect(forwarderService.getOrder(rejectOrderId).status).toBe("broadcasted");
    expect(forwarderService.getOrder(rejectOrderId).candidateDriverIds).toEqual([
      driverId,
    ]);
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter((entry) => entry.requestId === "req-r2b-try-reject"),
    ).toEqual([]);
  });

  it("allows same-ID forwarded order re-dispatch after rejectForwardedOrder via broadcastOrder (R3-C)", async () => {
    const driverId = "drv-demo-001";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r3c-redispatch`,
      },
      "req-r3c-ingest",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r3c-bcast-1",
    );
    const rejected = await controller.rejectForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      { reason: "busy" },
      "req-r3c-reject",
    );
    expect(rejected.data.outcome).toBe("rejected");

    await controller.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r3c-bcast-2",
    );
    const view = await controller.getDriverTaskView(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      undefined,
      "req-r3c-view-2",
    );
    expect(view.data.localStatus).toBe("broadcasted");
    expect(view.data.availableActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "accept", enabled: true }),
        expect.objectContaining({ action: "reject", enabled: true }),
      ]),
    );
  });

  it("scopes platform-specific suppression (grab_taiwan) without blocking forwarder_sandbox accept or broadcast, while enforcing same-platform, serviceBucket, and global incident_hold (R4-G)", async () => {
    const driverId = "drv-demo-001";
    const futureExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    let currentSuppressionRows: Array<Record<string, unknown>> = [
      {
        source_incident_id: "EXT-GRAB-SUSP-1",
        driver_id: driverId,
        active: true,
        reason_code: "external_platform_suspension",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "EXT-GRAB-SUSP-1",
          driverId,
          active: true,
          reasonCode: "external_platform_suspension",
          platformCode: "grab_taiwan",
          reasonMessage: "Grab Taiwan temporary suspension",
          expiresAt: futureExpiry,
          liftedAt: null,
          auditId: "22222222-2222-4222-8222-222222222222",
        },
      },
    ];
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async (targetDriverId?: string) =>
        targetDriverId
          ? currentSuppressionRows.filter((row) => row.driver_id === targetDriverId)
          : currentSuppressionRows,
    };

    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      repoStub as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const grabAdapter = new SandboxAdapter();
    Object.defineProperty(grabAdapter, "platformCode", { value: "grab_taiwan" });
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter, grabAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    // 1. forwarder_sandbox order: broadcast + view accept.enabled=true + acceptForwardedOrder must ALL succeed under grab_taiwan suppression
    const sbxOrder1 = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-sbx-1`,
      },
      "req-r4g-ingest-1",
    );
    const sbxBroadcast1 = await controller.broadcastOrder(
      sbxOrder1.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r4g-bcast-1",
    );
    expect(sbxBroadcast1.data.candidateDriverIds).toEqual([driverId]);

    const viewsEnv = await controller.listDriverTaskViews(
      driverIdentity(driverId),
      undefined,
      "req-r4g-views-1",
    );
    const sbxView = viewsEnv.data.items.find(
      (item) => item.taskId === sbxOrder1.mirrorOrderId,
    );
    expect(
      sbxView?.availableActions?.find((item) => item.action === "accept"),
    ).toMatchObject({ action: "accept", enabled: true });

    const sbxAccepted = await controller.acceptForwardedOrder(
      sbxOrder1.mirrorOrderId,
      driverIdentity(driverId),
      {},
      "req-r4g-acc-sbx",
    );
    expect(sbxAccepted.data.outcome).not.toBe("rejected");

    // 2. Same-platform (grab_taiwan) control: broadcast blocked (NO_ELIGIBLE_FORWARDER_CANDIDATES) and pre-broadcasted view accept disabled + MATCHING_SUPPRESSED
    const grabOrder1 = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        platformCode: "grab_taiwan",
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-grab-1`,
      },
      "req-r4g-ingest-grab-1",
    );
    await expect(
      controller.broadcastOrder(
        grabOrder1.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r4g-bcast-grab-1",
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
    });

    // Broadcast grab order while clear, then re-apply grab_taiwan suppression -> accept is disabled & MATCHING_SUPPRESSED
    currentSuppressionRows = [];
    const grabOrder2 = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        platformCode: "grab_taiwan",
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-grab-2`,
      },
      "req-r4g-ingest-grab-2",
    );
    await controller.broadcastOrder(
      grabOrder2.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r4g-bcast-grab-2",
    );
    currentSuppressionRows = [
      {
        source_incident_id: "EXT-GRAB-SUSP-1",
        driver_id: driverId,
        active: true,
        reason_code: "external_platform_suspension",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "EXT-GRAB-SUSP-1",
          driverId,
          active: true,
          reasonCode: "external_platform_suspension",
          platformCode: "grab_taiwan",
          expiresAt: futureExpiry,
          liftedAt: null,
        },
      },
    ];
    const grabView = await controller.getDriverTaskView(
      grabOrder2.mirrorOrderId,
      driverIdentity(driverId),
      undefined,
      "req-r4g-view-grab-2",
    );
    expect(
      grabView.data.availableActions?.find((item) => item.action === "accept"),
    ).toMatchObject({
      action: "accept",
      enabled: false,
      disabledReasonCode: "MATCHING_SUPPRESSED",
    });
    await expect(
      controller.acceptForwardedOrder(
        grabOrder2.mirrorOrderId,
        driverIdentity(driverId),
        {},
        "req-r4g-acc-grab-2",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });

    // 3. Global incident_hold (platformCode: null) blocks forwarder_sandbox as well
    currentSuppressionRows = [
      {
        source_incident_id: "INC-GLOBAL-R4G",
        driver_id: driverId,
        active: true,
        reason_code: "incident",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "INC-GLOBAL-R4G",
          driverId,
          active: true,
          reasonCode: "incident",
          expiresAt: futureExpiry,
          liftedAt: null,
        },
      },
    ];
    const sbxOrder2 = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-sbx-2`,
      },
      "req-r4g-ingest-2",
    );
    await expect(
      controller.broadcastOrder(
        sbxOrder2.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r4g-bcast-2",
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
    });

    // 4. serviceBucket-scoped suppression via controller + service parity: blocks business_dispatch, allows standard_taxi
    currentSuppressionRows = [
      {
        source_incident_id: "EXT-BUCKET-CTL-1",
        driver_id: driverId,
        active: true,
        reason_code: "compliance_block",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "EXT-BUCKET-CTL-1",
          driverId,
          active: true,
          reasonCode: "compliance_block",
          serviceBucket: "business_dispatch",
          expiresAt: futureExpiry,
          liftedAt: null,
        },
      },
    ];
    const stdOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-std-1`,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
      },
      "req-r4g-ingest-std-1",
    );
    await expect(
      controller.broadcastOrder(
        stdOrder.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r4g-bcast-std-1",
      ),
    ).resolves.toMatchObject({
      data: { candidateDriverIds: [driverId] },
    });
    const stdView = await controller.getDriverTaskView(
      stdOrder.mirrorOrderId,
      driverIdentity(driverId),
      undefined,
      "req-r4g-view-std-1",
    );
    expect(stdView.data.orderSummary?.serviceBucket).toBe("standard_taxi");
    expect(
      stdView.data.availableActions?.find((item) => item.action === "accept"),
    ).toMatchObject({ action: "accept", enabled: true });

    const bizOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-biz-1`,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r4g-ingest-biz-1",
    );
    await expect(
      controller.broadcastOrder(
        bizOrder.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r4g-bcast-biz-1",
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
    });
  });

  it("exposes read-only terminal task views and opsInstructions on cancelled_by_platform / lost_race before acceptance, excludes active reject & unrelated drivers, and clears on re-dispatch (R4-F)", async () => {
    const candidateDriver = "drv-demo-001";
    const rejectingDriver = "drv-demo-004";
    const unrelatedDriver = "drv-unrelated-003";
    const nextDriver = "safety-op-001";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const cancelledOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4f-cancel`,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r4f-ingest-cancel",
    );
    await forwarderService.broadcastOrder(
      cancelledOrder.mirrorOrderId,
      { candidateDriverIds: [candidateDriver, rejectingDriver] },
      "req-r4f-bcast-cancel",
    );
    await controller.rejectForwardedOrder(
      cancelledOrder.mirrorOrderId,
      driverIdentity(rejectingDriver),
      { reason: "busy" },
      "req-r4f-reject-2",
    );
    await forwarderService.syncNativeStatus(
      cancelledOrder.mirrorOrderId,
      { nativeStatus: "cancelled_by_platform" },
      "req-r4f-sync-cancel",
    );

    const candList = await controller.listDriverTaskViews(
      driverIdentity(candidateDriver),
      undefined,
      "req-r4f-list-cand",
    );
    expect(candList.data.items).toEqual([
      expect.objectContaining({
        taskId: cancelledOrder.mirrorOrderId,
        localStatus: "cancelled_by_platform",
        driverActionState: "read_only",
        availableActions: [],
        opsInstructions: [
          expect.objectContaining({
            kind: "cancelled_by_platform",
            taskId: cancelledOrder.mirrorOrderId,
            availableActions: [],
          }),
        ],
      }),
    ]);
    expect(candList.data.opsInstructions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "cancelled_by_platform",
          taskId: cancelledOrder.mirrorOrderId,
          availableActions: [],
        }),
      ]),
    );

    const candDetail = await controller.getDriverTaskView(
      cancelledOrder.mirrorOrderId,
      driverIdentity(candidateDriver),
      undefined,
      "req-r4f-detail-cand",
    );
    expect(candDetail.data).toMatchObject({
      taskId: cancelledOrder.mirrorOrderId,
      localStatus: "cancelled_by_platform",
      driverActionState: "read_only",
      availableActions: [],
      opsInstructions: [
        expect.objectContaining({
          kind: "cancelled_by_platform",
          taskId: cancelledOrder.mirrorOrderId,
        }),
      ],
    });

    // Rejecting and unrelated drivers must not see the terminal offer
    for (const excluded of [rejectingDriver, unrelatedDriver]) {
      const excludedList = await controller.listDriverTaskViews(
        driverIdentity(excluded),
        undefined,
        `req-r4f-list-${excluded}`,
      );
      expect(excludedList.data.items).toEqual([]);
      expect(excludedList.data.opsInstructions).toEqual([]);
      await expect(
        controller.getDriverTaskView(
          cancelledOrder.mirrorOrderId,
          driverIdentity(excluded),
          undefined,
          `req-r4f-detail-${excluded}`,
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
    }

    // Attempting accept or reject on unaccepted terminal offer must stay blocked without side effects
    await expect(
      controller.acceptForwardedOrder(
        cancelledOrder.mirrorOrderId,
        driverIdentity(candidateDriver),
        {},
        "req-r4f-try-acc",
      ),
    ).rejects.toMatchObject({ status: 404, code: "DRIVER_TASK_VIEW_NOT_FOUND" });
    const tryRejectReadback = await controller.rejectForwardedOrder(
      cancelledOrder.mirrorOrderId,
      driverIdentity(candidateDriver),
      {},
      "req-r4f-try-rej",
    );
    expect(tryRejectReadback.data).toMatchObject({
      action: "reject",
      outcome: "cancelled_by_platform",
    });
    expect(tryRejectReadback.data.actionReceipt).toBeUndefined();
    expect(acceptSpy).not.toHaveBeenCalled();
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter((entry) => entry.requestId === "req-r4f-try-rej"),
    ).toEqual([]);

    // lost_race before acceptance also yields read-only terminal view & instruction
    const lostOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4f-lost`,
      },
      "req-r4f-ingest-lost",
    );
    await forwarderService.broadcastOrder(
      lostOrder.mirrorOrderId,
      { candidateDriverIds: [candidateDriver] },
      "req-r4f-bcast-lost",
    );
    await forwarderService.syncNativeStatus(
      lostOrder.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r4f-sync-lost",
    );
    const lostDetail = await controller.getDriverTaskView(
      lostOrder.mirrorOrderId,
      driverIdentity(candidateDriver),
      undefined,
      "req-r4f-detail-lost",
    );
    expect(lostDetail.data).toMatchObject({
      taskId: lostOrder.mirrorOrderId,
      localStatus: "lost_race",
      driverActionState: "read_only",
      availableActions: [],
      opsInstructions: [
        expect.objectContaining({
          kind: "lost_race",
          taskId: lostOrder.mirrorOrderId,
        }),
      ],
    });

    // Re-dispatching cancelledOrder to nextDriver clears candidateDriver's old terminal visibility
    await forwarderService.broadcastOrder(
      cancelledOrder.mirrorOrderId,
      { candidateDriverIds: [nextDriver] },
      "req-r4f-rebcast",
    );
    await expect(
      controller.getDriverTaskView(
        cancelledOrder.mirrorOrderId,
        driverIdentity(candidateDriver),
        undefined,
        "req-r4f-detail-after-rebcast",
      ),
    ).rejects.toMatchObject({
      status: 404,
      code: "DRIVER_TASK_VIEW_NOT_FOUND",
    });
  });

  it("coalesces concurrent same-driver acceptForwardedOrder calls to one adapter.accept & shared auditId, supports re-dispatch, recovery, and competing drivers (R5-G)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();

    let gateAccept: (() => void) | null = null;
    let acceptCalls = 0;
    let shouldFailAccept = false;
    const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
    vi.spyOn(sandboxAdapter, "accept").mockImplementation(async (input) => {
      acceptCalls += 1;
      if (gateAccept) {
        await new Promise<void>((resolve) => {
          const release = gateAccept;
          gateAccept = null;
          setTimeout(() => {
            release?.();
            resolve();
          }, 0);
        });
      }
      if (shouldFailAccept) {
        throw new Error("Simulated transient adapter failure");
      }
      return origAccept(input);
    });

    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r5g-conc`,
      },
      "req-r5g-ingest",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r5g-bcast-1",
    );

    // 1) Concurrent same-driver acceptForwardedOrder -> 1 adapter.accept, identical auditId, 1 audit entry
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const origSpy = vi.mocked(sandboxAdapter.accept);
    let acceptEntered!: () => void;
    const acceptEnteredPromise = new Promise<void>((resolve) => {
      acceptEntered = resolve;
    });
    origSpy.mockImplementationOnce(async (input) => {
      acceptCalls += 1;
      acceptEntered();
      await firstGate;
      return origAccept(input);
    });

    const p1 = controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-conc-1",
    );
    await acceptEnteredPromise;
    const p2 = controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-conc-2",
    );
    releaseFirst();
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(acceptCalls).toBe(1);
    expect(res1.data.outcome).toBe("accept_pending");
    expect(res2.data.outcome).toBe("accept_pending");
    expect(res1.data.actionReceipt?.auditId).toBeTruthy();
    expect(res2.data.actionReceipt?.auditId).toBe(
      res1.data.actionReceipt?.auditId,
    );
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.resourceId === ingested.mirrorOrderId &&
            entry.actionName === "relay_driver_accept",
        ),
    ).toHaveLength(1);

    // 2) Re-dispatch same order -> accepts again with a fresh auditId
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r5g-bcast-2",
    );
    const reDispatchedRes = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-reaccept",
    );
    expect(acceptCalls).toBe(2);
    expect(reDispatchedRes.data.outcome).toBe("accept_pending");
    expect(reDispatchedRes.data.actionReceipt?.auditId).not.toBe(
      res1.data.actionReceipt?.auditId,
    );

    // 3) Failure recovery -> failed attempt clears in-flight entry; re-broadcast + retry succeeds
    const failOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r5g-rec`,
      },
      "req-r5g-ingest-rec",
    );
    await forwarderService.broadcastOrder(
      failOrder.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r5g-bcast-rec-1",
    );
    shouldFailAccept = true;
    const failedOutcome = await controller.acceptForwardedOrder(
      failOrder.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-rec-fail",
    );
    expect(failedOutcome.data.outcome).toBe("sync_failed");
    shouldFailAccept = false;
    await forwarderService.broadcastOrder(
      failOrder.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r5g-bcast-rec-2",
    );
    const recoveredOutcome = await controller.acceptForwardedOrder(
      failOrder.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-rec-ok",
    );
    expect(recoveredOutcome.data.outcome).toBe("accept_pending");
    expect(recoveredOutcome.data.actionReceipt?.auditId).toBeTruthy();

    // 4) Competing drivers A and B do not coalesce into each other; loser gets 404 without overwriting winner
    const raceOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r5g-race`,
      },
      "req-r5g-ingest-race",
    );
    await forwarderService.broadcastOrder(
      raceOrder.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r5g-bcast-race",
    );
    let releaseRaceA!: () => void;
    const raceAGate = new Promise<void>((resolve) => {
      releaseRaceA = resolve;
    });
    let raceAEntered!: () => void;
    const raceAEnteredPromise = new Promise<void>((resolve) => {
      raceAEntered = resolve;
    });
    origSpy.mockImplementationOnce(async (input) => {
      acceptCalls += 1;
      raceAEntered();
      await raceAGate;
      return origAccept(input);
    });
    const winP = controller.acceptForwardedOrder(
      raceOrder.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-race-a",
    );
    await raceAEnteredPromise;
    const loseP = controller.acceptForwardedOrder(
      raceOrder.mirrorOrderId,
      driverIdentity(driverB),
      {},
      "req-r5g-race-b",
    );
    releaseRaceA();
    const [winSettled, loseSettled] = await Promise.allSettled([winP, loseP]);
    expect(winSettled.status).toBe("fulfilled");
    if (winSettled.status === "fulfilled") {
      expect(winSettled.value.data.outcome).toBe("accept_pending");
    }
    expect(loseSettled.status).toBe("rejected");
    if (loseSettled.status === "rejected") {
      expect(loseSettled.reason).toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
    }
    expect(
      forwarderService.getDriverTaskView(driverA, raceOrder.mirrorOrderId)
        .localStatus,
    ).toBe("accept_pending");
  });

  it("does not let stale in-flight accept success or failure mutate a re-broadcasted offer epoch (R6-B)", async () => {
    const driverA = "drv-demo-001";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");

    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    // Branch 1: stale adapter.accept resolves acknowledged after lost_race + re-broadcast
    const orderSuccess = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r6b-ok`,
      },
      "req-r6b-ing-1",
    );
    await forwarderService.broadcastOrder(
      orderSuccess.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r6b-bcast-1",
    );

    let entered1!: () => void;
    const entered1Promise = new Promise<void>((r) => {
      entered1 = r;
    });
    let release1!: () => void;
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });
    acceptSpy.mockImplementationOnce(async (input) => {
      entered1();
      await gate1;
      return origAccept(input);
    });

    const staleSuccessPromise = controller.acceptForwardedOrder(
      orderSuccess.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6b-stale-ok",
    );
    await entered1Promise;
    await forwarderService.syncNativeStatus(
      orderSuccess.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r6b-lost-1",
    );
    await forwarderService.broadcastOrder(
      orderSuccess.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r6b-rebcast-1",
    );
    release1();

    await expect(staleSuccessPromise).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    expect(
      forwarderService.getDriverTaskView(driverA, orderSuccess.mirrorOrderId)
        .localStatus,
    ).toBe("broadcasted");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderSuccess.mirrorOrderId,
        driverA,
      ),
    ).toBeNull();

    // New offer accepts normally
    const freshOk = await controller.acceptForwardedOrder(
      orderSuccess.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6b-fresh-ok",
    );
    expect(freshOk.data.outcome).toBe("accept_pending");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderSuccess.mirrorOrderId,
        driverA,
      ),
    ).toBe("req-r6b-fresh-ok");

    // Branch 2: stale adapter.accept throws after lost_race + re-broadcast
    const orderFail = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r6b-fail`,
      },
      "req-r6b-ing-2",
    );
    await forwarderService.broadcastOrder(
      orderFail.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r6b-bcast-2",
    );

    let entered2!: () => void;
    const entered2Promise = new Promise<void>((r) => {
      entered2 = r;
    });
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => {
      release2 = r;
    });
    acceptSpy.mockImplementationOnce(async () => {
      entered2();
      await gate2;
      throw new Error("Stale adapter failure");
    });

    const staleFailPromise = controller.acceptForwardedOrder(
      orderFail.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6b-stale-fail",
    );
    await entered2Promise;
    await forwarderService.syncNativeStatus(
      orderFail.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r6b-lost-2",
    );
    await forwarderService.broadcastOrder(
      orderFail.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r6b-rebcast-2",
    );
    release2();

    await expect(staleFailPromise).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    expect(
      forwarderService.getDriverTaskView(driverA, orderFail.mirrorOrderId)
        .localStatus,
    ).toBe("broadcasted");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderFail.mirrorOrderId,
        driverA,
      ),
    ).toBeNull();

    // New offer accepts normally after stale failure
    const freshAfterFail = await controller.acceptForwardedOrder(
      orderFail.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6b-fresh-after-fail",
    );
    expect(freshAfterFail.data.outcome).toBe("accept_pending");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderFail.mirrorOrderId,
        driverA,
      ),
    ).toBe("req-r6b-fresh-after-fail");
  });

  it("coalesces concurrent same-driver acceptForwardedOrder failures into one adapter.accept and one shared auditId, while isolating re-dispatch and competing drivers (R6-C)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
    let acceptCalls = 0;
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");

    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r6c-fail`,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r6c-ingest",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r6c-bcast-1",
    );

    let entered!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      entered = r;
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    acceptSpy.mockImplementationOnce(async () => {
      acceptCalls += 1;
      entered();
      await gate;
      throw new Error("Simulated concurrent adapter error");
    });

    const p1 = controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6c-conc-1",
    );
    await enteredPromise;
    const p2 = controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6c-conc-2",
    );
    await Promise.resolve();
    release();

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(acceptCalls).toBe(1);
    expect(res1.data.outcome).toBe("sync_failed");
    expect(res2.data.outcome).toBe("sync_failed");
    expect(res1.data.actionReceipt?.auditId).toBeTruthy();
    expect(res2.data.actionReceipt?.auditId).toBe(
      res1.data.actionReceipt?.auditId,
    );
    expect(res2.data.actionReceipt?.requestId).toBe(
      res1.data.actionReceipt?.requestId,
    );
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.resourceId === ingested.mirrorOrderId &&
            (entry.actionName === "mark_forwarder_sync_failed" ||
              entry.actionName === "driver_accept_forwarded_order"),
        ),
    ).toHaveLength(1);

    // Re-dispatch to driverA (failing again) gets a distinct auditId from the previous round
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r6c-bcast-redispatch",
    );
    acceptSpy.mockImplementationOnce(async () => {
      acceptCalls += 1;
      throw new Error("Second round adapter failure");
    });
    const reDispatchFailRes = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6c-redispatch-fail",
    );
    expect(acceptCalls).toBe(2);
    expect(reDispatchFailRes.data.outcome).toBe("sync_failed");
    expect(reDispatchFailRes.data.actionReceipt?.auditId).toBeTruthy();
    expect(reDispatchFailRes.data.actionReceipt?.auditId).not.toBe(
      res1.data.actionReceipt?.auditId,
    );

    // Re-dispatch to competing driverB gets an independent auditId
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverB] },
      "req-r6c-bcast-2",
    );
    acceptSpy.mockImplementationOnce(async (input) => {
      acceptCalls += 1;
      return origAccept(input);
    });
    const driverBRes = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverB),
      {},
      "req-r6c-driver-b",
    );
    expect(acceptCalls).toBe(3);
    expect(driverBRes.data.outcome).toBe("accept_pending");
    expect(driverBRes.data.actionReceipt?.auditId).not.toBe(
      res1.data.actionReceipt?.auditId,
    );
    expect(driverBRes.data.actionReceipt?.auditId).not.toBe(
      reDispatchFailRes.data.actionReceipt?.auditId,
    );
  });

  it("rejects stale accept 409 and never borrows the new round's requestId or auditId even after driver A accepts the re-broadcasted round (R7-B)", async () => {
    const driverA = "drv-demo-001";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");

    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    // Branch 1: stale adapter.accept succeeds AFTER driver A has already accepted the re-broadcasted round
    const orderSuccess = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r7b-ok`,
      },
      "req-r7b-ing-1",
    );
    await forwarderService.broadcastOrder(
      orderSuccess.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r7b-bcast-1",
    );

    let entered1!: () => void;
    const entered1Promise = new Promise<void>((r) => {
      entered1 = r;
    });
    let release1!: () => void;
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });
    acceptSpy.mockImplementationOnce(async (input) => {
      entered1();
      await gate1;
      return origAccept(input);
    });

    const staleSuccessPromise = controller.acceptForwardedOrder(
      orderSuccess.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r7b-stale-ok",
    );
    await entered1Promise;
    await forwarderService.syncNativeStatus(
      orderSuccess.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r7b-lost-1",
    );
    await forwarderService.broadcastOrder(
      orderSuccess.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r7b-rebcast-1",
    );

    // Driver A accepts the new round BEFORE the stale round finishes
    const newRoundOk = await controller.acceptForwardedOrder(
      orderSuccess.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r7-new-1",
    );
    expect(newRoundOk.data.outcome).toBe("accept_pending");
    expect(newRoundOk.data.actionReceipt?.actionId).toBe("req-r7-new-1");
    expect(newRoundOk.data.actionReceipt?.requestId).toBe("req-r7-new-1");

    release1();
    await expect(staleSuccessPromise).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    expect(
      forwarderService.getDriverTaskView(driverA, orderSuccess.mirrorOrderId)
        .localStatus,
    ).toBe("accept_pending");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderSuccess.mirrorOrderId,
        driverA,
      ),
    ).toBe("req-r7-new-1");

    // Branch 2: stale adapter.accept throws AFTER driver A has already accepted the re-broadcasted round
    const orderFail = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r7b-fail`,
      },
      "req-r7b-ing-2",
    );
    await forwarderService.broadcastOrder(
      orderFail.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r7b-bcast-2",
    );

    let entered2!: () => void;
    const entered2Promise = new Promise<void>((r) => {
      entered2 = r;
    });
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => {
      release2 = r;
    });
    acceptSpy.mockImplementationOnce(async () => {
      entered2();
      await gate2;
      throw new Error("Stale adapter failure after new accept");
    });

    const staleFailPromise = controller.acceptForwardedOrder(
      orderFail.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r7b-stale-fail",
    );
    await entered2Promise;
    await forwarderService.syncNativeStatus(
      orderFail.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r7b-lost-2",
    );
    await forwarderService.broadcastOrder(
      orderFail.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r7b-rebcast-2",
    );

    const newRoundFailAfter = await controller.acceptForwardedOrder(
      orderFail.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r7-new-2",
    );
    expect(newRoundFailAfter.data.outcome).toBe("accept_pending");
    expect(newRoundFailAfter.data.actionReceipt?.requestId).toBe(
      "req-r7-new-2",
    );

    release2();
    await expect(staleFailPromise).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    expect(
      forwarderService.getDriverTaskView(driverA, orderFail.mirrorOrderId)
        .localStatus,
    ).toBe("accept_pending");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderFail.mirrorOrderId,
        driverA,
      ),
    ).toBe("req-r7-new-2");

    // Branch 3: post-accept re-dispatch + new accept during controller loadMatchingSuppressions must not borrow round 2's receipt/auditId
    const orderPostAccept = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r7b-post`,
      },
      "req-r7b-ing-3",
    );
    await forwarderService.broadcastOrder(
      orderPostAccept.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r7b-bcast-3",
    );
    let round2AuditId: string | null = null;
    const origPrepare = regulatoryRegistryService.prepareMatchingSuppressions.bind(
      regulatoryRegistryService,
    );
    // Spy on prepareMatchingSuppressions during the post-accept read inside acceptForwardedOrder:
    // call 1 is inside assertDriverCanPerformForwardedAction, call 2 is inside acceptForwardedOrder post-accept
    const prepSpy = vi.spyOn(
      regulatoryRegistryService,
      "prepareMatchingSuppressions",
    );
    let prepCount = 0;
    prepSpy.mockImplementation(async (targetDriverId?: string) => {
      prepCount += 1;
      await origPrepare(targetDriverId);
      if (prepCount === 2) {
        await forwarderService.syncNativeStatus(
          orderPostAccept.mirrorOrderId,
          { nativeStatus: "lost_race" },
          "req-r7b-lost-3",
        );
        await forwarderService.broadcastOrder(
          orderPostAccept.mirrorOrderId,
          { candidateDriverIds: [driverA] },
          "req-r7b-rebcast-3",
        );
        const r2 = await forwarderService.acceptForwardedOrder(
          orderPostAccept.mirrorOrderId,
          driverA,
          "req-r7-post-round2",
        );
        expect(r2.outcome).toBe("accept_pending");
        round2AuditId =
          auditNotificationService
            .listAuditLogs()
            .find((entry) => entry.requestId === "req-r7-post-round2")
            ?.auditId ?? null;
      }
    });

    const round1Resp = await controller.acceptForwardedOrder(
      orderPostAccept.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r7-post-round1",
    );
    prepSpy.mockRestore();
    expect(round2AuditId).toBeTruthy();
    expect(round1Resp.data.actionReceipt?.actionId).toBe("req-r7-post-round1");
    expect(round1Resp.data.actionReceipt?.requestId).toBe(
      "req-r7-post-round1",
    );
    expect(round1Resp.data.actionReceipt?.auditId).not.toBe(round2AuditId);
  });

  it("pins offerEpoch before the first async controller read so stale accept, reject, and relay reject 409/404 with zero side effects (R8-A)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const makeHarness = async () => {
      type GateState = {
        entered: () => void;
        release: () => void;
        enteredPromise: Promise<void>;
        releasePromise: Promise<void>;
      };
      let activeGate: GateState | null = null;
      const repoStubTyped = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => {
          if (activeGate) {
            const g = activeGate;
            activeGate = null;
            g.entered();
            await g.releasePromise;
          }
          return [];
        },
      };
      const armGate = (): GateState => {
        let entered!: () => void;
        const enteredPromise = new Promise<void>((r) => {
          entered = r;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>((r) => {
          release = r;
        });
        activeGate = { entered, release, enteredPromise, releasePromise };
        return activeGate;
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStubTyped as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return {
        armGate,
        auditNotificationService,
        adapterAcceptSpy,
        forwarderService,
        controller,
      };
    };

    // 1) Same-driver re-broadcast ([driverA]) across acceptForwardedOrder / rejectForwardedOrder / relayDriverAccept
    for (const op of ["accept", "reject", "relay"] as const) {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8a-same-${op}`,
        },
        `req-r8a-ing-${op}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r8a-b1-${op}`,
      );

      const gate = h.armGate();
      const pending =
        op === "accept"
          ? h.controller.acceptForwardedOrder(
              ingested.mirrorOrderId,
              driverIdentity(driverA),
              {},
              `req-r8a-stale-${op}`,
            )
          : op === "reject"
            ? h.controller.rejectForwardedOrder(
                ingested.mirrorOrderId,
                driverIdentity(driverA),
                { reason: "too_far" },
                `req-r8a-stale-${op}`,
              )
            : h.controller.relayDriverAccept(
                ingested.mirrorOrderId,
                { driverId: driverA },
                `req-r8a-stale-${op}`,
              );
      await gate.enteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        `req-r8a-lost-${op}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r8a-b2-${op}`,
      );

      gate.release();
      await expect(pending).rejects.toMatchObject({
        status: 409,
        code: "FORWARDED_OFFER_SUPERSEDED",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
      expect(
        h.forwarderService.getDriverTaskView(driverA, ingested.mirrorOrderId)
          .localStatus,
      ).toBe("broadcasted");
      expect(
        h.forwarderService
          .listOrders()
          .find((o) => o.mirrorOrderId === ingested.mirrorOrderId)
          ?.candidateDriverIds,
      ).toEqual([driverA]);
      expect(
        h.auditNotificationService
          .listAuditLogs()
          .filter((entry) => entry.requestId === `req-r8a-stale-${op}`),
      ).toEqual([]);
    }

    // 2) Driver removed in re-broadcast ([driverB]) across all 3 controller calls -> 404 DRIVER_TASK_VIEW_NOT_FOUND
    for (const op of ["accept", "reject", "relay"] as const) {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8a-rem-${op}`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        `req-r8a-rem-ing-${op}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r8a-rem-b1-${op}`,
      );

      const gate = h.armGate();
      const pending =
        op === "accept"
          ? h.controller.acceptForwardedOrder(
              ingested.mirrorOrderId,
              driverIdentity(driverA),
              {},
              `req-r8a-rem-stale-${op}`,
            )
          : op === "reject"
            ? h.controller.rejectForwardedOrder(
                ingested.mirrorOrderId,
                driverIdentity(driverA),
                { reason: "too_far" },
                `req-r8a-rem-stale-${op}`,
              )
            : h.controller.relayDriverAccept(
                ingested.mirrorOrderId,
                { driverId: driverA },
                `req-r8a-rem-stale-${op}`,
              );
      await gate.enteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        `req-r8a-rem-lost-${op}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverB] },
        `req-r8a-rem-b2-${op}`,
      );

      gate.release();
      await expect(pending).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
      expect(
        h.forwarderService
          .listOrders()
          .find((o) => o.mirrorOrderId === ingested.mirrorOrderId)
          ?.candidateDriverIds,
      ).toEqual([driverB]);
    }

    // 3) Driver A already accepted round 2 before round-1 suppression read releases -> 409 FORWARDED_OFFER_SUPERSEDED, never borrows new-accept requestId
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8a-post-r2`,
        },
        "req-r8a-post-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r8a-post-b1",
      );

      const gate = h.armGate();
      const oldAcceptPromise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "old-accept",
      );
      await gate.enteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        "req-r8a-post-lost",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r8a-post-b2",
      );
      const newAcceptResp = await h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "new-accept",
      );
      expect(newAcceptResp.data.outcome).toBe("accept_pending");
      expect(newAcceptResp.data.actionReceipt?.requestId).toBe("new-accept");

      gate.release();
      await expect(oldAcceptPromise).rejects.toMatchObject({
        status: 409,
        code: "FORWARDED_OFFER_SUPERSEDED",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);
      expect(
        h.forwarderService.getCanonicalAcceptRequestId(
          ingested.mirrorOrderId,
          driverA,
        ),
      ).toBe("new-accept");
    }
  });

  it("re-verifies latest status, candidate list, and action descriptor after service suppression read so cancelled, rejected, competing-accept, and manual-fallback orders never invoke adapter.accept (R8-B)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const makeHarness = async () => {
      type GateState = {
        entered: () => void;
        release: () => void;
        enteredPromise: Promise<void>;
        releasePromise: Promise<void>;
      };
      let loadCount = 0;
      let gateOnCallIndex: number | null = null;
      let activeGate: GateState | null = null;
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => {
          loadCount += 1;
          if (gateOnCallIndex !== null && loadCount === gateOnCallIndex && activeGate) {
            const g = activeGate;
            gateOnCallIndex = null;
            activeGate = null;
            g.entered();
            await g.releasePromise;
          }
          return [];
        },
      };
      const armGateAtCall = (targetCall: number): GateState => {
        loadCount = 0;
        let entered!: () => void;
        const enteredPromise = new Promise<void>((r) => {
          entered = r;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>((r) => {
          release = r;
        });
        activeGate = { entered, release, enteredPromise, releasePromise };
        gateOnCallIndex = targetCall;
        return activeGate;
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStub as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return {
        armGateAtCall,
        adapterAcceptSpy,
        forwarderService,
        controller,
      };
    };

    // 1) syncNativeStatus(cancelled_by_platform) while paused on 2nd suppression read (inside relayDriverAccept)
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8b-cancel`,
        },
        "req-r8b-cancel-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r8b-cancel-bcast",
      );
      const gate = h.armGateAtCall(2);
      const acceptPromise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r8b-cancel-accept",
      );
      await gate.enteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "cancelled_by_platform" },
        "req-r8b-cancel-sync",
      );
      gate.release();
      await expect(acceptPromise).rejects.toMatchObject({
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
    }

    // 2) driverA rejectForwardedOrder succeeds while driverA's accept is paused on 2nd suppression read
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8b-reject`,
        },
        "req-r8b-reject-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r8b-reject-bcast",
      );
      const gate = h.armGateAtCall(2);
      const acceptPromise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r8b-reject-accept",
      );
      await gate.enteredPromise;

      const rejectResp = await h.controller.rejectForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        { reason: "declined" },
        "req-r8b-reject-cmd",
      );
      expect(rejectResp.data.outcome).toBe("rejected");
      gate.release();
      await expect(acceptPromise).rejects.toMatchObject({
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
    }

    // 3) Competing driverB accepts while driverA's accept is paused on 2nd suppression read -> 0 adapter calls for driverA
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8b-race`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r8b-race-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r8b-race-bcast",
      );
      const gate = h.armGateAtCall(2);
      const driverAAccept = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r8b-race-a",
      );
      await gate.enteredPromise;

      const driverBAccept = await h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverB),
        {},
        "req-r8b-race-b",
      );
      expect(driverBAccept.data.outcome).toBe("accept_pending");
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);

      gate.release();
      await expect(driverAAccept).rejects.toMatchObject({
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);
      expect(h.adapterAcceptSpy).toHaveBeenCalledWith(
        expect.objectContaining({ driverId: driverB }),
      );
    }

    // 4) engageManualFallback while paused on 2nd suppression read -> 403 ACTION_NOT_AUTHORIZED, 0 adapter calls
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8b-fb`,
        },
        "req-r8b-fb-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r8b-fb-bcast",
      );
      const gate = h.armGateAtCall(2);
      const acceptPromise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r8b-fb-accept",
      );
      await gate.enteredPromise;

      await h.forwarderService.engageManualFallback(
        ingested.mirrorOrderId,
        { reason: "ops_manual" },
        "req-r8b-fb-engage",
      );
      gate.release();
      await expect(acceptPromise).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
    }
  });

  it("isolates reject and accept audit/receipt records across drivers and offer epochs even when x-request-id collides, while preserving coalescing and readback (R9-A)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const makeHarness = async () => {
      type GateState = {
        entered: () => void;
        release: () => void;
        enteredPromise: Promise<void>;
        releasePromise: Promise<void>;
      };
      let loadCount = 0;
      let gateOnCallIndex: number | null = null;
      let activeGate: GateState | null = null;
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => {
          loadCount += 1;
          if (
            gateOnCallIndex !== null &&
            loadCount === gateOnCallIndex &&
            activeGate
          ) {
            const g = activeGate;
            gateOnCallIndex = null;
            activeGate = null;
            g.entered();
            await g.releasePromise;
          }
          return [];
        },
      };
      const armGateAtCall = (targetCall: number): GateState => {
        loadCount = 0;
        let entered!: () => void;
        const enteredPromise = new Promise<void>((r) => {
          entered = r;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>((r) => {
          release = r;
        });
        activeGate = { entered, release, enteredPromise, releasePromise };
        gateOnCallIndex = targetCall;
        return activeGate;
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStub as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return {
        armGateAtCall,
        auditNotificationService,
        adapterAcceptSpy,
        forwarderService,
        controller,
      };
    };

    // 1) Cross-driver reject with identical x-request-id
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9a-rej`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r9a-rej-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r9a-rej-bcast",
      );

      const gate = h.armGateAtCall(2);
      const rejectAPromise = h.controller.rejectForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        { reason: "too_far" },
        "req-r9a-shared-reject",
      );
      await gate.enteredPromise;

      const rejectBResp = await h.controller.rejectForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverB),
        { reason: "busy" },
        "req-r9a-shared-reject",
      );
      gate.release();
      const rejectAResp = await rejectAPromise;

      expect(rejectAResp.data.actionReceipt?.actorId).toBe(driverA);
      expect(rejectBResp.data.actionReceipt?.actorId).toBe(driverB);
      expect(rejectAResp.data.actionReceipt?.auditId).toBeTruthy();
      expect(rejectBResp.data.actionReceipt?.auditId).toBeTruthy();
      expect(rejectAResp.data.actionReceipt?.auditId).not.toBe(
        rejectBResp.data.actionReceipt?.auditId,
      );
      const rejectLogs = h.auditNotificationService
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.resourceId === ingested.mirrorOrderId &&
            entry.actionName === "reject_forwarded_order",
        );
      expect(rejectLogs).toHaveLength(2);
      expect(new Set(rejectLogs.map((entry) => entry.actorId))).toEqual(
        new Set([driverA, driverB]),
      );
    }

    // 2) Cross-epoch accept with identical x-request-id (re-broadcast to B, and re-broadcast to A)
    for (const round2Driver of [driverB, driverA] as const) {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9a-acc-${round2Driver}`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        `req-r9a-acc-ing-${round2Driver}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        `req-r9a-acc-b1-${round2Driver}`,
      );

      const gate = h.armGateAtCall(3);
      const acceptRound1Promise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r9a-shared-accept",
      );
      await gate.enteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        `req-r9a-acc-lost-${round2Driver}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [round2Driver] },
        `req-r9a-acc-b2-${round2Driver}`,
      );

      const acceptRound2Resp = await h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(round2Driver),
        {},
        "req-r9a-shared-accept",
      );
      gate.release();
      const acceptRound1Resp = await acceptRound1Promise;

      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(2);
      expect(acceptRound1Resp.data.actionReceipt?.actorId).toBe(driverA);
      expect(acceptRound2Resp.data.actionReceipt?.actorId).toBe(round2Driver);
      expect(acceptRound1Resp.data.actionReceipt?.auditId).toBeTruthy();
      expect(acceptRound2Resp.data.actionReceipt?.auditId).toBeTruthy();
      expect(acceptRound1Resp.data.actionReceipt?.auditId).not.toBe(
        acceptRound2Resp.data.actionReceipt?.auditId,
      );
      const acceptLogs = h.auditNotificationService
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.resourceId === ingested.mirrorOrderId &&
            entry.actionName === "relay_driver_accept",
        );
      expect(acceptLogs).toHaveLength(2);
      expect(new Set(acceptLogs.map((entry) => entry.auditId)).size).toBe(2);
    }

    // 3) Same-driver same-epoch idempotent readback still returns original accept auditId even after re-read
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9a-readback`,
        },
        "req-r9a-rb-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r9a-rb-b1",
      );
      const firstAccept = await h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r9a-rb-first",
      );
      const readbackAccept = await h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r9a-rb-retry",
      );
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);
      expect(readbackAccept.data.actionReceipt?.auditId).toBe(
        firstAccept.data.actionReceipt?.auditId,
      );
      expect(readbackAccept.data.actionReceipt?.requestId).toBe(
        "req-r9a-rb-first",
      );
    }
  });

  it("blocks rejectForwardedOrder with 403 when manual fallback engages mid-read, preserves manual fallback across in-flight adapter.accept success/failure until native sync, and never fabricates deadlineAt/expiresAt (R9-B)", async () => {
    const driverA = "drv-demo-001";
    const makeHarness = async () => {
      type GateState = {
        entered: () => void;
        release: () => void;
        enteredPromise: Promise<void>;
        releasePromise: Promise<void>;
      };
      let loadCount = 0;
      let gateOnCallIndex: number | null = null;
      let activeGate: GateState | null = null;
      let activeSuppressions: Array<Record<string, unknown>> = [];
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => {
          loadCount += 1;
          if (
            gateOnCallIndex !== null &&
            loadCount === gateOnCallIndex &&
            activeGate
          ) {
            const g = activeGate;
            gateOnCallIndex = null;
            activeGate = null;
            g.entered();
            await g.releasePromise;
          }
          return activeSuppressions;
        },
      };
      const armGateAtCall = (targetCall: number): GateState => {
        loadCount = 0;
        let entered!: () => void;
        const enteredPromise = new Promise<void>((r) => {
          entered = r;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>((r) => {
          release = r;
        });
        activeGate = { entered, release, enteredPromise, releasePromise };
        gateOnCallIndex = targetCall;
        return activeGate;
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStub as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
      const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return {
        armGateAtCall,
        setSuppressions: (rows: Array<Record<string, unknown>>) => {
          activeSuppressions = rows;
        },
        sandboxAdapter,
        origAccept,
        acceptSpy,
        forwarderService,
        controller,
      };
    };

    // 1) Mid-read engageManualFallback blocks rejectForwardedOrder inside service lock (403 ACTION_NOT_AUTHORIZED), while pure suppression still allows reject
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9b-rej`,
        },
        "req-r9b-rej-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r9b-rej-b1",
      );

      const gate = h.armGateAtCall(1);
      const rejectPromise = h.controller.rejectForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        { reason: "too_far" },
        "req-r9b-rej-stale",
      );
      await gate.enteredPromise;

      await h.forwarderService.engageManualFallback(
        ingested.mirrorOrderId,
        { reason: "ops_takeover", requestedBy: "ops-r9b-1" },
        "req-r9b-rej-fb",
      );

      const viewsWhilePaused = await h.controller.listDriverTaskViews(
        driverIdentity(driverA),
        undefined,
        "req-r9b-views-1",
      );
      const viewItem = viewsWhilePaused.data.items.find(
        (item) => item.taskId === ingested.mirrorOrderId,
      );
      expect(viewItem?.deadlineAt).toBeNull();
      expect(
        viewItem?.availableActions?.find((a) => a.action === "reject"),
      ).toMatchObject({
        action: "reject",
        enabled: false,
        disabledReasonCode: "MANUAL_FALLBACK_PENDING",
      });
      const fbInst = viewsWhilePaused.data.opsInstructions.find(
        (inst) =>
          inst.taskId === ingested.mirrorOrderId &&
          inst.kind === "manual_fallback_pending",
      );
      expect(fbInst).toBeDefined();
      expect(fbInst?.expiresAt).toBeUndefined();

      gate.release();
      await expect(rejectPromise).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(
        h.forwarderService
          .listOrders()
          .find((o) => o.mirrorOrderId === ingested.mirrorOrderId)
          ?.candidateDriverIds,
      ).toEqual([driverA]);

      // Pure suppression (no manual fallback) still permits rejectForwardedOrder
      const supOrder = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9b-sup-rej`,
        },
        "req-r9b-sup-ing",
      );
      await h.forwarderService.broadcastOrder(
        supOrder.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r9b-sup-b1",
      );
      h.setSuppressions([
        {
          suppressionId: "sup-r9b-1",
          driverId: driverA,
          status: "active",
          reason: "incident_hold",
          reasonMessage: "Active incident hold",
          platformCode: "drts",
          serviceBucket: "standard_taxi",
          effectiveStart: "2026-01-01T00:00:00.000Z",
          effectiveEnd: null,
          auditId: "aud-sup-r9b-1",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ]);
      const supReject = await h.controller.rejectForwardedOrder(
        supOrder.mirrorOrderId,
        driverIdentity(driverA),
        { reason: "suppressed_decline" },
        "req-r9b-sup-rej",
      );
      expect(supReject.data.outcome).toBe("rejected");
    }

    // 2) Delayed SandboxAdapter.accept (success AND failure) during engageManualFallback preserves manualFallback + queued reconciliationJob until syncNativeStatus resolves
    for (const branch of ["success", "failure"] as const) {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9b-${branch}`,
        },
        `req-r9b-${branch}-ing`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r9b-${branch}-b1`,
      );

      let adapterEntered!: () => void;
      const adapterEnteredPromise = new Promise<void>((r) => {
        adapterEntered = r;
      });
      let adapterRelease!: () => void;
      const adapterGate = new Promise<void>((r) => {
        adapterRelease = r;
      });
      h.acceptSpy.mockImplementationOnce(async (input) => {
        adapterEntered();
        await adapterGate;
        if (branch === "failure") {
          throw new Error("Simulated slow adapter failure during fallback");
        }
        return h.origAccept(input);
      });

      const acceptPromise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        `req-r9b-${branch}-acc`,
      );
      await adapterEnteredPromise;

      const engaged = await h.forwarderService.engageManualFallback(
        ingested.mirrorOrderId,
        {
          reason: `ops_takeover_${branch}`,
          requestedBy: `ops-${branch}`,
          notes: `manual-note-${branch}`,
        },
        `req-r9b-${branch}-fb`,
      );
      const expectedJobId = engaged.reconciliationJob?.reconciliationJobId;
      expect(expectedJobId).toBeTruthy();

      adapterRelease();
      const acceptResp = await acceptPromise;
      expect(acceptResp.data.outcome).toBe(
        branch === "success" ? "accept_pending" : "sync_failed",
      );

      const storedAfterAccept = h.forwarderService
        .listOrders()
        .find((o) => o.mirrorOrderId === ingested.mirrorOrderId);
      expect(storedAfterAccept?.manualFallback.required).toBe(true);
      expect(storedAfterAccept?.manualFallback.requestedBy).toBe(
        `ops-${branch}`,
      );
      expect(storedAfterAccept?.manualFallback.notes).toBe(
        `manual-note-${branch}`,
      );
      expect(storedAfterAccept?.reconciliationJob?.status).toBe("queued");
      if (branch === "failure") {
        expect(storedAfterAccept?.reconciliationJob?.reconciliationJobId).toBe(
          expectedJobId,
        );
        expect(storedAfterAccept?.reconciliationJob?.reason).toBe(
          "manual_fallback",
        );
      }

      const viewsAfterAccept = await h.controller.listDriverTaskViews(
        driverIdentity(driverA),
        undefined,
        `req-r9b-${branch}-v1`,
      );
      const afterItem = viewsAfterAccept.data.items.find(
        (item) => item.taskId === ingested.mirrorOrderId,
      );
      expect(afterItem?.requiresManualFallback).toBe(true);
      expect(afterItem?.deadlineAt).toBeNull();
      const afterInst = viewsAfterAccept.data.opsInstructions.find(
        (inst) =>
          inst.taskId === ingested.mirrorOrderId &&
          inst.kind === "manual_fallback_pending",
      );
      expect(afterInst).toBeDefined();
      expect(afterInst?.expiresAt).toBeUndefined();

      // Normal syncNativeStatus clears manualFallback + queued reconciliationJob + instructions
      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "confirmed_by_platform" },
        `req-r9b-${branch}-sync`,
      );
      const storedAfterSync = h.forwarderService
        .listOrders()
        .find((o) => o.mirrorOrderId === ingested.mirrorOrderId);
      expect(storedAfterSync?.manualFallback.required).toBe(false);
      expect(storedAfterSync?.reconciliationJob?.status).toBe("completed");
      const viewsAfterSync = await h.controller.listDriverTaskViews(
        driverIdentity(driverA),
        undefined,
        `req-r9b-${branch}-v2`,
      );
      expect(
        viewsAfterSync.data.opsInstructions.some(
          (inst) =>
            inst.taskId === ingested.mirrorOrderId &&
            (inst.kind === "manual_fallback_pending" ||
              inst.kind === "sync_failed"),
        ),
      ).toBe(false);
    }
  });
});
