import { HttpStatus } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "../../src/common/api-envelope";
import { OwnedMobilityRepository } from "../../src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityController } from "../../src/modules/owned-mobility/owned-mobility.controller";
import { ApiClient } from "../../../../packages/api-client/src/index";
import { deepToSnakeCase } from "../../src/common/snake-case.interceptor";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { RegulatoryRegistryController } from "../../src/modules/regulatory-registry/regulatory-registry.controller";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { RegulatoryRegistryRepository } from "../../src/modules/regulatory-registry/regulatory-registry.repository";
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
  it("reads only persisted selected drivers through SDK/controller/repository, retaining compliance decoration", async () => {
    const query = vi.fn();
    const repository = new RegulatoryRegistryRepository({
      isEnabled: () => true,
      query,
    } as never);
    const service = new RegulatoryRegistryService(
      {} as never,
      {} as never,
      { findProfileForDriver: () => null } as never,
      repository,
    );
    const startup = service.listDrivers();
    const selected = {
      ...startup[0]!,
      name: "Committed selected driver",
      licensesValid: false,
    };
    query.mockImplementation(async (sql: string, values: string[]) => ({
      rows: sql.includes("phase1_registry_drivers")
        ? values[0] === selected.driverId
          ? [{ record: selected }]
          : []
        : [
            {
              driver_id: selected.driverId,
              record: {
                active: true,
                liftedAt: null,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
            },
          ],
    }));
    const controller = new RegulatoryRegistryController(service);
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      paths.push(url.pathname + url.search);
      return Response.json(
        deepToSnakeCase(
          await controller.listDrivers(
            undefined,
            url.searchParams.get("driverIds") ?? undefined,
          ),
        ),
      );
    });
    const client = new ApiClient({
      baseUrl: "https://ordinary-scoped.example.test",
    });
    const rows = await client.listDrivers({
      driverIds: [selected.driverId, selected.driverId, "missing-driver"],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      driverId: selected.driverId,
      name: selected.name,
      licensesValid: false,
      dispatchEligible: false,
      eligibilityBlockedReasons: expect.arrayContaining([
        "licenses_invalid",
        "incident_matching_suppression",
      ]),
    });
    expect(
      new URL(
        paths[0]!,
        "https://ordinary-scoped.example.test",
      ).searchParams.get("driverIds"),
    ).toBe(`${selected.driverId},missing-driver`);
    expect(
      query.mock.calls.filter(([sql]) =>
        sql.includes("phase1_registry_drivers"),
      ),
    ).toHaveLength(2);
    for (const [sql, values] of query.mock.calls) {
      expect(sql).toMatch(/WHERE driver_id = \$1/);
      expect(sql).not.toContain("FOR UPDATE");
      expect([selected.driverId, "missing-driver"]).toContain(values[0]);
    }
    query.mockClear();
    expect(await client.listDrivers({ driverIds: [] })).toEqual([]);
    expect((await controller.listDrivers(undefined, "")).data.items).toEqual(
      [],
    );
    expect(query).not.toHaveBeenCalled();
    // Removing the selected row cannot revive its startup snapshot.
    query.mockResolvedValue({ rows: [] });
    expect(
      (await controller.listDrivers(undefined, selected.driverId)).data.items,
    ).toEqual([]);
    query.mockRejectedValueOnce(new Error("registry storage unavailable"));
    await expect(
      controller.listDrivers(undefined, selected.driverId),
    ).rejects.toThrow("registry storage unavailable");
    const cold = { ...selected, driverId: "committed-after-startup" };
    query.mockImplementation(async (sql: string) => {
      if (sql.includes("phase1_driver_matching_suppressions"))
        throw new Error("matching suppression storage unavailable");
      return { rows: [{ record: cold }] };
    });
    await expect(
      controller.listDrivers(undefined, cold.driverId),
    ).rejects.toThrow("matching suppression storage unavailable");
    query.mockImplementation(async (sql: string) => ({
      rows: sql.includes("phase1_registry_drivers") ? [{ record: cold }] : [],
    }));
    expect(
      service.listDrivers().some((driver) => driver.driverId === cold.driverId),
    ).toBe(false);
    expect(
      (await controller.listDrivers(undefined, cold.driverId)).data.items,
    ).toMatchObject([{ driverId: cold.driverId, name: cold.name }]);
    expect(() =>
      controller.listDrivers(undefined, [cold.driverId] as never),
    ).toThrow(
      expect.objectContaining({ status: 400, code: "INVALID_DRIVER_IDS" }),
    );
    query.mockResolvedValue({ rows: [] });
    // Existing unfiltered synchronous callers and HTTP clients keep their contract.
    expect(Array.isArray(service.listDrivers())).toBe(true);
    expect((await controller.listDrivers()).data.items).toHaveLength(
      startup.length,
    );
    vi.spyOn(repository, "isEnabled").mockReturnValue(false);
    expect(
      (await controller.listDrivers(undefined, startup[0]!.driverId)).data
        .items,
    ).toMatchObject([{ driverId: startup[0]!.driverId }]);
    expect(
      (await controller.listDrivers(undefined, "unknown-driver")).data.items,
    ).toEqual([]);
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
  it("preserves matching jobs whose service product is now inactive while propagating other errors", async () => {
    // Both jobs must still require live eligibility. Without initial supply
    // dispatch ends in no_supply and neither error path would be exercised.
    const { service } = buildOwnedMobilityServiceForTest({
      candidates: [
        {
          driverId: "initial-driver",
          vehicleId: "initial-vehicle",
          etaMinutes: 9,
          operatingArea: "taipei",
          serviceBuckets: ["standard_taxi"],
        },
      ],
    });
    const activeOrder = await createTestPassengerOrder(service);
    const inactiveOrder = await createTestPassengerOrder(service);
    const activeDispatch = await service.dispatchOrder(activeOrder.orderId, {
      mode: "auto",
    });
    const inactiveDispatch = await service.dispatchOrder(
      inactiveOrder.orderId,
      { mode: "auto" },
    );
    const storedInactiveJob = {
      ...service
        .listDispatchJobs()
        .find((job) => job.dispatchJobId === inactiveDispatch.dispatchJobId)!,
      latestEtaMinutes: 17,
    };
    const storedActiveJob = {
      ...service
        .listDispatchJobs()
        .find((job) => job.dispatchJobId === activeDispatch.dispatchJobId)!,
      latestEtaMinutes: 9,
    };

    const listEligibleSupply = vi.fn((serviceProduct: string) => {
      if (serviceProduct === "travel_agency_transfer") {
        throw new ApiRequestError(
          HttpStatus.NOT_FOUND,
          "SERVICE_PRODUCT_INACTIVE",
          "Service product is not active.",
          { serviceProduct },
        );
      }
      return [{ etaMinutes: 4 }];
    });
    const resolveServiceProductForOwnedOrder = vi.fn(
      (order: { orderId: string }) =>
        order.orderId === inactiveOrder.orderId
          ? "travel_agency_transfer"
          : "standard_taxi_reservation",
    );
    const consumer = buildOwnedMobilityServiceForTest({
      candidates: [],
    }).service;
    const query = vi.fn(async (sql: string) => ({
      rows: sql.includes("phase1_dispatch_jobs")
        ? [{ record: storedInactiveJob }, { record: storedActiveJob }]
        : sql.includes("phase1_owned_orders")
          ? [{ record: inactiveOrder }, { record: activeOrder }]
          : [],
    }));
    const repository = new OwnedMobilityRepository({
      isEnabled: () => true,
      query,
    } as never);
    Object.assign(consumer, {
      ownedMobilityRepository: repository,
      vehicleEligibilityService: {
        resolveServiceProductForOwnedOrder,
        listEligibleSupply,
      },
    });

    const jobs = await consumer.listDispatchJobsForRead();
    expect(jobs).toHaveLength(2);
    expect(jobs.map((job) => job.status)).toEqual(["matching", "matching"]);
    expect(listEligibleSupply).toHaveBeenCalledTimes(2);
    expect(
      jobs.find((job) => job.dispatchJobId === inactiveDispatch.dispatchJobId),
    ).toMatchObject({
      dispatchJobId: inactiveDispatch.dispatchJobId,
      latestEtaMinutes: 17,
    });
    expect(
      jobs.find((job) => job.dispatchJobId === activeDispatch.dispatchJobId),
    ).toMatchObject({
      dispatchJobId: activeDispatch.dispatchJobId,
      latestEtaMinutes: 4,
    });

    listEligibleSupply.mockImplementationOnce(() => {
      throw new ApiRequestError(
        HttpStatus.INTERNAL_SERVER_ERROR,
        "SUPPLY_READ_FAILED",
        "Supply read failed.",
      );
    });
    await expect(consumer.listDispatchJobsForRead()).rejects.toMatchObject({
      status: 500,
      code: "SUPPLY_READ_FAILED",
    });

    listEligibleSupply.mockImplementationOnce(() => {
      throw new Error("unexpected eligibility crash");
    });
    await expect(consumer.listDispatchJobsForRead()).rejects.toThrow(
      "unexpected eligibility crash",
    );
  });
});
