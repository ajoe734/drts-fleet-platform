import { describe, expect, it, vi } from "vitest";

import type { DriverMatchingSuppression } from "@drts/contracts";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { ForwarderController } from "../../src/modules/forwarder/forwarder.controller";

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

    const acceptResponse = await controller.acceptForwardedOrder(
      "FWD-sup-001",
      driverIdentity("driver-suppressed-001"),
      {},
      "req-sup-accept-001",
    );
    expect(acceptResponse).toEqual({
      data: {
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
        managementCorrelationIds: {
          mirrorOrderId: "FWD-sup-001",
          reconciliationJobId: null,
        },
        actionReceipt: {
          actionId: "req-sup-accept-001",
          auditId: expect.any(String),
          status: "accepted",
          resourceType: "forwarded_order",
          resourceId: "FWD-sup-001",
          message: "已送出接單，平台確認前請先不要出發。",
          requestId: "req-sup-accept-001",
          actorId: "driver-suppressed-001",
          actorType: "system",
          tenantId: null,
          actionName: "driver_accept_forwarded_order",
          createdAt: expect.any(String),
        },
      },
      meta: {
        requestId: "req-sup-accept-001",
        timestamp: expect.any(String),
      },
    });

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
      recordedAuditIds.has(acceptResponse.data.actionReceipt!.auditId),
    ).toBe(true);
    expect(
      recordedAuditIds.has(rejectResponse.data.actionReceipt!.auditId),
    ).toBe(true);
  });
});
