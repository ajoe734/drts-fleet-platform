import { describe, expect, it, vi } from "vitest";

import type {
  ForwardedOrderAcceptRelayClaim,
  ForwardedOrderRecord,
} from "@drts/contracts";

import type { PersistForwarderChanges } from "../../src/modules/forwarder/forwarder.repository";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { ForwarderController } from "../../src/modules/forwarder/forwarder.controller";
import { ForwarderService } from "../../src/modules/forwarder/forwarder.service";
import {
  GRAB_TAIWAN_PLATFORM_CODE,
  GrabTaiwanAdapter,
} from "../../src/modules/forwarder/grab-taiwan.adapter";
import type { ForwarderAdapterInterface } from "../../src/modules/forwarder/forwarder-adapter.interface";
import {
  FORWARDER_SANDBOX_FIXTURES,
  FORWARDER_SANDBOX_PLATFORM_CODE,
} from "../../src/modules/forwarder/sandbox.fixtures";
import { SandboxAdapter } from "../../src/modules/forwarder/sandbox.adapter";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { VehicleEligibilityService } from "../../src/modules/vehicle-eligibility/vehicle-eligibility.service";

const DEFAULT_VEHICLE_LICENSE_TYPES: Record<string, string> = {
  "veh-demo-001": "multi_purpose_taxi",
  "veh-demo-002": "taxi",
  "veh-demo-003": "taxi",
  "veh-demo-004": "business_vehicle",
  "veh-av-demo-001": "business_vehicle",
};

function createAdapter(
  overrides: Partial<ForwarderAdapterInterface> = {},
): ForwarderAdapterInterface {
  return {
    platformCode: GRAB_TAIWAN_PLATFORM_CODE,
    capabilitySummary: {
      mode: "hybrid",
      productionStatus: "production_ready",
      supportsInboundWebhook: true,
      supportsOutboundActions: true,
      supportedWebhookEvents: ["forwarder.order.received"],
      notes: [],
    },
    accept: vi.fn(async ({ externalOrderId }) => ({
      acknowledged: true,
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId,
      detail: "accept_ok",
    })),
    reject: vi.fn(async ({ externalOrderId }) => ({
      acknowledged: true,
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId,
      detail: "reject_ok",
    })),
    complete: vi.fn(async ({ externalOrderId }) => ({
      acknowledged: true,
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId,
      detail: "complete_ok",
    })),
    heartbeat: vi.fn(async () => ({
      acknowledged: true,
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      checkedAt: new Date().toISOString(),
    })),
    fetchEarnings: vi.fn(async () => ({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      currency: "TWD",
      totalAmount: 0,
      asOf: new Date().toISOString(),
    })),
    verifyWebhook: vi.fn(async () => ({
      accepted: true,
      credentialStatus: "valid",
      authStatus: "authenticated",
      webhookStatus: "healthy",
    })),
    getHealthSnapshot: vi.fn(async () => ({
      status: "healthy",
      reason: "none",
      credentialStatus: "valid",
      authStatus: "authenticated",
      webhookStatus: "healthy",
      rateLimitStatus: "ok",
      checkedAt: new Date().toISOString(),
    })),
    ...overrides,
  };
}

function createOwnedMobilityServiceMock() {
  return {
    cancelForwarderTasks: vi.fn(() => []),
    registerForwarderSource: vi.fn(),
    listDriverTasks: vi.fn(() => []),
    listOrders: vi.fn(() => []),
  };
}

function createForwarderRepositoryMock() {
  return {
    loadState: vi.fn(async () => ({
      forwardedOrders: [],
      adapterHealth: [],
    })),
    persistChanges: vi
      .fn<(changes: PersistForwarderChanges) => Promise<void>>()
      .mockResolvedValue(undefined),
    findOrderByIdentity: vi.fn(
      async (): Promise<ForwardedOrderRecord | null> => null,
    ),
    reportPersistenceFailure: vi.fn(),
  };
}

function createService(options?: {
  auditService?: AuditNotificationService;
  adapter?: ForwarderAdapterInterface;
  eligibleDriverIds?: string[];
  eligibleCandidatesResolver?: (serviceBucket: string) => Array<{
    driverId: string;
    vehicleId: string;
    etaMinutes: number;
    operatingArea: string;
    serviceBuckets: string[];
    currentLocation?: null;
  }>;
  ownedMobilityService?: ReturnType<typeof createOwnedMobilityServiceMock>;
  forwarderRepository?: ReturnType<typeof createForwarderRepositoryMock>;
  enableVehicleEligibility?: boolean;
}) {
  const eligibleDriverIds = options?.eligibleDriverIds ?? [];
  const regulatoryRegistryService = {
    getEligibleCandidates: vi.fn(
      (serviceBucket: string) =>
        options?.eligibleCandidatesResolver?.(serviceBucket) ??
        eligibleDriverIds.map((driverId) => ({
          driverId,
          vehicleId: "veh-demo-001",
          etaMinutes: 5,
          operatingArea: "default",
          serviceBuckets: [serviceBucket],
          currentLocation: null,
        })),
    ),
    getVehicleLicenseType: vi.fn(
      (vehicleId: string) => DEFAULT_VEHICLE_LICENSE_TYPES[vehicleId] ?? null,
    ),
  };
  const auditNotificationService = options?.auditService ?? {
    recordAuditLog: vi.fn(),
  };
  const adapter = options?.adapter ?? createAdapter();
  const ownedMobilityService = options?.ownedMobilityService;
  const forwarderRepository = options?.forwarderRepository;
  const vehicleEligibilityService = options?.enableVehicleEligibility
    ? new VehicleEligibilityService(regulatoryRegistryService as never)
    : undefined;

  const service = new ForwarderService(
    regulatoryRegistryService as never,
    auditNotificationService as never,
    [adapter],
    forwarderRepository as never,
    ownedMobilityService as never,
    vehicleEligibilityService,
  );

  return {
    service,
    adapter,
    auditNotificationService,
    forwarderRepository,
    ownedMobilityService,
    regulatoryRegistryService,
  };
}

describe("ForwarderService", () => {
  it("seeds registered adapter health on module init", async () => {
    const { service } = createService();

    await service.onModuleInit();

    expect(service.listAdapterHealth()).toEqual([
      expect.objectContaining({
        platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        status: "healthy",
        reason: "none",
        credentialStatus: "valid",
        authStatus: "authenticated",
        webhookStatus: "healthy",
        rateLimitStatus: "ok",
        lastError: null,
      }),
    ]);
  });

  it("labels the checked-in Grab Taiwan adapter as needing configuration on module init", async () => {
    const regulatoryRegistryService = {
      getEligibleCandidates: vi.fn(() => []),
    };
    const auditNotificationService = {
      recordAuditLog: vi.fn(),
    };
    const service = new ForwarderService(
      regulatoryRegistryService as never,
      auditNotificationService as never,
      [new GrabTaiwanAdapter()],
    );

    await service.onModuleInit();

    expect(service.listAdapterHealth()).toEqual([
      expect.objectContaining({
        platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        status: "degraded",
        reason: "credential",
        credentialStatus: "not_configured",
        authStatus: "unknown",
        webhookStatus: "not_configured",
        rateLimitStatus: "unknown",
        capabilitySummary: expect.objectContaining({
          productionStatus: "configuration_required",
        }),
      }),
    ]);
  });

  it("labels the sandbox adapter as a non-production stub on module init", async () => {
    const regulatoryRegistryService = {
      getEligibleCandidates: vi.fn(() => []),
    };
    const auditNotificationService = {
      recordAuditLog: vi.fn(),
    };
    const service = new ForwarderService(
      regulatoryRegistryService as never,
      auditNotificationService as never,
      [new SandboxAdapter()],
    );

    await service.onModuleInit();

    expect(service.listAdapterHealth()).toEqual([
      expect.objectContaining({
        platformCode: FORWARDER_SANDBOX_PLATFORM_CODE,
        status: "healthy",
        reason: "stub",
        credentialStatus: "stub",
        authStatus: "stub",
        webhookStatus: "stub",
        rateLimitStatus: "stub",
        capabilitySummary: expect.objectContaining({
          productionStatus: "stub",
          notes: expect.arrayContaining([
            expect.stringContaining("Non-production only"),
          ]),
        }),
      }),
    ]);
  });

  it("re-registers persisted forwarded orders with owned-mobility on module init", async () => {
    const ownedMobilityService = createOwnedMobilityServiceMock();
    const forwarderRepository = createForwarderRepositoryMock();
    forwarderRepository.loadState.mockResolvedValue({
      forwardedOrders: [
        {
          mirrorOrderId: "FWD-persisted-001",
          platformCode: GRAB_TAIWAN_PLATFORM_CODE,
          externalOrderId: "grab-order-persisted-001",
          orderDomain: "forwarded",
          dispatchSemantics: "forwarder_broadcast",
          status: "received",
          candidateDriverIds: [],
          acceptedDriverId: null,
          lastNativeStatus: null,
          payload: { serviceBucket: "standard_taxi" },
          authoritativeSnapshot: {
            platformCode: GRAB_TAIWAN_PLATFORM_CODE,
            externalOrderId: "grab-order-persisted-001",
            nativeStatus: "received",
            serviceBucket: "standard_taxi",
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
          createdAt: "2026-04-30T09:00:00.000Z",
          updatedAt: "2026-04-30T09:00:00.000Z",
        },
      ],
      adapterHealth: [],
    });
    const { service } = createService({
      ownedMobilityService,
      forwarderRepository,
    });

    await service.onModuleInit();

    expect(ownedMobilityService.registerForwarderSource).toHaveBeenCalledWith(
      "FWD-persisted-001",
      GRAB_TAIWAN_PLATFORM_CODE,
    );
  });

  it("ingests Grab Taiwan webhooks through the generic forwarder flow", async () => {
    const { service, auditNotificationService } = createService();

    const record = await service.ingestGrabTaiwanWebhook(
      {
        orderId: "grab-order-001",
        passengerName: "Rider One",
      },
      {
        "x-grab-signature": "stub-signature",
      },
      "req-grab-001",
    );

    expect(record).toMatchObject({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-001",
      status: "received",
    });
    expect(service.hasAdapter(GRAB_TAIWAN_PLATFORM_CODE)).toBe(true);
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        moduleName: "forwarder",
        actionName: "ingest_external_order",
      }),
    );
  });

  it("rejects Grab Taiwan webhooks when adapter verification fails", async () => {
    const adapter = createAdapter({
      verifyWebhook: vi.fn(async () => ({
        accepted: false,
        detail: "invalid signature",
        webhookStatus: "failing",
      })),
    });
    const { service } = createService({ adapter });

    await expect(
      service.ingestGrabTaiwanWebhook(
        {
          orderId: "grab-order-invalid-001",
        },
        {
          "x-grab-signature": "bad-signature",
        },
        "req-grab-invalid-001",
      ),
    ).rejects.toMatchObject({
      response: {
        error: {
          code: "FORWARDER_WEBHOOK_VERIFICATION_FAILED",
        },
      },
    });
    expect(service.listOrders()).toEqual([]);
    expect(service.listAdapterHealth()).toEqual([
      expect.objectContaining({
        platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        status: "degraded",
        reason: "webhook",
        webhookStatus: "failing",
        lastError: "invalid signature",
      }),
    ]);
  });

  it("keeps inbound ingestion idempotent by platform and external order id", async () => {
    const { service } = createService();

    const first = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-idempotent-001",
      payload: { passengerName: "First payload" },
    });
    const second = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-idempotent-001",
      payload: { passengerName: "Second payload should not duplicate" },
    });

    expect(second.mirrorOrderId).toBe(first.mirrorOrderId);
    expect(service.listOrders()).toHaveLength(1);
    expect(service.listOrders()[0]).toMatchObject({
      mirrorOrderId: first.mirrorOrderId,
      externalOrderId: "grab-order-idempotent-001",
    });
  });

  it("relays driver accept through the platform adapter and keeps the order pending confirmation", async () => {
    const adapter = createAdapter();
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-accept-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-001"],
    });

    const relay = await service.relayDriverAccept(order.mirrorOrderId, {
      driverId: "driver-001",
    });

    expect(relay).toEqual({
      status: "accept_pending",
      acceptedDriverId: "driver-001",
    });
    expect(adapter.accept).toHaveBeenCalledWith(
      expect.objectContaining({
        externalOrderId: "grab-order-accept-001",
        driverId: "driver-001",
        payload: expect.objectContaining({
          mirrorOrderId: order.mirrorOrderId,
          platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        }),
      }),
    );
    expect(service.listOrders()).toEqual([
      expect.objectContaining({
        mirrorOrderId: order.mirrorOrderId,
        orderDomain: "forwarded",
        dispatchSemantics: "forwarder_broadcast",
        status: "accept_pending",
        acceptedDriverId: "driver-001",
        financeContext: expect.objectContaining({
          fareAuthority: "external_platform",
          settlementAuthority: "external_platform",
          driverPayoutAuthority: "external_platform",
        }),
        lastSyncError: null,
        manualFallback: expect.objectContaining({
          required: false,
        }),
      }),
    ]);
  });

  it("preserves a native race outcome that lands while the accept relay is still awaiting the adapter (late success)", async () => {
    let resolveAccept!: (value: {
      acknowledged: boolean;
      platformCode: typeof GRAB_TAIWAN_PLATFORM_CODE;
      externalOrderId: string;
      detail: string;
    }) => void;
    const acceptPromise = new Promise<{
      acknowledged: boolean;
      platformCode: typeof GRAB_TAIWAN_PLATFORM_CODE;
      externalOrderId: string;
      detail: string;
    }>((resolve) => {
      resolveAccept = resolve;
    });
    const adapter = createAdapter({
      accept: vi.fn(() => acceptPromise),
    });
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-race-success-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-race-success-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-race-success-001"],
    });

    const relayPromise = service.relayDriverAccept(order.mirrorOrderId, {
      driverId: "driver-race-success-001",
    });

    // The native platform resolves the race for a competing (non-local)
    // candidate via a separate sync channel while our own relay call is
    // still awaiting the adapter's acknowledgement.
    await service.syncNativeStatus(order.mirrorOrderId, {
      nativeStatus: "lost_race",
    });

    resolveAccept({
      acknowledged: true,
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-race-success-001",
      detail: "accept_ok",
    });

    await expect(relayPromise).resolves.toEqual({
      status: "lost_race",
      acceptedDriverId: null,
    });
    expect(service.listOrders()).toEqual([
      expect.objectContaining({
        mirrorOrderId: order.mirrorOrderId,
        status: "lost_race",
        acceptedDriverId: null,
      }),
    ]);
  });

  it("preserves a native race outcome that lands while the accept relay is still awaiting the adapter (late failure)", async () => {
    let rejectAccept!: (error: Error) => void;
    const acceptPromise = new Promise<never>((_resolve, reject) => {
      rejectAccept = reject;
    });
    const adapter = createAdapter({
      accept: vi.fn(() => acceptPromise),
    });
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-race-failure-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-race-failure-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-race-failure-001"],
    });

    const relayPromise = service.relayDriverAccept(order.mirrorOrderId, {
      driverId: "driver-race-failure-001",
    });

    await service.syncNativeStatus(order.mirrorOrderId, {
      nativeStatus: "confirmed_by_platform",
    });

    rejectAccept(new Error("platform timeout after native resolution"));

    // R16-C / R17-DBC-2: sole dispatched driver is attributed when confirmed_by_platform lands without payload ID.
    await expect(relayPromise).resolves.toEqual({
      status: "confirmed_by_platform",
      acceptedDriverId: "driver-race-failure-001",
    });
    const order1 = service.listOrders()[0];
    expect(order1).toMatchObject({
      mirrorOrderId: order.mirrorOrderId,
      status: "confirmed_by_platform",
      lastSyncError: null,
      manualFallback: expect.objectContaining({ required: false }),
    });
    expect(service.listSyncErrors()).toEqual([]);
  });

  it("does not let a losing concurrent accept relay steal an order a competing accept already claimed", async () => {
    const acceptDeferred = new Map<
      string,
      {
        resolve: (value: {
          acknowledged: boolean;
          platformCode: typeof GRAB_TAIWAN_PLATFORM_CODE;
          externalOrderId: string;
          detail: string;
        }) => void;
      }
    >();
    const adapter = createAdapter({
      accept: vi.fn(({ driverId, externalOrderId }) => {
        return new Promise((resolve) => {
          acceptDeferred.set(driverId, { resolve });
        }).then(() => ({
          acknowledged: true,
          platformCode: GRAB_TAIWAN_PLATFORM_CODE,
          externalOrderId,
          detail: "accept_ok",
        }));
      }),
    });
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-race-win-001", "driver-race-lose-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-race-competing-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-race-win-001", "driver-race-lose-001"],
    });

    const winnerPromise = service.relayDriverAccept(order.mirrorOrderId, {
      driverId: "driver-race-win-001",
    });
    const loserPromise = service.relayDriverAccept(order.mirrorOrderId, {
      driverId: "driver-race-lose-001",
    });

    acceptDeferred.get("driver-race-win-001")!.resolve({
      acknowledged: true,
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-race-competing-001",
      detail: "accept_ok",
    });
    await winnerPromise;

    acceptDeferred.get("driver-race-lose-001")!.resolve({
      acknowledged: true,
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-race-competing-001",
      detail: "accept_ok",
    });
    const loserResult = await loserPromise;

    expect(loserResult).toEqual({
      status: "accept_pending",
      acceptedDriverId: "driver-race-win-001",
    });
    expect(service.listOrders()).toEqual([
      expect.objectContaining({
        mirrorOrderId: order.mirrorOrderId,
        status: "accept_pending",
        acceptedDriverId: "driver-race-win-001",
      }),
    ]);
  });

  it("reports the real native outcome instead of a stale accept_pending when the mobile accept caller's relay races a native resolution", async () => {
    let resolveAccept!: (value: {
      acknowledged: boolean;
      platformCode: typeof GRAB_TAIWAN_PLATFORM_CODE;
      externalOrderId: string;
      detail: string;
    }) => void;
    const acceptPromise = new Promise<{
      acknowledged: boolean;
      platformCode: typeof GRAB_TAIWAN_PLATFORM_CODE;
      externalOrderId: string;
      detail: string;
    }>((resolve) => {
      resolveAccept = resolve;
    });
    const adapter = createAdapter({
      accept: vi.fn(() => acceptPromise),
    });
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-race-caller-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-race-caller-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-race-caller-001"],
    });

    const acceptCallerPromise = service.acceptForwardedOrder(
      order.mirrorOrderId,
      "driver-race-caller-001",
      "req-mobile-race-caller-001",
    );

    await service.syncNativeStatus(order.mirrorOrderId, {
      nativeStatus: "cancelled_by_platform",
    });

    resolveAccept({
      acknowledged: true,
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-race-caller-001",
      detail: "accept_ok",
    });

    // The driver who attempted the accept never became the recorded
    // acceptedDriverId once the native cancellation pre-empted the relay,
    // so this is a 404 rather than a misleading accept_pending/success body
    // — the same boundary already used for any other order this driver
    // cannot act on.
    await expect(acceptCallerPromise).rejects.toMatchObject({
      response: {
        error: {
          code: "DRIVER_TASK_VIEW_NOT_FOUND",
        },
      },
    });
    expect(service.listOrders()).toEqual([
      expect.objectContaining({
        mirrorOrderId: order.mirrorOrderId,
        status: "cancelled_by_platform",
        acceptedDriverId: null,
      }),
    ]);
  });

  it("broadcasts business-dispatch forwarded orders against business-dispatch local supply", async () => {
    const { service, regulatoryRegistryService } = createService({
      enableVehicleEligibility: true,
      eligibleCandidatesResolver: (serviceBucket) => {
        if (serviceBucket === "business_dispatch") {
          return [
            {
              driverId: "driver-biz-001",
              vehicleId: "veh-demo-001",
              etaMinutes: 6,
              operatingArea: "taichung-port",
              serviceBuckets: ["standard_taxi", "business_dispatch"],
              currentLocation: null,
            },
          ];
        }

        return [];
      },
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-biz-001",
      payload: { serviceBucket: "business_dispatch" },
    });

    const broadcast = await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: [],
    });

    expect(
      regulatoryRegistryService.getEligibleCandidates,
    ).toHaveBeenCalledWith("business_dispatch", null, {
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      failClosedOnUnknownScope: true,
    });
    expect(broadcast).toMatchObject({
      status: "broadcasted",
      candidateDriverIds: ["driver-biz-001"],
    });
  });

  it("returns a driver-safe accept-pending response for mobile forwarded accept", async () => {
    const adapter = createAdapter();
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-safe-accept-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-mobile-accept-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-safe-accept-001"],
    });

    await expect(
      service.acceptForwardedOrder(
        order.mirrorOrderId,
        "driver-safe-accept-001",
        "req-mobile-accept-001",
      ),
    ).resolves.toEqual({
      action: "accept",
      outcome: "accept_pending",
      driverMessage: "已送出接單，平台確認前請先不要出發。",
      taskView: expect.objectContaining({
        taskId: order.mirrorOrderId,
        localStatus: "accept_pending",
        driverActionState: "awaiting_platform",
        allowedActions: [],
      }),
      managementCorrelationIds: {
        mirrorOrderId: order.mirrorOrderId,
        reconciliationJobId: null,
      },
    });
  });

  it("marks sync_failed and queues reconciliation when adapter accept relay fails", async () => {
    const adapter = createAdapter({
      accept: vi.fn(async () => {
        throw new Error("platform timeout");
      }),
    });
    const { service, auditNotificationService } = createService({
      adapter,
      eligibleDriverIds: ["driver-002"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-fail-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-002"],
    });

    await expect(
      service.relayDriverAccept(order.mirrorOrderId, {
        driverId: "driver-002",
      }),
    ).rejects.toMatchObject({
      response: {
        error: {
          code: "FORWARDER_ACCEPT_RELAY_FAILED",
        },
      },
    });

    const failedOrder = service.listOrders()[0];
    expect(failedOrder).toMatchObject({
      mirrorOrderId: order.mirrorOrderId,
      status: "sync_failed",
      acceptedDriverId: "driver-002",
      lastSyncError: {
        code: "FORWARDER_ACCEPT_RELAY_FAILED",
        message: "platform timeout",
        retryable: true,
      },
      manualFallback: {
        required: true,
        reason:
          "Dispatch must confirm platform acceptance manually before continuing.",
      },
      reconciliationJob: {
        mirrorOrderId: order.mirrorOrderId,
        reason: "sync_failed",
        status: "queued",
      },
    });
    expect(service.listSyncErrors()).toEqual([
      expect.objectContaining({
        mirrorOrderId: order.mirrorOrderId,
      }),
    ]);
    expect(service.listReconciliationJobs()).toEqual([
      expect.objectContaining({
        mirrorOrderId: order.mirrorOrderId,
        status: "queued",
      }),
    ]);
    expect(service.listAdapterHealth()).toEqual([
      expect.objectContaining({
        platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        status: "degraded",
        lastError: expect.stringContaining("FORWARDER_ACCEPT_RELAY_FAILED"),
      }),
    ]);
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        moduleName: "forwarder",
        actionName: "mark_forwarder_sync_failed",
      }),
    );
  });

  it("returns driver-safe sync-failed copy and correlation ids when forwarded accept relay fails", async () => {
    const adapter = createAdapter({
      accept: vi.fn(async () => {
        throw new Error("platform timeout");
      }),
    });
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-safe-sync-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-mobile-sync-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-safe-sync-001"],
    });

    await expect(
      service.acceptForwardedOrder(
        order.mirrorOrderId,
        "driver-safe-sync-001",
        "req-mobile-sync-001",
      ),
    ).resolves.toEqual({
      action: "accept",
      outcome: "sync_failed",
      // Fixed driver copy; the ops manual-fallback reason stays internal.
      driverMessage: "派車台正在確認平台結果，請先不要操作。",
      taskView: expect.objectContaining({
        taskId: order.mirrorOrderId,
        localStatus: "sync_failed",
        driverActionState: "blocked",
        requiresManualFallback: true,
      }),
      managementCorrelationIds: {
        mirrorOrderId: order.mirrorOrderId,
        reconciliationJobId: expect.any(String),
      },
    });
  });

  it("auto-completes queued reconciliation once a native status sync arrives", async () => {
    const adapter = createAdapter({
      accept: vi.fn(async () => {
        throw new Error("transient upstream outage");
      }),
    });
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-003"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-sync-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-003"],
    });
    await expect(
      service.relayDriverAccept(order.mirrorOrderId, {
        driverId: "driver-003",
      }),
    ).rejects.toBeTruthy();

    const resolved = await service.syncNativeStatus(order.mirrorOrderId, {
      nativeStatus: "confirmed_by_platform",
      payload: { driverEtaMinutes: 8 },
    });

    expect(resolved).toMatchObject({
      status: "confirmed_by_platform",
      authoritativeSnapshot: expect.objectContaining({
        nativeStatus: "confirmed_by_platform",
        driverEtaMinutes: 8,
      }),
    });
    expect(service.listOrders()).toEqual([
      expect.objectContaining({
        mirrorOrderId: order.mirrorOrderId,
        status: "confirmed_by_platform",
        lastSyncError: null,
        manualFallback: expect.objectContaining({
          required: false,
        }),
        reconciliationJob: expect.objectContaining({
          status: "completed",
          mismatchCount: 0,
          notes: "Resolved by native status sync.",
        }),
      }),
    ]);
  });

  it("lets dispatch engage manual fallback explicitly before a native status resolves", async () => {
    const { service } = createService();

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-manual-001",
      payload: { serviceBucket: "standard_taxi" },
    });

    const updated = await service.engageManualFallback(order.mirrorOrderId, {
      reason: "partner hotline confirmation required",
      requestedBy: "ops-001",
      notes: "Awaiting dispatcher callback from platform team.",
    });

    expect(updated).toMatchObject({
      mirrorOrderId: order.mirrorOrderId,
      manualFallback: {
        required: true,
        reason: "partner hotline confirmation required",
        requestedBy: "ops-001",
        notes: "Awaiting dispatcher callback from platform team.",
      },
      reconciliationJob: {
        mirrorOrderId: order.mirrorOrderId,
        reason: "manual_fallback",
        status: "queued",
      },
    });
  });

  it("registers forwarder source on owned-mobility when ingesting an external order", async () => {
    const ownedMobilityService = createOwnedMobilityServiceMock();
    const { service } = createService({
      ownedMobilityService,
      eligibleDriverIds: ["driver-forwarded-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-register-001",
      payload: { serviceBucket: "standard_taxi" },
    });

    expect(ownedMobilityService.registerForwarderSource).toHaveBeenCalledWith(
      order.mirrorOrderId,
      GRAB_TAIWAN_PLATFORM_CODE,
    );
  });

  it("closes mirrored driver tasks when native status sync resolves to lost_race", async () => {
    const ownedMobilityService = createOwnedMobilityServiceMock();
    const { service } = createService({
      eligibleDriverIds: ["driver-terminal-001"],
      ownedMobilityService,
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-lost-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-terminal-001"],
    });

    await service.syncNativeStatus(order.mirrorOrderId, {
      nativeStatus: "lost_race",
    });

    expect(ownedMobilityService.cancelForwarderTasks).toHaveBeenCalledWith(
      order.mirrorOrderId,
      "lost_race",
      undefined,
    );
    expect(service.listOrders()[0]).toMatchObject({
      status: "lost_race",
    });
  });

  it("closes mirrored driver tasks when native status sync resolves to cancelled_by_platform", async () => {
    const ownedMobilityService = createOwnedMobilityServiceMock();
    const { service } = createService({
      eligibleDriverIds: ["driver-terminal-002"],
      ownedMobilityService,
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-cancelled-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-terminal-002"],
    });

    await service.syncNativeStatus(order.mirrorOrderId, {
      nativeStatus: "cancelled_by_platform",
    });

    expect(ownedMobilityService.cancelForwarderTasks).toHaveBeenCalledWith(
      order.mirrorOrderId,
      "cancelled_by_platform",
      undefined,
    );
  });

  it("does not close driver tasks when native status sync resolves to confirmed_by_platform", async () => {
    const ownedMobilityService = createOwnedMobilityServiceMock();
    const { service } = createService({
      eligibleDriverIds: ["driver-terminal-003"],
      ownedMobilityService,
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-confirmed-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-terminal-003"],
    });

    await service.syncNativeStatus(order.mirrorOrderId, {
      nativeStatus: "confirmed_by_platform",
    });

    expect(ownedMobilityService.cancelForwarderTasks).not.toHaveBeenCalled();
  });

  it("maps completed native sync into a completed local forwarded status", async () => {
    const { service } = createService({
      adapter: new SandboxAdapter(),
      eligibleDriverIds: [FORWARDER_SANDBOX_FIXTURES.accept.driverId],
    });

    const order = await service.ingestExternalOrder(
      FORWARDER_SANDBOX_FIXTURES.inboundOrder,
    );
    await service.broadcastOrder(
      order.mirrorOrderId,
      FORWARDER_SANDBOX_FIXTURES.broadcast,
    );
    await service.syncNativeStatus(
      order.mirrorOrderId,
      FORWARDER_SANDBOX_FIXTURES.completedSync,
    );

    expect(service.listOrders()).toEqual([
      expect.objectContaining({
        mirrorOrderId: order.mirrorOrderId,
        platformCode: FORWARDER_SANDBOX_PLATFORM_CODE,
        status: "completed_synced",
        authoritativeSnapshot: expect.objectContaining({
          nativeStatus: "completed",
          settlementReference: "SBX-STL-001",
        }),
      }),
    ]);
  });

  it("closes mirrored driver tasks when reconciliation completes with a terminal status", async () => {
    const ownedMobilityService = createOwnedMobilityServiceMock();
    const adapter = createAdapter({
      accept: vi.fn(async () => {
        throw new Error("sync timeout");
      }),
    });
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-recon-001"],
      ownedMobilityService,
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-recon-terminal-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-recon-001"],
    });
    // Accept fails → sync_failed with reconciliation queued
    await expect(
      service.relayDriverAccept(order.mirrorOrderId, {
        driverId: "driver-recon-001",
      }),
    ).rejects.toBeTruthy();

    await service.completeReconciliation(order.mirrorOrderId, {
      nativeStatus: "lost_race",
      mismatchCount: 1,
      notes: "Platform awarded to another driver.",
    });

    expect(ownedMobilityService.cancelForwarderTasks).toHaveBeenCalledWith(
      order.mirrorOrderId,
      "lost_race",
      undefined,
    );
  });

  it("returns queued reconciliation issues with full order and finance context", async () => {
    const adapter = createAdapter({
      accept: vi.fn(async () => {
        throw new Error("upstream failure");
      }),
    });
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-issue-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-issue-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-issue-001"],
    });
    await expect(
      service.relayDriverAccept(order.mirrorOrderId, {
        driverId: "driver-issue-001",
      }),
    ).rejects.toBeTruthy();

    const issues = service.listReconciliationIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      mirrorOrderId: order.mirrorOrderId,
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-issue-001",
      status: "sync_failed",
      acceptedDriverId: "driver-issue-001",
      reconciliationJob: expect.objectContaining({
        mirrorOrderId: order.mirrorOrderId,
        status: "queued",
        reason: "sync_failed",
      }),
      lastSyncError: expect.objectContaining({
        code: "FORWARDER_ACCEPT_RELAY_FAILED",
      }),
      financeContext: expect.objectContaining({
        fareAuthority: "external_platform",
        settlementAuthority: "external_platform",
      }),
      manualFallback: expect.objectContaining({
        required: true,
      }),
    });
  });

  it("excludes completed reconciliation jobs from listReconciliationIssues", async () => {
    const adapter = createAdapter({
      accept: vi.fn(async () => {
        throw new Error("transient error");
      }),
    });
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-issue-002"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-issue-002",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-issue-002"],
    });
    await expect(
      service.relayDriverAccept(order.mirrorOrderId, {
        driverId: "driver-issue-002",
      }),
    ).rejects.toBeTruthy();

    // Resolve via native status sync — reconciliation auto-completes
    await service.syncNativeStatus(order.mirrorOrderId, {
      nativeStatus: "confirmed_by_platform",
    });

    expect(service.listReconciliationIssues()).toHaveLength(0);
  });

  it("builds a unified driver task list scoped to the requesting driver", async () => {
    const ownedMobilityService = createOwnedMobilityServiceMock();
    ownedMobilityService.listDriverTasks.mockReturnValue([
      {
        taskId: "task-owned-001",
        orderId: "order-owned-001",
        dispatchJobId: "dispatch-job-001",
        assignmentId: "assignment-001",
        driverId: "driver-multi-001",
        vehicleId: "vehicle-owned-001",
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
        complianceGates: [],
      },
    ]);
    ownedMobilityService.listOrders.mockReturnValue([
      {
        orderId: "order-owned-001",
        orderNo: "ORD-0001",
        orderSource: "app",
        orderDomain: "owned",
        tenantId: null,
        partnerId: null,
        partnerProgramId: null,
        partnerEntrySlug: null,
        eligibilityVerificationId: null,
        issuerAuthorizationRef: null,
        serviceBucket: "standard_taxi",
        dispatchSemantics: "realtime",
        businessDispatchSubtype: null,
        status: "assigned",
        pickup: { address: "Owned pickup", lat: null, lng: null },
        dropoff: { address: "Owned dropoff", lat: null, lng: null },
        passenger: { name: "Rider", phone: "0900000000" },
        bookingId: null,
        bookingType: null,
        etaSnapshot: null,
        callId: null,
        recordingId: null,
        reservationWindowStart: null,
        reservationWindowEnd: null,
        recurrenceRule: null,
        modifiableUntil: null,
        cancelableUntil: null,
        bookedBy: null,
        onsiteContact: null,
        costCenter: null,
        vehiclePreference: null,
        benefitReference: null,
        direction: null,
        flightNo: null,
        terminal: null,
        luggageCount: null,
        notes: null,
        fixedPrice: false,
        quotedFare: null,
        quotedFareSource: null,
        quotedFareRuleVersion: null,
        manualFareOverride: null,
        exceptionHold: null,
        proofRequirements: {
          minPhotoCount: 0,
          signoffRequired: false,
          expenseProofRequired: false,
        },
        complianceFlags: [],
        cancelledAt: null,
        cancelReason: null,
        reservationHoldStatus: "none",
        reservationHoldId: null,
        reservationHoldExpiresAt: null,
        dispatchAttemptCount: 0,
        lastDispatchFailureReason: null,
        noSupplyEscalation: null,
        dispatchTimeout: null,
        createdAt: "2026-05-07T14:00:00.000Z",
        updatedAt: "2026-05-07T14:05:00.000Z",
      },
    ]);
    const { service } = createService({
      ownedMobilityService,
      eligibleDriverIds: ["driver-multi-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-view-001",
      payload: {
        serviceBucket: "standard_taxi",
        pickupAddress: "Forwarded pickup",
        dropoffAddress: "Forwarded dropoff",
      },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-multi-001"],
    });

    expect(service.listDriverTaskViews("driver-multi-001")).toEqual([
      expect.objectContaining({
        taskId: order.mirrorOrderId,
        orderId: order.mirrorOrderId,
        orderDomain: "forwarded",
        sourcePlatform: GRAB_TAIWAN_PLATFORM_CODE,
        platformDisplayName: "Grab Taiwan",
        externalOrderId: "grab-order-view-001",
        localStatus: "broadcasted",
        driverActionState: "action_required",
        allowedActions: ["accept", "reject"],
        routeLocked: true,
        fareAuthority: "external_platform",
        syncIssueSummary: null,
        pickupSummary: "Forwarded pickup",
        dropoffSummary: "Forwarded dropoff",
      }),
      expect.objectContaining({
        taskId: "task-owned-001",
        orderId: "order-owned-001",
        orderDomain: "owned",
        sourcePlatform: "drts",
        platformDisplayName: "DRTS",
        allowedActions: ["accept", "reject"],
        pickupSummary: "Owned pickup",
        dropoffSummary: "Owned dropoff",
      }),
    ]);
  });

  it("lets a driver reject a broadcasted forwarded offer and removes it from their visible inbox", async () => {
    const { service, auditNotificationService } = createService({
      eligibleDriverIds: ["driver-reject-001", "driver-other-002"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-reject-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-reject-001", "driver-other-002"],
    });

    expect(
      await service.rejectForwardedOrder(
        order.mirrorOrderId,
        "driver-reject-001",
        "Too far away",
        "req-driver-reject-001",
      ),
    ).toEqual({
      action: "reject",
      outcome: "rejected",
      driverMessage: "已婉拒這筆訂單。",
      taskView: null,
      managementCorrelationIds: {
        mirrorOrderId: order.mirrorOrderId,
        reconciliationJobId: null,
      },
    });
    expect(service.listDriverTaskViews("driver-reject-001")).toEqual([]);
    expect(service.listDriverTaskViews("driver-other-002")).toEqual([
      expect.objectContaining({
        taskId: order.mirrorOrderId,
        allowedActions: ["accept", "reject"],
      }),
    ]);
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        moduleName: "forwarder",
        actionName: "reject_forwarded_order",
        actorId: "driver-reject-001",
      }),
    );
  });

  it("hides forwarded orders from drivers who are not in the candidate set", async () => {
    const { service } = createService({
      eligibleDriverIds: ["driver-included-001"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-broadcast-only-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-included-001"],
    });

    expect(service.listDriverTaskViews("driver-included-001")).toHaveLength(1);
    expect(service.listDriverTaskViews("driver-excluded-002")).toEqual([]);
    expect(() =>
      service.getDriverTaskView("driver-excluded-002", order.mirrorOrderId),
    ).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_TASK_VIEW_NOT_FOUND",
          }),
        }),
      }),
    );
  });

  it("hides forwarded orders that have only been received but not yet broadcast", async () => {
    const { service } = createService();

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-received-only-001",
      payload: { serviceBucket: "standard_taxi" },
    });

    expect(service.listDriverTaskViews("any-driver-001")).toEqual([]);
    expect(() =>
      service.getDriverTaskView("any-driver-001", order.mirrorOrderId),
    ).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_TASK_VIEW_NOT_FOUND",
          }),
        }),
      }),
    );
  });

  it("hides accept_pending forwarded orders from drivers who did not accept", async () => {
    const { service } = createService({
      eligibleDriverIds: ["driver-accept-001", "driver-other-002"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-accept-pending-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-accept-001", "driver-other-002"],
    });
    await service.relayDriverAccept(order.mirrorOrderId, {
      driverId: "driver-accept-001",
    });

    expect(service.listDriverTaskViews("driver-accept-001")).toHaveLength(1);
    expect(service.listDriverTaskViews("driver-other-002")).toEqual([]);
    expect(() =>
      service.getDriverTaskView("driver-other-002", order.mirrorOrderId),
    ).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_TASK_VIEW_NOT_FOUND",
          }),
        }),
      }),
    );
  });

  it("only shows owned tasks belonging to the requesting driver", () => {
    const ownedMobilityService = createOwnedMobilityServiceMock();
    const ownedTaskFor = (driverId: string, taskId: string) => ({
      taskId,
      orderId: `order-${taskId}`,
      dispatchJobId: `dispatch-${taskId}`,
      assignmentId: `assignment-${taskId}`,
      driverId,
      vehicleId: `vehicle-${taskId}`,
      sourcePlatform: null,
      routeProvided: true,
      waypoints: [],
      status: "pending_acceptance" as const,
      acceptedAt: null,
      departedAt: null,
      arrivedPickupAt: null,
      startedAt: null,
      completedAt: null,
      actualDistanceKm: null,
      actualDurationSec: null,
      fare: null,
      proof: null,
      complianceGates: [],
    });
    ownedMobilityService.listDriverTasks.mockReturnValue([
      ownedTaskFor("driver-mine-001", "task-mine-001"),
      ownedTaskFor("driver-other-002", "task-other-002"),
    ]);
    ownedMobilityService.listOrders.mockReturnValue([]);

    const { service } = createService({ ownedMobilityService });

    const views = service.listDriverTaskViews("driver-mine-001");

    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      taskId: "task-mine-001",
      orderDomain: "owned",
    });
    expect(() =>
      service.getDriverTaskView("driver-mine-001", "task-other-002"),
    ).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_TASK_VIEW_NOT_FOUND",
          }),
        }),
      }),
    );
  });

  it("requires a non-blank driverId on driver task view queries", () => {
    const { service } = createService();

    const fieldRequired = expect.objectContaining({
      response: expect.objectContaining({
        error: expect.objectContaining({
          code: "FIELD_REQUIRED",
          details: expect.objectContaining({ field: "driverId" }),
        }),
      }),
    });
    expect(() => service.listDriverTaskViews("")).toThrow(fieldRequired);
    expect(() => service.getDriverTaskView("", "FWD-anything")).toThrow(
      fieldRequired,
    );
  });

  it("maps sync-failed forwarded orders into driver-safe blocking states", async () => {
    const adapter = createAdapter({
      accept: vi.fn(async () => {
        throw new Error("token expired; reauth required");
      }),
    });
    const { service } = createService({
      adapter,
      eligibleDriverIds: ["driver-view-002"],
    });

    const order = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-order-view-002",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(order.mirrorOrderId, {
      candidateDriverIds: ["driver-view-002"],
    });
    await expect(
      service.relayDriverAccept(order.mirrorOrderId, {
        driverId: "driver-view-002",
      }),
    ).rejects.toBeTruthy();

    expect(
      service.getDriverTaskView("driver-view-002", order.mirrorOrderId),
    ).toMatchObject({
      taskId: order.mirrorOrderId,
      orderDomain: "forwarded",
      localStatus: "sync_failed",
      driverActionState: "blocked",
      requiresManualFallback: true,
      requiresReauth: true,
      // Driver-facing copy is fixed Chinese; the English ops reason stays on
      // manualFallback.reason and never reaches the driver.
      syncIssueSummary: "需由派車台協助處理。",
      blockingReason: "已改由派車台人工處理，請等候通知。",
    });
    expect(service.listAdapterHealth()).toEqual([
      expect.objectContaining({
        platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        status: "degraded",
        reason: "auth",
        authStatus: "reauth_required",
        credentialStatus: "expired",
      }),
    ]);
  });

  it("keeps read-only terminal view for unaccepted candidates on cancelled_by_platform / lost_race, excludes rejecting and unrelated drivers, and clears on re-dispatch (R4-F)", async () => {
    const { service } = createService({
      eligibleDriverIds: ["drv-cand-1", "drv-reject-2", "drv-new-4"],
    });

    const cancelledOrder = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-r4f-cancelled-001",
      payload: { serviceBucket: "standard_taxi" },
    });
    await service.broadcastOrder(cancelledOrder.mirrorOrderId, {
      candidateDriverIds: ["drv-cand-1", "drv-reject-2"],
    });
    await service.rejectForwardedOrder(
      cancelledOrder.mirrorOrderId,
      "drv-reject-2",
      "busy",
    );
    await service.syncNativeStatus(cancelledOrder.mirrorOrderId, {
      nativeStatus: "cancelled_by_platform",
    });

    expect(service.listDriverTaskViews("drv-cand-1")).toEqual([
      expect.objectContaining({
        taskId: cancelledOrder.mirrorOrderId,
        localStatus: "cancelled_by_platform",
        driverActionState: "read_only",
        allowedActions: [],
        orderSummary: expect.objectContaining({
          serviceBucket: "standard_taxi",
        }),
      }),
    ]);
    expect(
      service.getDriverTaskView("drv-cand-1", cancelledOrder.mirrorOrderId),
    ).toMatchObject({
      taskId: cancelledOrder.mirrorOrderId,
      localStatus: "cancelled_by_platform",
      driverActionState: "read_only",
      allowedActions: [],
    });
    expect(service.listDriverTaskViews("drv-reject-2")).toEqual([]);
    expect(() =>
      service.getDriverTaskView("drv-reject-2", cancelledOrder.mirrorOrderId),
    ).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_TASK_VIEW_NOT_FOUND",
          }),
        }),
      }),
    );
    expect(service.listDriverTaskViews("drv-other-3")).toEqual([]);
    expect(() =>
      service.getDriverTaskView("drv-other-3", cancelledOrder.mirrorOrderId),
    ).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_TASK_VIEW_NOT_FOUND",
          }),
        }),
      }),
    );

    // lost_race before acceptance also stays read-only for unrejected candidate
    const lostOrder = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-r4f-lost-001",
      payload: { serviceBucket: "business_dispatch" },
    });
    await service.broadcastOrder(lostOrder.mirrorOrderId, {
      candidateDriverIds: ["drv-cand-1", "drv-reject-2"],
    });
    await service.syncNativeStatus(lostOrder.mirrorOrderId, {
      nativeStatus: "lost_race",
    });
    expect(
      service.getDriverTaskView("drv-cand-1", lostOrder.mirrorOrderId),
    ).toMatchObject({
      taskId: lostOrder.mirrorOrderId,
      localStatus: "lost_race",
      driverActionState: "read_only",
      allowedActions: [],
      orderSummary: expect.objectContaining({
        serviceBucket: "business_dispatch",
      }),
    });

    // Re-dispatching cancelledOrder to a new candidate clears old candidate visibility
    await service.broadcastOrder(cancelledOrder.mirrorOrderId, {
      candidateDriverIds: ["drv-new-4"],
    });
    expect(
      service.listDriverTaskViews("drv-cand-1").map((item) => item.taskId),
    ).toEqual([lostOrder.mirrorOrderId]);
    expect(() =>
      service.getDriverTaskView("drv-cand-1", cancelledOrder.mirrorOrderId),
    ).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_TASK_VIEW_NOT_FOUND",
          }),
        }),
      }),
    );
    expect(
      service.getDriverTaskView("drv-new-4", cancelledOrder.mirrorOrderId),
    ).toMatchObject({
      taskId: cancelledOrder.mirrorOrderId,
      localStatus: "broadcasted",
      allowedActions: ["accept", "reject"],
    });
  });

  it("scopes suppression by platformCode and serviceBucket in direct ForwarderService.broadcastOrder and exposes orderSummary.serviceBucket (R4-G)", async () => {
    const driverId = "drv-demo-001";
    const futureExpiry = new Date(
      Date.now() + 24 * 60 * 60 * 1000,
    ).toISOString();
    let suppressionRows: Array<Record<string, unknown>> = [
      {
        source_incident_id: "EXT-GRAB-SVC-1",
        driver_id: driverId,
        active: true,
        reason_code: "external_platform_suspension",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "EXT-GRAB-SVC-1",
          driverId,
          active: true,
          reasonCode: "external_platform_suspension",
          platformCode: "grab_taiwan",
          expiresAt: futureExpiry,
          liftedAt: null,
        },
      },
    ];
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async (targetDriverId?: string) =>
        targetDriverId
          ? suppressionRows.filter((row) => row.driver_id === targetDriverId)
          : suppressionRows,
    };
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      repoStub as never,
    );
    const vehicleEligibilityService = new VehicleEligibilityService(
      regulatoryRegistryService,
    );
    const sandboxAdapter = new SandboxAdapter();
    const grabAdapter = new SandboxAdapter();
    Object.defineProperty(grabAdapter, "platformCode", {
      value: "grab_taiwan",
    });

    for (const withEligibility of [false, true]) {
      const service = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter, grabAdapter],
        undefined,
        undefined,
        withEligibility ? vehicleEligibilityService : undefined,
      );
      await service.onModuleInit();

      // grab_taiwan suppression must block direct grab_taiwan broadcastOrder, not forwarder_sandbox
      const grabOrder = await service.ingestExternalOrder({
        platformCode: "grab_taiwan",
        externalOrderId: `grab-r4g-svc-${String(withEligibility)}`,
        payload: { serviceBucket: "standard_taxi" },
      });
      await expect(
        service.broadcastOrder(grabOrder.mirrorOrderId, {
          candidateDriverIds: [driverId],
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
          }),
        }),
      });

      const sbxOrder = await service.ingestExternalOrder({
        platformCode: FORWARDER_SANDBOX_PLATFORM_CODE,
        externalOrderId: `sbx-r4g-svc-${String(withEligibility)}`,
        payload: { serviceBucket: "business_dispatch" },
      });
      const sbxBroadcast = await service.broadcastOrder(
        sbxOrder.mirrorOrderId,
        {
          candidateDriverIds: [driverId],
        },
      );
      expect(sbxBroadcast.candidateDriverIds).toEqual([driverId]);
      expect(
        service.getDriverTaskView(driverId, sbxOrder.mirrorOrderId)
          .orderSummary,
      ).toMatchObject({
        orderId: sbxOrder.mirrorOrderId,
        serviceBucket: "business_dispatch",
        dispatchSemantics: "forwarder_broadcast",
      });
    }

    // serviceBucket-scoped suppression: blocks business_dispatch, allows standard_taxi
    suppressionRows = [
      {
        source_incident_id: "EXT-BUCKET-SVC-1",
        driver_id: driverId,
        active: true,
        reason_code: "compliance_block",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "EXT-BUCKET-SVC-1",
          driverId,
          active: true,
          reasonCode: "compliance_block",
          serviceBucket: "business_dispatch",
          expiresAt: futureExpiry,
          liftedAt: null,
        },
      },
    ];
    const bucketService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter, grabAdapter],
      undefined,
      undefined,
      vehicleEligibilityService,
    );
    await bucketService.onModuleInit();

    const bizOrder = await bucketService.ingestExternalOrder({
      platformCode: FORWARDER_SANDBOX_PLATFORM_CODE,
      externalOrderId: "sbx-r4g-biz-blocked",
      payload: { serviceBucket: "business_dispatch" },
    });
    await expect(
      bucketService.broadcastOrder(bizOrder.mirrorOrderId, {
        candidateDriverIds: [driverId],
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        error: expect.objectContaining({
          code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
        }),
      }),
    });

    const stdOrder = await bucketService.ingestExternalOrder({
      platformCode: FORWARDER_SANDBOX_PLATFORM_CODE,
      externalOrderId: "sbx-r4g-std-allowed",
      payload: { serviceBucket: "standard_taxi" },
    });
    const stdBroadcast = await bucketService.broadcastOrder(
      stdOrder.mirrorOrderId,
      {
        candidateDriverIds: [driverId],
      },
    );
    expect(stdBroadcast.candidateDriverIds).toEqual([driverId]);
  });

  describe("acceptForwardedOrder second repository read", () => {
    function gate() {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    }

    const driverId = "driver-001";
    function accept(
      controller: ForwarderController,
      id: string,
      requestId: string,
    ) {
      return controller.acceptForwardedOrder(
        id,
        {
          authMode: "bootstrap_headers",
          actorType: "driver_user",
          actorId: driverId,
          realm: "driver",
          tenantId: null,
          roleFamilies: ["driver"],
          roles: ["driver"],
          scopes: ["driver:write"],
          requestId: null,
        },
        { expectedOfferEpoch: 1 },
        requestId,
      );
    }

    const uncertain = {
      status: 502,
      code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
      response: { error: { details: { persisted: false } } },
    };

    async function setup(
      writes:
        | "ok"
        | "fallback only"
        | "both fail"
        | "visible fallback fails" = "ok",
    ) {
      let row: ForwardedOrderRecord | null = null;
      const pendingVisible = gate();
      const writeAck = gate();
      const fallbackVisible = gate();
      const fallbackAck = gate();
      const repository = {
        ...createForwarderRepositoryMock(),
        isEnabled: () => true,
        withTransaction: async () => ({ executed: false }),
        findOrderByMirrorId: async () => structuredClone(row),
        claimAcceptRelay: async (claim: ForwardedOrderAcceptRelayClaim) => {
          row!.acceptRelayClaim = {
            ...claim,
            state: "claimed",
            claimedAt: row!.updatedAt,
          };
          return "acquired";
        },
        markAcceptRelayDispatched: async () => {
          row!.acceptRelayClaim!.state = "dispatched";
          return structuredClone(row);
        },
      };
      repository.findOrderByIdentity.mockImplementation(async () =>
        structuredClone(row),
      );
      repository.persistChanges.mockImplementation(
        async ({ forwardedOrders }) => {
          if (!forwardedOrders?.[0]) return;
          const next = forwardedOrders[0];
          if (writes === "both fail" && next.status === "sync_failed")
            throw new Error("fallback failed");
          row = structuredClone(next);
          if (
            row.status === "sync_failed" &&
            writes === "visible fallback fails"
          ) {
            fallbackVisible.release();
            await fallbackAck.promise;
            throw new Error("fallback ACK lost");
          }
          if (row.status === "accept_pending") {
            pendingVisible.release();
            await writeAck.promise;
            if (writes !== "ok") throw new Error("write ACK lost");
          }
        },
      );
      const adapter = createAdapter();
      function instance() {
        const auditService = new AuditNotificationService();
        const { service } = createService({
          adapter,
          auditService,
          eligibleDriverIds: [driverId],
          forwarderRepository: repository,
        });
        return {
          service,
          auditService,
          controller: new ForwarderController(service, auditService),
        };
      }
      const { service, auditService, controller } = instance();
      const { mirrorOrderId: id } = await service.ingestExternalOrder({
        platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        externalOrderId: "second-read",
        payload: { serviceBucket: "standard_taxi" },
      });
      await service.broadcastOrder(id, { candidateDriverIds: [driverId] });
      return {
        service,
        auditService,
        controller,
        instance,
        fallbackVisible,
        fallbackAck,
        adapter,
        repository,
        id,
        pendingVisible,
        writeAck,
        read: () => structuredClone(row!),
        holdColdRead() {
          const captured = gate();
          const resume = gate();
          vi.spyOn(repository, "findOrderByMirrorId").mockImplementationOnce(
            async () => {
              const snapshot = structuredClone(row);
              captured.release();
              await resume.promise;
              return snapshot;
            },
          );
          return { captured: captured.promise, release: resume.release };
        },
      };
    }

    async function startRelay(
      controller: ForwarderController,
      adapter: ForwarderAdapterInterface,
      id: string,
    ) {
      const entered = gate();
      const dispatch = gate();
      vi.mocked(adapter.accept).mockImplementationOnce(
        async ({ externalOrderId }) => {
          entered.release();
          await dispatch.promise;
          return {
            acknowledged: true,
            platformCode: GRAB_TAIWAN_PLATFORM_CODE,
            externalOrderId,
            detail: "ok",
          };
        },
      );
      const first = accept(controller, id, "first");
      await entered.promise;
      return { first, dispatch };
    }

    it.each([
      ["first", "pending", false],
      ["first", "pending", true],
      ["first", "fallback", false],
      ["second", "fallback", false],
      ["second", "fallback", true],
    ] as const)(
      "waits for ACK when the %s service read sees %s (intervening GET %s)",
      async (readNumber, phase, interveningGet) => {
        const {
          controller,
          service,
          adapter,
          repository,
          id,
          read,
          pendingVisible,
          writeAck,
          fallbackVisible,
          fallbackAck,
        } = await setup(
          phase === "pending" ? "both fail" : "visible fallback fails",
        );
        const { first, dispatch } = await startRelay(controller, adapter, id);
        const find = repository.findOrderByIdentity;
        find.mockImplementationOnce(async () => read()); // controller visibility
        if (readNumber === "second")
          find.mockImplementationOnce(async () => read());
        find.mockImplementationOnce(async () => {
          const broadcast = read();
          dispatch.release();
          await pendingVisible.promise;
          const pending = read();
          if (phase === "fallback") {
            writeAck.release();
            await fallbackVisible.promise;
          }
          if (interveningGet) {
            await service.getDriverTaskViewForRead(driverId, id);
            return phase === "pending" ? broadcast : pending;
          }
          return read();
        });

        const second = accept(controller, id, "second");
        const results = Promise.allSettled([first, second]);
        const settled = vi.fn();
        void second.then(settled, settled);
        await (phase === "pending" ? pendingVisible : fallbackVisible).promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        const earlyResponse = settled.mock.calls.length > 0;
        writeAck.release();
        fallbackAck.release();
        await results;

        expect(earlyResponse).toBe(false);
        await expect(first).rejects.toMatchObject(uncertain);
        await expect(second).rejects.toMatchObject(uncertain);
        await expect(accept(controller, id, "retry")).rejects.toMatchObject(
          uncertain,
        );
        expect(service.getOrder(id)).toMatchObject({
          status: "sync_failed",
          lastSyncError: { payload: { mirrorWriteAckUncertain: true } },
        });
        expect(adapter.accept).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      "both fail",
      "visible fallback fails",
      "fallback only",
      "ok",
    ] as const)(
      "merges a delayed cold POST lookup after the first POST settles (%s)",
      async (writes) => {
        const fixture = await setup(writes);
        const {
          instance,
          id,
          adapter,
          holdColdRead,
          pendingVisible,
          writeAck,
          fallbackAck,
          read,
        } = fixture;
        const { service, controller } = instance();
        const firstRead = holdColdRead();
        const first = accept(controller, id, "first");
        await firstRead.captured;
        const secondRead = holdColdRead();
        const second = accept(controller, id, "second");
        await secondRead.captured;
        firstRead.release();
        await pendingVisible.promise;
        writeAck.release();
        fallbackAck.release();
        async function checkResult(result: typeof first) {
          if (writes === "both fail" || writes === "visible fallback fails") {
            await expect(result).rejects.toMatchObject(uncertain);
            expect(service.getOrder(id)).toMatchObject({
              status: "sync_failed",
              lastSyncError: { payload: { mirrorWriteAckUncertain: true } },
            });
          } else {
            await expect(result).resolves.toMatchObject({
              data: {
                outcome: writes === "ok" ? "accept_pending" : "sync_failed",
                actionReceipt: {
                  auditId: read().driverActionAudits![0]!.auditId,
                  requestId: "first",
                },
              },
            });
          }
        }
        await checkResult(first);
        secondRead.release();
        await checkResult(second);
        await checkResult(accept(controller, id, "retry"));
        expect(adapter.accept).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      ["in flight", "ok"],
      ["in flight", "fallback only"],
      ["committed", "ok"],
      ["in flight", "both fail"],
      ["delayed snapshot", "both fail"],
      ["delayed snapshot", "fallback only"],
      ["delayed cold GET", "both fail"],
      ["delayed cold GET", "fallback only"],
    ] as const)(
      "rejoins the same round with the first relay %s and writes %s",
      async (timing, writes) => {
        const fixture = await setup(writes);
        const {
          instance,
          adapter,
          repository,
          id,
          pendingVisible,
          writeAck,
          read,
        } = fixture;
        const coldRead =
          timing === "delayed cold GET" ? fixture.holdColdRead() : undefined;
        const { service, controller, auditService } = coldRead
          ? instance()
          : fixture;
        const coldGet =
          coldRead && service.getDriverTaskViewForRead(driverId, id);
        await coldRead?.captured;
        const { first, dispatch } = await startRelay(controller, adapter, id);
        const snapshots: string[] = [];
        repository.findOrderByIdentity
          .mockImplementationOnce(async () => read()) // controller visibility
          .mockImplementationOnce(async () => {
            const broadcast = read();
            snapshots.push(broadcast.status);
            return broadcast;
          })
          .mockImplementationOnce(async () => {
            dispatch.release();
            if (timing === "committed") {
              writeAck.release();
              await first;
            } else {
              await pendingVisible.promise;
            }
            const pending = read();
            snapshots.push(pending.status);
            if (timing === "delayed snapshot" || coldRead) {
              // The query saw the pending row, but returns after relay cleanup.
              writeAck.release();
              await Promise.allSettled([first]);
              coldRead?.release();
              await coldGet;
            }
            return pending;
          });
        const second = accept(controller, id, "second");
        const results = Promise.allSettled([first, second]);
        let settledBeforeAck = false;
        if (timing === "in flight") {
          await pendingVisible.promise;
          // Drain the read's continuations while the writer still awaits its ACK.
          const settled = vi.fn();
          void second.then(settled, settled);
          await new Promise<void>((resolve) => setImmediate(resolve));
          settledBeforeAck = settled.mock.calls.length > 0;
          writeAck.release();
        }
        await results;
        if (coldGet) expect((await coldGet).localStatus).toBe("sync_failed");
        expect(snapshots).toEqual(["broadcasted", "accept_pending"]);
        expect(settledBeforeAck).toBe(false);
        expect(adapter.accept).toHaveBeenCalledTimes(1);
        if (writes === "both fail") {
          for (const result of [first, second]) {
            await expect(result).rejects.toMatchObject(uncertain);
          }
          expect(service.getOrder(id)).toMatchObject({
            status: "sync_failed",
            lastSyncError: { payload: { mirrorWriteAckUncertain: true } },
          });
          await expect(accept(controller, id, "retry")).rejects.toMatchObject(
            uncertain,
          );
          expect(adapter.accept).toHaveBeenCalledTimes(1);
          return;
        }
        const outcome = writes === "ok" ? "accept_pending" : "sync_failed";
        const persisted = await repository.findOrderByMirrorId();
        expect(persisted?.status).toBe(outcome);
        expect(persisted?.driverActionAudits).toEqual([
          expect.objectContaining({
            driverId,
            offerEpoch: 1,
            action: "accept",
            actionName: "relay_driver_accept",
            requestId: "first",
            auditId: expect.any(String),
          }),
        ]);
        const auditId = persisted!.driverActionAudits![0]!.auditId;
        const hot = await accept(controller, id, "retry");
        const cold = await accept(instance().controller, id, "cold");
        for (const response of [await first, await second, hot, cold]) {
          expect(response.data).toMatchObject({
            outcome,
            actionReceipt: { auditId, requestId: "first" },
          });
        }
        if (writes === "fallback only") {
          expect(auditService.getAuditLogsSnapshot()).toContainEqual(
            expect.objectContaining({
              actionName: "mark_forwarder_sync_failed",
              auditId: expect.not.stringMatching(auditId),
              requestId: "first",
              resourceId: id,
            }),
          );
        }
        expect(adapter.accept).toHaveBeenCalledTimes(1);
        expect(service.getCanonicalAcceptRequestId(id, driverId, 1)).toBe(
          "first",
        );
        await expect(
          service.relayDriverAccept(id, { driverId }, "direct", 1),
        ).rejects.toMatchObject({ code: "FORWARDED_ORDER_NOT_BROADCASTED" });
      },
    );

    const binding = {
      action: "accept" as const,
      actionName: "relay_driver_accept",
      driverId,
      offerEpoch: 2,
      requestId: "original",
      auditId: "audit-original",
    };
    it.each([
      ["another driver", { acceptedDriverId: "driver-002" }],
      ["cancelled offer", { status: "cancelled_by_platform" }],
      ["missing receipt", { driverActionAudits: [] }],
      [
        "another driver's receipt",
        { driverActionAudits: [{ ...binding, driverId: "driver-002" }] },
      ],
      [
        "wrong action",
        { driverActionAudits: [{ ...binding, action: "reject" }] },
      ],
      [
        "failed sync receipt",
        {
          driverActionAudits: [
            { ...binding, actionName: "mark_forwarder_sync_failed" },
          ],
        },
      ],
      ["blank audit", { driverActionAudits: [{ ...binding, auditId: " " }] }],
      [
        "blank request",
        { driverActionAudits: [{ ...binding, requestId: "" }] },
      ],
      [
        "prior round receipt",
        { driverActionAudits: [{ ...binding, offerEpoch: 1 }] },
      ],
    ] satisfies [string, Partial<ForwardedOrderRecord>][])(
      "preserves the conflict for %s",
      async (_, override) => {
        const { service, adapter, repository, id, read } = await setup();
        const broadcast = { ...read(), offerEpoch: 2 };
        repository.findOrderByIdentity
          .mockResolvedValueOnce(broadcast)
          .mockResolvedValueOnce({
            ...broadcast,
            status: "accept_pending",
            acceptedDriverId: driverId,
            driverActionAudits: [binding],
            ...override,
          });
        await expect(
          service.acceptForwardedOrder(
            id,
            driverId,
            "retry",
            broadcast.offerEpoch,
          ),
        ).rejects.toMatchObject({ code: "FORWARDED_ORDER_NOT_BROADCASTED" });
        expect(adapter.accept).not.toHaveBeenCalled();
      },
    );

    const receipt = { ...binding, offerEpoch: 1 };
    describe.each(["first", "second"])(
      "pending on the %s service read",
      (phase) => {
        it.each([
          ["missing", []],
          ["blank audit", [{ ...receipt, auditId: " " }]],
          ["blank request", [{ ...receipt, requestId: " " }]],
          [
            "failed sync",
            [{ ...receipt, actionName: "mark_forwarder_sync_failed" }],
          ],
          ["valid", [receipt]],
        ] satisfies [string, ForwardedOrderRecord["driverActionAudits"]][])(
          "checks the %s receipt on entry and retry without another relay",
          async (kind, driverActionAudits) => {
            const { controller, adapter, repository, id, read, auditService } =
              await setup();
            const broadcast = read();
            const find = repository.findOrderByIdentity;
            find.mockResolvedValueOnce(broadcast); // controller visibility
            if (phase === "second") find.mockResolvedValueOnce(broadcast);
            find.mockResolvedValue({
              ...broadcast,
              status: "accept_pending",
              acceptedDriverId: driverId,
              updatedAt: new Date(
                Date.parse(broadcast.updatedAt) + 1,
              ).toISOString(),
              driverActionAudits,
            });
            const before = auditService.getAuditLogsSnapshot();
            for (const requestId of ["second", "retry"]) {
              const response = accept(controller, id, requestId);
              if (kind === "valid") {
                await expect(response).resolves.toMatchObject({
                  data: {
                    outcome: "accept_pending",
                    actionReceipt: {
                      auditId: receipt.auditId,
                      requestId: receipt.requestId,
                    },
                  },
                });
              } else {
                await expect(response).rejects.toMatchObject({
                  status: 409,
                  code: "FORWARDED_ORDER_NOT_BROADCASTED",
                });
              }
            }
            expect(auditService.getAuditLogsSnapshot()).toEqual(before);
            expect(adapter.accept).not.toHaveBeenCalled();
          },
        );
      },
    );

    it("rejects a superseded offer before joining a newer receipt", async () => {
      const { service, adapter, repository, id, read } = await setup();
      repository.findOrderByIdentity
        .mockResolvedValueOnce(read())
        .mockResolvedValueOnce({
          ...read(),
          status: "accept_pending",
          acceptedDriverId: driverId,
          offerEpoch: 2,
          driverActionAudits: [binding],
        });
      await expect(
        service.acceptForwardedOrder(id, driverId, "retry", 1),
      ).rejects.toMatchObject({ code: "FORWARDED_OFFER_SUPERSEDED" });
      expect(adapter.accept).not.toHaveBeenCalled();
    });
  });

  it("coalesces concurrent same-driver acceptForwardedOrder calls while preserving re-dispatch and failure recovery (R5-G)", async () => {
    const auditNotificationService = new AuditNotificationService();
    const registry = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
    let acceptCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    vi.spyOn(sandboxAdapter, "accept").mockImplementation(async (input) => {
      acceptCalls += 1;
      if (acceptCalls === 1) {
        firstEntered();
        await firstGate;
      }
      return origAccept(input);
    });

    const service = new ForwarderService(registry, auditNotificationService, [
      sandboxAdapter,
    ]);
    await service.onModuleInit();

    const ingested = await service.ingestExternalOrder({
      platformCode: FORWARDER_SANDBOX_PLATFORM_CODE,
      externalOrderId: "sbx-r5g-svc-conc",
    });
    await service.broadcastOrder(ingested.mirrorOrderId, {
      candidateDriverIds: ["drv-demo-001"],
    });

    const p1 = service.acceptForwardedOrder(
      ingested.mirrorOrderId,
      "drv-demo-001",
      "req-svc-conc-1",
    );
    await firstEnteredPromise;
    const p2 = service.acceptForwardedOrder(
      ingested.mirrorOrderId,
      "drv-demo-001",
      "req-svc-conc-2",
    );
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(acceptCalls).toBe(1);
    expect(r1.outcome).toBe("accept_pending");
    expect(r2.outcome).toBe("accept_pending");
    expect(
      service.getCanonicalAcceptRequestId(
        ingested.mirrorOrderId,
        "drv-demo-001",
      ),
    ).toBe("req-svc-conc-1");

    await service.broadcastOrder(ingested.mirrorOrderId, {
      candidateDriverIds: ["drv-demo-001"],
    });
    const r3 = await service.acceptForwardedOrder(
      ingested.mirrorOrderId,
      "drv-demo-001",
      "req-svc-rebcast-3",
    );
    expect(acceptCalls).toBe(2);
    expect(r3.outcome).toBe("accept_pending");
    expect(
      service.getCanonicalAcceptRequestId(
        ingested.mirrorOrderId,
        "drv-demo-001",
      ),
    ).toBe("req-svc-rebcast-3");
  });

  it("enforces scoped matching suppression via VehicleEligibilityService during forwarded broadcast (R5-A)", async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    let dbRows: Array<Record<string, unknown>> = [
      {
        source_incident_id: "MANUAL-DRTS-ONLY",
        driver_id: "drv-demo-001",
        active: true,
        reason_code: "manual_ops_hold",
        expires_at: future,
        lifted_at: null,
        updated_at: new Date().toISOString(),
        record: {
          sourceIncidentId: "MANUAL-DRTS-ONLY",
          driverId: "drv-demo-001",
          active: true,
          reasonCode: "manual_ops_hold",
          platformCode: "drts",
          expiresAt: future,
          liftedAt: null,
        },
      },
    ];
    const auditNotificationService = new AuditNotificationService();
    const registry = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async (driverId?: string) =>
          !driverId || driverId === "drv-demo-001" ? dbRows : [],
      } as never,
    );
    const vehicleEligibilityService = new VehicleEligibilityService(
      registry,
      auditNotificationService,
    );
    const listEligibleSupplySpy = vi.spyOn(
      vehicleEligibilityService,
      "listEligibleSupply",
    );
    const service = new ForwarderService(
      registry,
      auditNotificationService,
      [new GrabTaiwanAdapter()],
      undefined,
      undefined,
      vehicleEligibilityService,
    );
    await service.onModuleInit();

    const grabOrderAllowed = await service.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-r5a-drts-hold-allow",
      payload: { serviceBucket: "standard_taxi" },
    });
    const allowedBroadcast = await service.broadcastOrder(
      grabOrderAllowed.mirrorOrderId,
      { candidateDriverIds: [] },
    );
    expect(allowedBroadcast.candidateDriverIds).toContain("drv-demo-001");
    expect(listEligibleSupplySpy).toHaveBeenCalledTimes(1);

    // Switching the suppression to grab_taiwan blocks broadcast for drv-demo-001
    dbRows = [
      {
        source_incident_id: "MANUAL-GRAB-ONLY",
        driver_id: "drv-demo-001",
        active: true,
        reason_code: "manual_ops_hold",
        expires_at: future,
        lifted_at: null,
        updated_at: new Date().toISOString(),
        record: {
          sourceIncidentId: "MANUAL-GRAB-ONLY",
          driverId: "drv-demo-001",
          active: true,
          reasonCode: "manual_ops_hold",
          platformCode: GRAB_TAIWAN_PLATFORM_CODE,
          expiresAt: future,
          liftedAt: null,
        },
      },
    ];
    await expect(
      service.broadcastOrder(grabOrderAllowed.mirrorOrderId, {
        candidateDriverIds: ["drv-demo-001"],
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        error: expect.objectContaining({
          code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
        }),
      }),
    });
    expect(listEligibleSupplySpy).toHaveBeenCalledTimes(2);

    // Fallback path without VehicleEligibilityService calls RegulatoryRegistryService.getEligibleCandidates
    const getEligibleCandidatesSpy = vi.spyOn(
      registry,
      "getEligibleCandidates",
    );
    const fallbackService = new ForwarderService(
      registry,
      auditNotificationService,
      [new GrabTaiwanAdapter()],
    );
    await fallbackService.onModuleInit();
    const fallbackOrder = await fallbackService.ingestExternalOrder({
      platformCode: GRAB_TAIWAN_PLATFORM_CODE,
      externalOrderId: "grab-r6i-fallback",
      payload: { serviceBucket: "standard_taxi" },
    });
    await expect(
      fallbackService.broadcastOrder(fallbackOrder.mirrorOrderId, {
        candidateDriverIds: ["drv-demo-001"],
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        error: expect.objectContaining({
          code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
        }),
      }),
    });
    expect(getEligibleCandidatesSpy).toHaveBeenCalledTimes(1);
  });
});
