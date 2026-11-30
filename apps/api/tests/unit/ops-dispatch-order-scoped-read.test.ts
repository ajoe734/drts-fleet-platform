import { afterEach, describe, expect, it, vi } from "vitest";
import { OwnedMobilityRepository } from "../../src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityController } from "../../src/modules/owned-mobility/owned-mobility.controller";
import { ApiClient } from "../../../../packages/api-client/src/index";
import { deepToSnakeCase } from "../../src/common/snake-case.interceptor";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
import {
  buildOwnedMobilityServiceForTest,
  createTestPassengerOrder,
} from "../../../../tests/unit/system-remediation/sr-qa-dispatch-001/test-support";

// Query transport is mocked; these verify production query boundaries and
// service/controller mapping, not execution against Postgres.
describe("ordinary dispatch exact-order reads", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it("passes an exact order predicate and parameters to both authority tables", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const repository = new OwnedMobilityRepository({
      isEnabled: () => true,
      query,
    } as never);
    await repository.listDispatchJobsForRead(undefined, "order-one");
    await repository.listDriverTasksForRead("order-one");
    expect(query).toHaveBeenCalledTimes(2);
    for (const [sql, values] of query.mock.calls) {
      expect(sql).toMatch(/WHERE order_id = \$1/);
      expect(sql).not.toMatch(/LIMIT/i);
      expect(values).toEqual(["order-one"]);
    }
  });
  it("filters memory reads before exposing another order's jobs and tasks", async () => {
    const { service } = buildOwnedMobilityServiceForTest({
      candidates: [
        {
          driverId: "driver-one",
          vehicleId: "vehicle-one",
          etaMinutes: 2,
          operatingArea: "north",
          serviceBuckets: ["standard_taxi"],
        },
      ],
    });
    const first = await createTestPassengerOrder(service);
    const second = await createTestPassengerOrder(service);
    const firstJob = await service.dispatchOrder(first.orderId, {
      mode: "auto",
    });
    const secondJob = await service.dispatchOrder(second.orderId, {
      mode: "auto",
    });
    await service.assignDispatch({
      dispatchJobId: firstJob.dispatchJobId,
      driverId: "driver-one",
      vehicleId: "vehicle-one",
    });
    await service.assignDispatch({
      dispatchJobId: secondJob.dispatchJobId,
      driverId: "driver-two",
      vehicleId: "vehicle-two",
    });
    const controller = new OwnedMobilityController(service, {} as never);
    const jobs = (
      await controller.listDispatchJobs(undefined, undefined, first.orderId)
    ).data.items;
    const tasks = (
      await controller.listDriverTasks(
        null,
        undefined,
        undefined,
        first.orderId,
      )
    ).data.items;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.orderId).toBe(first.orderId);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.orderId).toBe(first.orderId);
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      paths.push(url.pathname + url.search);
      expect(url.searchParams.get("orderId")).toBe(first.orderId);
      const envelope =
        url.pathname === "/api/dispatch/tasks"
          ? await controller.listDispatchJobs(
              undefined,
              undefined,
              url.searchParams.get("orderId")!,
            )
          : await controller.listDriverTasks(
              null,
              undefined,
              undefined,
              url.searchParams.get("orderId")!,
            );
      return Response.json(deepToSnakeCase(envelope));
    });
    const client = new ApiClient({
      baseUrl: "https://ordinary-scoped.example.test",
    });
    expect(
      await client.listDispatchJobs({ orderId: first.orderId }),
    ).toMatchObject([{ orderId: first.orderId }]);
    expect(
      await client.listDriverTasks({ orderId: first.orderId }),
    ).toMatchObject([{ orderId: first.orderId }]);
    expect(paths).toEqual([
      `/api/dispatch/tasks?orderId=${first.orderId}`,
      `/api/driver/tasks?orderId=${first.orderId}`,
    ]);
    const driver = {
      realm: "driver",
      actorType: "driver_user",
      actorId: "driver-two",
    } as BootstrapRequestIdentity;
    expect(
      (
        await controller.listDriverTasks(
          driver,
          undefined,
          undefined,
          first.orderId,
        )
      ).data.items,
    ).toEqual([]);
    await expect(
      controller.listDriverTasks(
        driver,
        "driver-one",
        undefined,
        first.orderId,
      ),
    ).rejects.toMatchObject({ status: 403, code: "DRIVER_IDENTITY_MISMATCH" });
    expect(
      (await controller.listDispatchJobs(undefined, undefined, "missing-order"))
        .data.items,
    ).toEqual([]);
    expect(
      (
        await controller.listDriverTasks(
          null,
          undefined,
          undefined,
          "missing-order",
        )
      ).data.items,
    ).toEqual([]);
  });
  it("reads committed scoped rows on a cold consumer and propagates storage failure", async () => {
    const producer = buildOwnedMobilityServiceForTest({
      candidates: [],
    }).service;
    const order = await createTestPassengerOrder(producer);
    const command = await producer.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    await producer.assignDispatch({
      dispatchJobId: command.dispatchJobId,
      driverId: "cold-driver",
      vehicleId: "cold-vehicle",
    });
    const task = producer.listDriverTasks()[0]!;
    const job = producer
      .listDispatchJobs()
      .find((job) => job.dispatchJobId === command.dispatchJobId)!;
    const consumer = buildOwnedMobilityServiceForTest({
      candidates: [],
    }).service;
    const query = vi.fn(async (sql: string) => ({
      rows: sql.includes("phase1_dispatch_jobs")
        ? [{ record: job }]
        : sql.includes("phase1_driver_tasks")
          ? [{ record: task }]
          : sql.includes("phase1_owned_orders")
            ? [{ record: order }]
            : [],
    }));
    const repository = new OwnedMobilityRepository({
      isEnabled: () => true,
      query,
    } as never);
    Object.assign(consumer, { ownedMobilityRepository: repository });
    expect(consumer.listDispatchJobs()).toEqual([]);
    expect(
      await consumer.listDispatchJobsForRead(undefined, order.orderId),
    ).toMatchObject([
      { dispatchJobId: job.dispatchJobId, orderId: order.orderId },
    ]);
    expect(query.mock.calls[0]![0]).toContain("WHERE order_id = $1");
    expect(consumer.listDriverTasks()).toEqual([]);
    expect(await consumer.listDriverTasksForRead(order.orderId)).toMatchObject([
      { taskId: task.taskId, orderId: order.orderId },
    ]);
    expect(query.mock.calls[2]![0]).toContain("WHERE order_id = $1");
    query.mockRejectedValueOnce(new Error("database read unavailable"));
    await expect(
      consumer.listDispatchJobsForRead(undefined, order.orderId),
    ).rejects.toThrow("database read unavailable");
    query.mockRejectedValueOnce(new Error("task storage unavailable"));
    await expect(
      consumer.listDriverTasksForRead(order.orderId),
    ).rejects.toThrow("task storage unavailable");
  });
});
