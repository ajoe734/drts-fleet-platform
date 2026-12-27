import { randomUUID } from "node:crypto";
import { EventEmitter2 } from "@nestjs/event-emitter";
import type { CreateOwnedOrderCommand } from "@drts/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../src/common/api-envelope";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { DatabaseService } from "../../src/common/db";
import { IdempotencyRepository } from "../../src/common/idempotency/idempotency.repository";
import { IdempotencyService } from "../../src/common/idempotency/idempotency.service";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { OwnedMobilityController } from "../../src/modules/owned-mobility/owned-mobility.controller";
import { OwnedMobilityRepository } from "../../src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";

// Runs against the formally migrated PostgreSQL schema (`pnpm db:migrate`).
// No custom DDL, replacement schema, or mocked persistence/idempotency logic.
const MUST_RUN_PG =
  Boolean(process.env.DATABASE_URL) ||
  (process.env.GITHUB_ACTIONS === "true" &&
    process.env.GITHUB_JOB === "integration");

describe.runIf(MUST_RUN_PG)(
  "Passenger order creation durable PostgreSQL integration",
  () => {
    const databases: DatabaseService[] = [];
    const createdPhones = new Set<string>();
    const createdOrderIds = new Set<string>();
    const createdIdempotencyKeys = new Set<string>();

    function openDatabase() {
      expect(
        process.env.DATABASE_URL,
        "PostgreSQL integration requires migrated DATABASE_URL",
      ).toBeTruthy();
      const database = new DatabaseService();
      databases.push(database);
      expect(database.isEnabled()).toBe(true);
      return database;
    }

    function buildStack(database: DatabaseService) {
      const auditService = new AuditNotificationService();
      const callcenterService = new CallcenterService(auditService);
      const emitter = new EventEmitter2();
      const taskEventsService = new OwnedMobilityTaskEventsService(emitter);
      const opsDispatchEventsService = new OpsDispatchEventsService(emitter);
      const publishOrderCreatedSpy = vi.spyOn(
        opsDispatchEventsService,
        "publishOrderCreated",
      );
      const repository = new OwnedMobilityRepository(database);
      const idempotencyRepository = new IdempotencyRepository(database);
      const idempotencyService = new IdempotencyService(idempotencyRepository);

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

      const controller = new OwnedMobilityController(
        service,
        idempotencyService,
      );

      return {
        database,
        auditService,
        publishOrderCreatedSpy,
        repository,
        idempotencyRepository,
        service,
        controller,
      };
    }

    function buildFixtureInput(label: string) {
      const marker = randomUUID();
      const phone = `0999-${label}-${marker.slice(0, 8)}`;
      const idempotencyKey = `pax-durable-${label}-${marker}`;
      createdPhones.add(phone);
      createdIdempotencyKeys.add(idempotencyKey);

      const identity: BootstrapRequestIdentity = {
        authMode: "jwt_bearer",
        realm: "partner",
        actorType: "referral_passenger",
        actorId: `pax-durable-actor-${marker}`,
        tenantId: null,
        roleFamilies: ["partner"],
        roles: ["referral_passenger"],
        scopes: [],
        requestId: `req-${label}-${marker}`,
      };

      const command: CreateOwnedOrderCommand = {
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
          passengerId: identity.actorId!,
          name: `Durable PG Passenger ${label}`,
          phone,
        },
      };

      return { marker, phone, idempotencyKey, identity, command };
    }

    async function countOrdersByPhone(
      database: DatabaseService,
      phone: string,
    ): Promise<number> {
      const result = await database.query<{ cnt: string }>(
        `
          SELECT count(*)::text AS cnt
          FROM ops.phase1_owned_orders
          WHERE record->'passenger'->>'phone' = $1
        `,
        [phone],
      );
      return Number(result.rows[0]?.cnt ?? "0");
    }

    function getCreateOrderAudits(auditService: AuditNotificationService) {
      return auditService
        .getAuditLogsSnapshot()
        .filter(
          (entry) => entry.actionName === "create_owned_standard_taxi_order",
        );
    }

    function getTraceLogs(service: OwnedMobilityService) {
      return (
        service as unknown as {
          dispatchTraceLogs: Array<{ orderId: string; eventType: string }>;
        }
      ).dispatchTraceLogs;
    }

    function injectSingleQueryFailure(
      database: DatabaseService,
      sqlSubstring: string,
      errorMessage: string,
      pgCode: string,
    ) {
      const isTarget = (text: unknown) =>
        String((text as { text?: string })?.text ?? text).includes(
          sqlSubstring,
        );
      let injected = 0;
      const createFailure = () => {
        injected += 1;
        return Object.assign(new Error(errorMessage), { code: pgCode });
      };

      const originalQuery = database.query.bind(database);
      vi.spyOn(database, "query").mockImplementation((async (
        text: string,
        values?: unknown[],
      ) => {
        if (!injected && isTarget(text)) {
          throw createFailure();
        }
        return originalQuery(text, values);
      }) as typeof database.query);

      // Also cover transactional writes executed via a pooled client.
      const originalConnect = database.connect.bind(database);
      vi.spyOn(database, "connect").mockImplementation((async () => {
        const client = await originalConnect();
        const originalClientQuery = client.query.bind(client) as (
          ...args: unknown[]
        ) => unknown;
        const originalRelease = client.release.bind(client);
        (client as unknown as { query: unknown }).query = (
          ...args: unknown[]
        ) =>
          !injected && isTarget(args[0])
            ? Promise.reject(createFailure())
            : originalClientQuery(...args);
        client.release = ((err?: Error | boolean) => {
          (client as unknown as { query: unknown }).query = originalClientQuery;
          originalRelease(err);
        }) as typeof client.release;
        return client;
      }) as typeof database.connect);

      return { getInjectedCount: () => injected };
    }

    afterEach(async () => {
      vi.restoreAllMocks();
      const cleanupDb = openDatabase();
      try {
        if (createdPhones.size > 0) {
          const phoneRows = await cleanupDb.query<{ order_id: string }>(
            `
              SELECT order_id
              FROM ops.phase1_owned_orders
              WHERE record->'passenger'->>'phone' = ANY($1::text[])
            `,
            [Array.from(createdPhones)],
          );
          for (const row of phoneRows.rows) {
            createdOrderIds.add(row.order_id);
          }
        }

        if (createdOrderIds.size > 0) {
          const orderIds = Array.from(createdOrderIds);
          await cleanupDb.query(
            `DELETE FROM ops.phase1_dispatch_trace_logs WHERE order_id = ANY($1::text[])`,
            [orderIds],
          );
          await cleanupDb.query(
            `DELETE FROM ops.phase1_owned_orders WHERE order_id = ANY($1::text[])`,
            [orderIds],
          );
        }

        if (createdIdempotencyKeys.size > 0) {
          await cleanupDb.query(
            `
              DELETE FROM ops.idempotency_records
              WHERE scope = 'orders:passenger_create'
                AND idempotency_key = ANY($1::text[])
            `,
            [Array.from(createdIdempotencyKeys)],
          );
        }
      } finally {
        createdPhones.clear();
        createdOrderIds.clear();
        createdIdempotencyKeys.clear();
        while (databases.length > 0) {
          const db = databases.pop()!;
          await db.onModuleDestroy();
        }
      }
    });

    it("waits for real PostgreSQL write before returning 201 so an independent reader finds the order immediately", async () => {
      const writerDb = openDatabase();
      const readerDb = openDatabase();
      const writer = buildStack(writerDb);
      const reader = buildStack(readerDb);
      const { phone, idempotencyKey, identity, command } =
        buildFixtureInput("delayed");

      const originalPersistOrderWorkflow =
        writer.repository.persistOrderWorkflow.bind(writer.repository);
      let persistCalls = 0;
      let persistDone!: Promise<void>;
      vi.spyOn(writer.repository, "persistOrderWorkflow").mockImplementation(
        async (executor, changes) => {
          persistCalls += 1;
          const work = (async () => {
            await new Promise((resolve) => setTimeout(resolve, 150));
            await originalPersistOrderWorkflow(executor, changes);
          })();
          persistDone = work;
          await work;
        },
      );

      const startedAt = Date.now();
      const created = await writer.controller.createOwnedOrder(
        command,
        identity,
        identity.requestId!,
        undefined,
        idempotencyKey,
      );
      const elapsedMs = Date.now() - startedAt;
      const orderId = created.data.orderId;
      createdOrderIds.add(orderId);

      let immediateReadError: string | null = null;
      let readBack:
        | Awaited<ReturnType<OwnedMobilityController["getOrder"]>>
        | undefined;
      try {
        readBack = await reader.controller.getOrder(orderId, "req-read-early");
      } catch (error) {
        immediateReadError =
          error instanceof ApiRequestError
            ? `${error.getStatus()} ${error.code}`
            : String(error);
      }

      // Ensure background write completes before assertions/cleanup.
      await persistDone;

      expect(persistCalls).toBe(1);

      expect(
        immediateReadError,
        `POST orders returned in ${elapsedMs}ms before PG commit; immediate independent GET orders/${orderId} failed with ${immediateReadError}`,
      ).toBeNull();
      expect(elapsedMs).toBeGreaterThanOrEqual(120);
      expect(readBack?.data).toMatchObject({
        orderId,
        orderNo: created.data.orderNo,
        status: "ready_for_dispatch",
      });

      const idemRow = await writerDb.query<{
        status: string;
        status_code: number;
      }>(
        `
          SELECT status, status_code
          FROM ops.idempotency_records
          WHERE scope = 'orders:passenger_create' AND idempotency_key = $1
        `,
        [idempotencyKey],
      );
      expect(idemRow.rows).toEqual([{ status: "completed", status_code: 201 }]);
      expect(await countOrdersByPhone(readerDb, phone)).toBe(1);
    });

    it("rejects POST orders on PostgreSQL write failure, leaves zero residue, allows same-key retry, and replays after success", async () => {
      const writerDb = openDatabase();
      const readerDb = openDatabase();
      const writer = buildStack(writerDb);
      const reader = buildStack(readerDb);
      const { phone, idempotencyKey, identity, command } =
        buildFixtureInput("failure");

      const failureInjector = injectSingleQueryFailure(
        writerDb,
        "phase1_owned_orders",
        "simulated pg write error",
        "40001",
      );

      let firstCallError: unknown = null;
      try {
        const early = await writer.controller.createOwnedOrder(
          command,
          identity,
          identity.requestId!,
          undefined,
          idempotencyKey,
        );
        createdOrderIds.add(early.data.orderId);
      } catch (error) {
        firstCallError = error;
      }

      expect(
        firstCallError,
        "POST orders must reject when PostgreSQL rejects the order write instead of returning 201",
      ).toBeInstanceOf(Error);
      expect((firstCallError as Error).message).toContain(
        "simulated pg write error",
      );
      expect(failureInjector.getInjectedCount()).toBe(1);
      expect(writer.service.listOrders()).toHaveLength(0);
      expect(getTraceLogs(writer.service)).toHaveLength(0);
      expect(getCreateOrderAudits(writer.auditService)).toHaveLength(0);
      expect(writer.publishOrderCreatedSpy).not.toHaveBeenCalled();
      expect(await countOrdersByPhone(readerDb, phone)).toBe(0);

      const idemAfterFail = await readerDb.query(
        `
          SELECT 1
          FROM ops.idempotency_records
          WHERE scope = 'orders:passenger_create' AND idempotency_key = $1
        `,
        [idempotencyKey],
      );
      expect(idemAfterFail.rows).toHaveLength(0);

      const retried = await writer.controller.createOwnedOrder(
        command,
        identity,
        `${identity.requestId!}-retry`,
        undefined,
        idempotencyKey,
      );
      createdOrderIds.add(retried.data.orderId);

      const readBack = await reader.controller.getOrder(
        retried.data.orderId,
        "req-read-retry",
      );
      expect(readBack.data).toMatchObject({
        orderId: retried.data.orderId,
        orderNo: retried.data.orderNo,
        status: "ready_for_dispatch",
      });
      expect(await countOrdersByPhone(readerDb, phone)).toBe(1);

      const replayed = await writer.controller.createOwnedOrder(
        command,
        identity,
        `${identity.requestId!}-replay`,
        undefined,
        idempotencyKey,
      );
      expect(replayed.data.orderId).toBe(retried.data.orderId);
      expect(replayed.data.orderNo).toBe(retried.data.orderNo);
      expect(await countOrdersByPhone(readerDb, phone)).toBe(1);
    });

    it("creates only one order in PostgreSQL for concurrent requests sharing the same idempotency key", async () => {
      const writerDb = openDatabase();
      const readerDb = openDatabase();
      const writer = buildStack(writerDb);
      const reader = buildStack(readerDb);
      const { phone, idempotencyKey, identity, command } =
        buildFixtureInput("concurrent");

      const originalPersistOrderWorkflow =
        writer.repository.persistOrderWorkflow.bind(writer.repository);
      let firstWrite = true;
      let interceptedWrites = 0;
      const pendingWrites: Promise<void>[] = [];
      vi.spyOn(writer.repository, "persistOrderWorkflow").mockImplementation(
        async (executor, changes) => {
          interceptedWrites += 1;
          const work = (async () => {
            if (firstWrite) {
              firstWrite = false;
              await new Promise((resolve) => setTimeout(resolve, 150));
            }
            await originalPersistOrderWorkflow(executor, changes);
          })();
          pendingWrites.push(work);
          await work;
        },
      );

      const [res1, res2] = await Promise.allSettled([
        writer.controller.createOwnedOrder(
          command,
          identity,
          `${identity.requestId!}-1`,
          undefined,
          idempotencyKey,
        ),
        writer.controller.createOwnedOrder(
          command,
          identity,
          `${identity.requestId!}-2`,
          undefined,
          idempotencyKey,
        ),
      ]);

      const fulfilled = [res1, res2].filter(
        (
          entry,
        ): entry is PromiseFulfilledResult<
          Awaited<ReturnType<OwnedMobilityController["createOwnedOrder"]>>
        > => entry.status === "fulfilled",
      );
      const rejected = [res1, res2].filter(
        (entry): entry is PromiseRejectedResult => entry.status === "rejected",
      );

      expect(fulfilled.length).toBeGreaterThanOrEqual(1);
      const primaryOrderId = fulfilled[0]!.value.data.orderId;
      for (const entry of fulfilled) {
        createdOrderIds.add(entry.value.data.orderId);
        expect(entry.value.data.orderId).toBe(primaryOrderId);
      }
      for (const entry of rejected) {
        expect(entry.reason).toBeInstanceOf(ApiRequestError);
        expect((entry.reason as ApiRequestError).getStatus()).toBe(409);
        expect((entry.reason as ApiRequestError).code).toBe(
          "IDEMPOTENCY_IN_PROGRESS",
        );
      }

      try {
        const readBack = await reader.controller.getOrder(
          primaryOrderId,
          "req-read-concurrent",
        );
        expect(readBack.data).toMatchObject({
          orderId: primaryOrderId,
          status: "ready_for_dispatch",
        });
      } finally {
        await Promise.allSettled(pendingWrites);
      }
      expect(interceptedWrites).toBe(1);
      expect(await countOrdersByPhone(readerDb, phone)).toBe(1);
    });

    it("rolls back the order row when dispatch trace log insert fails, so same-key retry creates exactly one order", async () => {
      const writerDb = openDatabase();
      const readerDb = openDatabase();
      const writer = buildStack(writerDb);
      const reader = buildStack(readerDb);
      const { phone, idempotencyKey, identity, command } =
        buildFixtureInput("trace-rollback");

      const failureInjector = injectSingleQueryFailure(
        writerDb,
        "phase1_dispatch_trace_logs",
        "simulated trace log write error",
        "57P01",
      );

      let firstCallError: unknown = null;
      try {
        const early = await writer.controller.createOwnedOrder(
          command,
          identity,
          identity.requestId!,
          undefined,
          idempotencyKey,
        );
        createdOrderIds.add(early.data.orderId);
      } catch (error) {
        firstCallError = error;
      }

      expect(firstCallError).toBeInstanceOf(Error);
      expect((firstCallError as Error).message).toContain(
        "simulated trace log write error",
      );
      expect(failureInjector.getInjectedCount()).toBe(1);
      expect(writer.service.listOrders()).toHaveLength(0);
      expect(getTraceLogs(writer.service)).toHaveLength(0);
      expect(getCreateOrderAudits(writer.auditService)).toHaveLength(0);
      expect(writer.publishOrderCreatedSpy).not.toHaveBeenCalled();

      expect(
        await countOrdersByPhone(readerDb, phone),
        "partial order write must roll back when trace log insert fails",
      ).toBe(0);
      const listedAfterFailure = (
        await reader.service.listOrdersForRead()
      ).filter((order) => order.passenger.phone === phone);
      expect(listedAfterFailure).toHaveLength(0);

      const idemAfterFail = await readerDb.query(
        `
          SELECT 1
          FROM ops.idempotency_records
          WHERE scope = 'orders:passenger_create' AND idempotency_key = $1
        `,
        [idempotencyKey],
      );
      expect(idemAfterFail.rows).toHaveLength(0);

      const retried = await writer.controller.createOwnedOrder(
        command,
        identity,
        `${identity.requestId!}-retry`,
        undefined,
        idempotencyKey,
      );
      createdOrderIds.add(retried.data.orderId);

      const readBack = await reader.controller.getOrder(
        retried.data.orderId,
        "req-read-retry",
      );
      expect(readBack.data).toMatchObject({
        orderId: retried.data.orderId,
        orderNo: retried.data.orderNo,
        status: "ready_for_dispatch",
      });
      expect(await countOrdersByPhone(readerDb, phone)).toBe(1);

      const traceCount = await readerDb.query<{ cnt: string }>(
        `
          SELECT count(*)::text AS cnt
          FROM ops.phase1_dispatch_trace_logs
          WHERE order_id = $1
        `,
        [retried.data.orderId],
      );
      expect(Number(traceCount.rows[0]?.cnt ?? "0")).toBe(1);

      const replayed = await writer.controller.createOwnedOrder(
        command,
        identity,
        `${identity.requestId!}-replay`,
        undefined,
        idempotencyKey,
      );
      expect(replayed.data.orderId).toBe(retried.data.orderId);
      expect(replayed.data.orderNo).toBe(retried.data.orderNo);
      expect(await countOrdersByPhone(readerDb, phone)).toBe(1);
    });
  },
);
