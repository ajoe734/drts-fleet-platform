import { expect, it, vi } from "vitest";
import type { DispatchJobRecord, OwnedOrderRecord } from "@drts/contracts";
import { OwnedMobilityController } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import {
  buildOwnedMobilityServiceForTest,
  createTestPassengerOrder,
} from "../system-remediation/sr-qa-dispatch-001/test-support";

function fixture() {
  const { service, regulatoryRegistryService } =
    buildOwnedMobilityServiceForTest({
      getEligibleCandidates: (_, destination) => [
        {
          driverId: "first",
          vehicleId: "a",
          operatingArea: "taipei",
          serviceBuckets: ["standard_taxi"],
          etaMinutes: destination?.lat === 25 ? 9 : 4,
        },
        {
          driverId: "next",
          vehicleId: "b",
          operatingArea: "taipei",
          serviceBuckets: ["standard_taxi"],
          etaMinutes: 12,
        },
      ],
    });
  const base = createTestPassengerOrder(service);
  const order = (
    orderId: string,
    status: OwnedOrderRecord["status"],
    lat = 24,
  ) => ({
    ...base,
    orderId,
    status,
    pickup: { ...base.pickup, lat, lng: 121 },
  });
  const orders = [
    order("done", "completed"),
    order("cancel", "cancelled"),
    order("live", "on_trip"),
    order("queue", "ready_for_dispatch", 25),
  ];
  const job = (
    orderId: string,
    status: DispatchJobRecord["status"],
    latestEtaMinutes: number | null = 61,
  ): DispatchJobRecord => ({
    dispatchJobId: orderId + "-" + status,
    orderId,
    status,
    mode: "auto",
    latestEtaMinutes,
    createdAt: base.createdAt,
    updatedAt: base.updatedAt,
  });
  const historical = [
    job("done", "matching"),
    job("cancel", "queued", null),
    job("live", "closed"),
    job("queue", "failed"),
    job("queue", "timed_out"),
    job("queue", "no_supply"),
    job("missing", "matching"),
  ];
  const active = [
    job("live", "assigned"),
    job("queue", "matching"),
    job("queue", "reserved"),
    job("queue", "redispatch_required"),
    job("queue", "queued", null),
  ];
  const dispatchJobs = [historical[0]!, ...active, ...historical.slice(1)];
  Object.assign(service, { orders, dispatchJobs });
  const controller = new OwnedMobilityController(service, {} as never);
  const lookup = regulatoryRegistryService.getEligibleCandidates;
  lookup.mockClear();
  return { service, controller, lookup, dispatchJobs, historical, active };
}

it("keeps history and ordering while refreshing only open, active dispatches on each list", async () => {
  const { service, controller, lookup, dispatchJobs, historical, active } =
    fixture();
  const saved = structuredClone(dispatchJobs);
  const expected = dispatchJobs.map((job) =>
    active.includes(job)
      ? { ...job, latestEtaMinutes: job.orderId === "queue" ? 9 : 4 }
      : job,
  );
  expect(service.listDispatchJobs()).toEqual(expected);
  expect(lookup).toHaveBeenCalledTimes(active.length);
  const read = async (days?: string, id?: string) =>
    (await controller.listDispatchJobs(undefined, days, id)).data.items;
  expect(await read()).toEqual(expected);
  expect(await read("30")).toEqual(
    expected.filter((j) => j.orderId !== "missing"),
  );
  expect(await read(undefined, "queue")).toEqual(
    expected.filter((j) => j.orderId === "queue"),
  );
  expect(
    (await service.listDispatchCandidates("queue-matching")).map((c) => [
      c.driverId,
      c.etaMinutes,
    ]),
  ).toEqual([
    ["first", 9],
    ["next", 12],
  ]);
  expect(dispatchJobs).toEqual(saved);
  lookup.mockClear();
  Object.assign(service, { dispatchJobs: historical });
  const result = await read();
  expect(result).toEqual(historical);
  expect(lookup).not.toHaveBeenCalled();
  result[0]!.latestEtaMinutes = 0;
  expect(historical[0]!.latestEtaMinutes).toBe(61);
});

it("reconciles the fleet once per synchronous list and releases it even after a lookup failure", async () => {
  const { service, historical, active } = fixture();
  const registry = new RegulatoryRegistryService(
    {} as never,
    {} as never,
    { findProfileForDriver: () => null } as never,
  );
  const reconcile = vi.spyOn(
    registry as unknown as { reconcileSupplyLifecycleForAll(): void },
    "reconcileSupplyLifecycleForAll",
  );
  const original = registry.getEligibleCandidates.bind(registry);
  const lookup = vi.spyOn(registry, "getEligibleCandidates");
  Object.assign(service, {
    regulatoryRegistryService: registry,
    dispatchJobs: historical,
  });
  expect(service.listDispatchJobs()).toEqual(historical);
  expect(reconcile).not.toHaveBeenCalled();
  Object.assign(service, { dispatchJobs: active });
  service.listDispatchJobs();
  expect(lookup).toHaveBeenCalledTimes(active.length);
  expect(reconcile).toHaveBeenCalledTimes(1);
  await service.listDispatchJobsForRead();
  expect(reconcile).toHaveBeenCalledTimes(2);
  lookup.mockImplementationOnce((...args) => {
    original(...args);
    throw new Error("supply unavailable");
  });
  expect(() => service.listDispatchJobs()).toThrow("supply unavailable");
  expect(reconcile).toHaveBeenCalledTimes(3);
  registry.getEligibleCandidates("standard_taxi");
  registry.getEligibleCandidates("standard_taxi");
  expect(reconcile).toHaveBeenCalledTimes(5);
});

it("shares fleet reconciliation across authorized orders but checks each operator independently", () => {
  const { service, auditNotificationService } =
    buildOwnedMobilityServiceForTest();
  const base = createTestPassengerOrder(service);
  const registry = new RegulatoryRegistryService(
    {} as never,
    auditNotificationService as never,
    { findProfileForDriver: () => null } as never,
  );
  registry.registerOperatingAuthorizationOperator("bound", "partner-demo-001");
  registry.registerOperatingAuthorizationOperator("other", "partner-demo-004");
  const orders = ["bound", "other", "bound"].map(
    (operatingAuthorizationId, index): OwnedOrderRecord => ({
      ...base,
      orderId: `order-${index}`,
      status: "on_trip",
      operatingAuthorizationId,
    }),
  );
  const dispatchJobs = orders.map(
    ({ orderId }): DispatchJobRecord => ({
      dispatchJobId: `${orderId}-job`,
      orderId,
      status: "assigned",
      mode: "auto",
      latestEtaMinutes: 61,
      createdAt: base.createdAt,
      updatedAt: base.updatedAt,
    }),
  );
  Object.assign(service, {
    regulatoryRegistryService: registry,
    orders,
    dispatchJobs,
  });
  const reconcile = vi.spyOn(
    registry as unknown as { reconcileSupplyLifecycleForAll(): void },
    "reconcileSupplyLifecycleForAll",
  );
  auditNotificationService.recordAuditLog.mockClear();

  expect(service.listDispatchJobs().map((job) => job.latestEtaMinutes)).toEqual(
    [8, 61, 8],
  );
  expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
    expect.objectContaining({
      actionName: "refuse_cross_operator_dispatch",
      resourceId: "veh-demo-001",
      newValuesSummary: expect.objectContaining({
        operatingAuthorizationId: "other",
        reasonCode: "exclusivity_other_operator",
      }),
    }),
  );
  expect(reconcile).toHaveBeenCalledTimes(1);

  const context = { operatingAuthorizationId: "bound" };
  expect(
    registry.getEligibleCandidates("standard_taxi", null, context),
  ).toHaveLength(1);
  expect(reconcile).toHaveBeenCalledTimes(2);
  expect(
    registry.evaluateVehicleOperatorExclusivity("veh-demo-001", context)
      .allowed,
  ).toBe(true);
  expect(reconcile).toHaveBeenCalledTimes(3);
});
