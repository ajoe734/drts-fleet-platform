import { EventEmitter2 } from "@nestjs/event-emitter";
import type {
  CreateOwnedOrderCommand,
  OwnedOrderRecord,
} from "@drts/contracts";
import { describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../src/common/idempotency";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { OwnedMobilityController } from "../../src/modules/owned-mobility/owned-mobility.controller";
import type { OwnedMobilityRepository } from "../../src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";

const PASSENGER_IDENTITY: BootstrapRequestIdentity = {
  authMode: "jwt_bearer",
  realm: "partner",
  actorType: "referral_passenger",
  actorId: "passenger-durable-unit-001",
  tenantId: null,
  roleFamilies: ["partner"],
  roles: ["referral_passenger"],
  scopes: [],
  requestId: "req-durable-unit-001",
};

const ORDER_COMMAND: CreateOwnedOrderCommand = {
  pickup: {
    address: "Taipei 101, Section 5, Xinyi Rd",
    lat: 25.0339,
    lng: 121.5645,
  },
  dropoff: {
    address: "Taipei Main Station, Zhongzheng Dist",
    lat: 25.0478,
    lng: 121.517,
  },
  passenger: {
    passengerId: "passenger-durable-unit-001",
    name: "Durable Unit Passenger",
    phone: "0912000111",
  },
};

function flushEventLoop() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function getCreateOrderAudits(auditService: AuditNotificationService) {
  return auditService
    .getAuditLogsSnapshot()
    .filter((entry) => entry.actionName === "create_owned_standard_taxi_order");
}

function getTraceLogs(service: OwnedMobilityService) {
  return (
    service as unknown as {
      dispatchTraceLogs: Array<{ orderId: string; eventType: string }>;
    }
  ).dispatchTraceLogs;
}

function createHarness(
  persistImpl: (
    payload: { orders?: OwnedOrderRecord[]; dispatchTraceLogs?: unknown[] },
    committedOrders: Map<string, OwnedOrderRecord>,
  ) => Promise<void>,
) {
  const committedOrders = new Map<string, OwnedOrderRecord>();
  const auditService = new AuditNotificationService();
  const callcenterService = new CallcenterService(auditService);
  const emitter = new EventEmitter2();
  const taskEventsService = new OwnedMobilityTaskEventsService(emitter);
  const opsDispatchEventsService = new OpsDispatchEventsService(emitter);
  const publishOrderCreatedSpy = vi.spyOn(
    opsDispatchEventsService,
    "publishOrderCreated",
  );
  const idempotencyRepository = new IdempotencyRepository();
  const idempotencyService = new IdempotencyService(idempotencyRepository);

  const persistChangesMock = vi.fn(
    async (payload: {
      orders?: OwnedOrderRecord[];
      dispatchTraceLogs?: unknown[];
    }) => {
      await persistImpl(payload, committedOrders);
    },
  );
  const persistOrderWorkflowMock = vi.fn(
    async (
      _executor: unknown,
      payload: { orders?: OwnedOrderRecord[]; dispatchTraceLogs?: unknown[] },
    ) => {
      await persistImpl(payload, committedOrders);
    },
  );
  const withTransactionMock = vi.fn(
    async <T>(work: (tx: unknown) => Promise<T>) => work({ txId: "mock-tx" }),
  );
  const reportPersistenceFailureMock = vi.fn();

  const repository = {
    isEnabled: () => true,
    findOrderById: vi.fn(async (orderId: string) => {
      const stored = committedOrders.get(orderId);
      return stored ? structuredClone(stored) : null;
    }),
    persistChanges: persistChangesMock,
    persistOrderWorkflow: persistOrderWorkflowMock,
    withTransaction: withTransactionMock,
    reportPersistenceFailure: reportPersistenceFailureMock,
  } as unknown as OwnedMobilityRepository;

  const service = new OwnedMobilityService(
    {} as never,
    auditService,
    callcenterService,
    taskEventsService,
    opsDispatchEventsService,
    repository,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    idempotencyService,
  );

  const controller = new OwnedMobilityController(service, idempotencyService);

  return {
    committedOrders,
    auditService,
    publishOrderCreatedSpy,
    idempotencyRepository,
    persistChangesMock,
    persistOrderWorkflowMock,
    withTransactionMock,
    reportPersistenceFailureMock,
    service,
    controller,
  };
}

describe("Passenger order creation durability (unit)", () => {
  it("does not return 201 before deferred DB write completes, and GET succeeds immediately after 201", async () => {
    let resolveWrite!: () => void;
    let pendingPayload: {
      orders?: OwnedOrderRecord[];
      dispatchTraceLogs?: unknown[];
    } | null = null;

    const harness = createHarness(async (payload, committedOrders) => {
      pendingPayload = payload;
      await new Promise<void>((resolve) => {
        resolveWrite = () => {
          for (const order of payload.orders ?? []) {
            committedOrders.set(order.orderId, structuredClone(order));
          }
          resolve();
        };
      });
    });

    let settled = false;
    let resolvedResponse:
      | Awaited<ReturnType<OwnedMobilityController["createOwnedOrder"]>>
      | undefined;

    const createPromise = harness.controller
      .createOwnedOrder(
        ORDER_COMMAND,
        PASSENGER_IDENTITY,
        "req-deferred-1",
        undefined,
        "idem-deferred-1",
      )
      .then((response) => {
        settled = true;
        resolvedResponse = response;
        return response;
      });

    await flushEventLoop();
    await flushEventLoop();

    expect(harness.withTransactionMock).toHaveBeenCalledTimes(1);
    expect(harness.persistOrderWorkflowMock).toHaveBeenCalledTimes(1);
    expect(harness.persistChangesMock).not.toHaveBeenCalled();
    expect(pendingPayload).not.toBeNull();
    expect(pendingPayload?.orders).toHaveLength(1);
    expect(pendingPayload?.dispatchTraceLogs).toHaveLength(1);

    if (settled && resolvedResponse) {
      let readStatus = "unknown";
      try {
        await harness.controller.getOrder(
          resolvedResponse.data.orderId,
          "req-get-early",
        );
        readStatus = "200";
      } catch (error) {
        if (error instanceof ApiRequestError) {
          readStatus = `${error.getStatus()} ${error.code}`;
        } else {
          readStatus = String(error);
        }
      }
      resolveWrite();
      await createPromise;
      expect.fail(
        `POST orders returned early (201) before DB write resolved; immediate GET orders/${resolvedResponse.data.orderId} returned ${readStatus}`,
      );
    }

    expect(settled).toBe(false);
    expect(harness.service.listOrders()).toHaveLength(0);
    expect(getTraceLogs(harness.service)).toHaveLength(0);
    expect(getCreateOrderAudits(harness.auditService)).toHaveLength(0);
    expect(harness.publishOrderCreatedSpy).not.toHaveBeenCalled();

    resolveWrite();
    const created = await createPromise;
    const orderId = created.data.orderId;

    const storedIdempotency = await harness.idempotencyRepository.findByKey(
      "orders:passenger_create",
      "idem-deferred-1",
    );
    expect(storedIdempotency).toMatchObject({
      status: "completed",
      statusCode: 201,
    });

    const readBack = await harness.controller.getOrder(
      orderId,
      "req-get-after",
    );
    expect(readBack.data).toMatchObject({
      orderId,
      orderNo: created.data.orderNo,
      status: "ready_for_dispatch",
    });

    expect(harness.service.listOrders()).toHaveLength(1);
    expect(getTraceLogs(harness.service)).toHaveLength(1);
    expect(getCreateOrderAudits(harness.auditService)).toHaveLength(1);
    expect(harness.publishOrderCreatedSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects POST orders on DB write failure with zero residue, allows same-key retry, and replays after success", async () => {
    let callCount = 0;
    const simulatedError = new Error("simulated db write failure");

    const harness = createHarness(async (payload, committedOrders) => {
      callCount += 1;
      if (callCount === 1) {
        throw simulatedError;
      }
      for (const order of payload.orders ?? []) {
        committedOrders.set(order.orderId, structuredClone(order));
      }
    });

    await expect(
      harness.controller.createOwnedOrder(
        ORDER_COMMAND,
        PASSENGER_IDENTITY,
        "req-fail-1",
        undefined,
        "idem-fail-1",
      ),
    ).rejects.toThrow("simulated db write failure");

    expect(harness.reportPersistenceFailureMock).toHaveBeenCalledTimes(1);
    expect(harness.reportPersistenceFailureMock).toHaveBeenCalledWith(
      simulatedError,
      "create_passenger_order",
    );
    expect(harness.service.listOrders()).toHaveLength(0);
    expect(getTraceLogs(harness.service)).toHaveLength(0);
    expect(getCreateOrderAudits(harness.auditService)).toHaveLength(0);
    expect(harness.publishOrderCreatedSpy).not.toHaveBeenCalled();

    const afterFailureIdem = await harness.idempotencyRepository.findByKey(
      "orders:passenger_create",
      "idem-fail-1",
    );
    expect(afterFailureIdem).toBeNull();

    const retried = await harness.controller.createOwnedOrder(
      ORDER_COMMAND,
      PASSENGER_IDENTITY,
      "req-retry-2",
      undefined,
      "idem-fail-1",
    );
    const readBack = await harness.controller.getOrder(
      retried.data.orderId,
      "req-get-retry",
    );
    expect(readBack.data).toMatchObject({
      orderId: retried.data.orderId,
      orderNo: retried.data.orderNo,
      status: "ready_for_dispatch",
    });
    expect(harness.service.listOrders()).toHaveLength(1);
    expect(harness.committedOrders.size).toBe(1);
    expect(getTraceLogs(harness.service)).toHaveLength(1);
    expect(getCreateOrderAudits(harness.auditService)).toHaveLength(1);
    expect(harness.publishOrderCreatedSpy).toHaveBeenCalledTimes(1);

    const replayed = await harness.controller.createOwnedOrder(
      ORDER_COMMAND,
      PASSENGER_IDENTITY,
      "req-replay-3",
      undefined,
      "idem-fail-1",
    );
    expect(replayed.data.orderId).toBe(retried.data.orderId);
    expect(replayed.data.orderNo).toBe(retried.data.orderNo);
    expect(harness.withTransactionMock).toHaveBeenCalledTimes(2);
    expect(harness.persistOrderWorkflowMock).toHaveBeenCalledTimes(2);
    expect(harness.persistChangesMock).not.toHaveBeenCalled();
    expect(harness.committedOrders.size).toBe(1);
  });

  it("direct service.createPassengerOrder with idempotencyKey awaits persistence and cleans up on failure", async () => {
    let callCount = 0;
    const harness = createHarness(async (payload, committedOrders) => {
      callCount += 1;
      if (callCount === 1) {
        throw new Error("simulated direct write failure");
      }
      for (const order of payload.orders ?? []) {
        committedOrders.set(order.orderId, structuredClone(order));
      }
    });

    await expect(
      harness.service.createPassengerOrder(
        ORDER_COMMAND,
        PASSENGER_IDENTITY,
        "req-direct-fail",
        undefined,
        "idem-direct-1",
      ),
    ).rejects.toThrow("simulated direct write failure");

    expect(harness.service.listOrders()).toHaveLength(0);
    expect(getTraceLogs(harness.service)).toHaveLength(0);
    expect(getCreateOrderAudits(harness.auditService)).toHaveLength(0);
    expect(harness.publishOrderCreatedSpy).not.toHaveBeenCalled();

    const retried = await harness.service.createPassengerOrder(
      ORDER_COMMAND,
      PASSENGER_IDENTITY,
      "req-direct-retry",
      undefined,
      "idem-direct-1",
    );
    expect(harness.committedOrders.has(retried.orderId)).toBe(true);
    expect(harness.withTransactionMock).toHaveBeenCalledTimes(2);
    expect(harness.persistOrderWorkflowMock).toHaveBeenCalledTimes(2);
    expect(harness.persistChangesMock).not.toHaveBeenCalled();
    expect(harness.service.listOrders()).toHaveLength(1);
    expect(getCreateOrderAudits(harness.auditService)).toHaveLength(1);
    expect(harness.publishOrderCreatedSpy).toHaveBeenCalledTimes(1);
  });
});
