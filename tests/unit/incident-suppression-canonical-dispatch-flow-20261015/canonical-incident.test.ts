import {
  IdempotencyService,
  IdempotencyRepository,
} from "../../../apps/api/src/common/idempotency";
import { ComplaintRepository } from "../../../apps/api/src/modules/complaint/complaint.repository";
import { CallcenterController } from "../../../apps/api/src/modules/callcenter/callcenter.controller";
import { ComplaintService } from "../../../apps/api/src/modules/complaint/complaint.service";
import { ComplaintController } from "../../../apps/api/src/modules/complaint/complaint.controller";
import { RocOperationsService } from "../../../apps/api/src/modules/roc-operations/roc-operations.service";
import { RocOperationsController } from "../../../apps/api/src/modules/roc-operations/roc-operations.controller";
import { SafetyOperatorService } from "../../../apps/api/src/modules/safety-operator/safety-operator.service";
import { VehicleEvidenceService } from "../../../apps/api/src/modules/vehicle-evidence/vehicle-evidence.service";
import { buildMockRecorderFixture } from "../../../packages/shared-test-fixtures/src";
import { DriverSosService } from "../../../apps/api/src/modules/driver-sos/driver-sos.service";
import { DriverSosRepository } from "../../../apps/api/src/modules/driver-sos/driver-sos.repository";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter2 } from "../../../apps/api/node_modules/eventemitter2";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { IncidentService } from "../../../apps/api/src/modules/incident/incident.service";
import { IncidentRepository } from "../../../apps/api/src/modules/incident/incident.repository";
import { IncidentController } from "../../../apps/api/src/modules/incident/incident.controller";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { RegulatoryRegistryRepository } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityController } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import { OwnedAutonomousDispatchExecutorService } from "../../../apps/api/src/modules/owned-mobility/owned-autonomous-dispatch-executor.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { ForwarderController } from "../../../apps/api/src/modules/forwarder/forwarder.controller";
import { ForwarderService } from "../../../apps/api/src/modules/forwarder/forwarder.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { EligibilityContextResolver } from "../../../apps/api/src/modules/vehicle-eligibility/eligibility-context-resolver.service";
import { RuntimeEligibilityEvaluator } from "../../../apps/api/src/modules/vehicle-eligibility/runtime-eligibility-evaluator.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import {
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
} from "../enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";

function lastIndexWhere<T>(
  items: readonly T[],
  predicate: (item: T) => boolean,
) {
  for (let i = items.length - 1; i >= 0; i--)
    if (predicate(items[i]!)) return i;
  return -1;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
const command = {
  title: "Canonical driver incident",
  description: "Actual Incident producer controlled external SQL transport",
  category: "safety" as const,
  severity: "high" as const,
  reportedBy: "ops-one",
  relatedDriverId: "safety-op-001",
};

import { SqlTransport } from "./sql-transport";
function setup(db = new SqlTransport()) {
  const audit = new AuditNotificationService();
  const events = new OpsDispatchEventsService(new EventEmitter2());
  const incident = new IncidentService(
    audit,
    new IncidentRepository(db.database()),
    events,
  );
  const controller = new IncidentController(incident, undefined!);
  const registry = new RegulatoryRegistryService(
    events,
    audit,
    new DriverProfileService(audit),
    new RegulatoryRegistryRepository(db.database()),
  );
  return { db, audit, events, incident, controller, registry };
}

describe("canonical Incident actual producer", () => {
  it("does not publish ordinary create or success audit/event until coherent persistence ACK", async () => {
    const { db, controller, incident, audit, events } = setup();
    let eventCount = 0;
    vi.spyOn(events, "publishIncidentCreated").mockImplementation(async () => {
      eventCount++;
    });
    db.gate = deferred();
    let completed = false;
    const pending = Promise.resolve(controller.createIncident(command)).then(
      (value) => {
        completed = true;
        return value;
      },
    );
    try {
      await db.entered.promise;
      await Promise.resolve();
      expect(incident.listIncidents()).toEqual([]);
      expect(completed).toBe(false);
      expect(
        audit.listAuditLogs().filter((x) => x.moduleName === "incident"),
      ).toEqual([]);
      expect(eventCount).toBe(0);
    } finally {
      db.gate.resolve();
      await pending;
    }
  });
  it("actual same-driver Registry availability stops after another instance commits a hold", async () => {
    const { db, controller, registry } = setup();
    expect(
      registry.getDriverAvailability("safety-op-001", "business_dispatch"),
    ).toBe(true);
    await controller.createIncident(command);
    // Existing targeted fresh-read seam will be supplied by the canonical reader.
    const refresh = (
      registry as unknown as {
        prepareMatchingSuppressions?: (driverId?: string) => Promise<void>;
      }
    ).prepareMatchingSuppressions;
    if (refresh) await refresh.call(registry, "safety-op-001");
    expect(
      registry.getDriverAvailability("safety-op-001", "business_dispatch"),
    ).toBe(false);
    expect(
      db.calls.some((x) =>
        x.text.includes("ops.phase1_driver_matching_suppressions"),
      ),
    ).toBe(true);
  });
});

describe("ordinary required ACK, restore and original TTL", () => {
  it("rolls back an actual partial timeline failure and permits a normal create retry", async () => {
    const { db, controller, incident, audit } = setup();
    db.failTimeline = true;
    await expect(
      Promise.resolve().then(() => controller.createIncident(command)),
    ).rejects.toThrow("SIM rejected timeline");
    expect(db.rows.incidents.size).toBe(0);
    expect(db.rows.suppressions.size).toBe(0);
    expect(incident.listIncidents()).toEqual([]);
    expect(
      audit.listAuditLogs().filter((x) => x.moduleName === "incident"),
    ).toEqual([]);
    db.failTimeline = false;
    const result = await controller.createIncident(command);
    expect(result.data.relatedDriverId).toBe(command.relatedDriverId);
    expect(db.rows.incidents.size).toBe(1);
    expect(db.rows.suppressions.size).toBe(1);
    const writes = db.calls.filter((x) =>
      /INSERT INTO ops.phase1_(incidents|incident_timelines|driver_matching_suppressions)/.test(
        x.text,
      ),
    );
    expect(new Set(writes.slice(-3).map((x) => x.connection)).size).toBe(1);
    expect(writes.every((x) => x.connection > 0)).toBe(true);
  });
  it.each(["resolved", "closed"] as const)(
    "does not publish %s or lift until COMMIT and preserves prior state on reject",
    async (status) => {
      const { db, controller, incident, registry } = setup();
      const created = (await controller.createIncident(command)).data;
      db.gate = deferred();
      db.entered = deferred();
      db.reject = true;
      const promise = Promise.resolve(
        controller.updateIncident(created.incidentId, {
          status,
          resolutionNote: "investigation completed",
        }),
      );
      const rejection = expect(promise).rejects.toThrow("SIM rejected COMMIT");
      await db.entered.promise;
      expect(incident.getIncident(created.incidentId).status).toBe("open");
      await registry.prepareMatchingSuppressions(command.relatedDriverId);
      expect(
        registry.getDriverAvailability(
          command.relatedDriverId,
          "business_dispatch",
        ),
      ).toBe(false);
      db.gate.resolve();
      await rejection;
      expect(db.rows.incidents.get(created.incidentId)?.status).toBe("open");
      expect(
        db.rows.suppressions.get(created.incidentId)?.active,
      ).toBe(true);
      db.gate = null;
      db.reject = false;
      await controller.updateIncident(created.incidentId, { status });
      await registry.prepareMatchingSuppressions(command.relatedDriverId);
      expect(
        registry.getDriverAvailability(
          command.relatedDriverId,
          "business_dispatch",
        ),
      ).toBe(true);
      expect(
        db.rows.suppressions.get(created.incidentId)?.liftedAt,
      ).not.toBeNull();
    },
  );
  it("fresh instance/current holds respect overlap, 24h expiry, manager extension and other qualifications", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T10:00:00Z"));
    const { db, controller, incident } = setup();
    const first = (await controller.createIncident(command)).data;
    const second = (
      await controller.createIncident({
        ...command,
        title: "Second active incident",
      })
    ).data;
    const firstExpiresAt = first.matchingSuppression?.expiresAt;
    if (!firstExpiresAt) {
      throw new Error("Expected first matchingSuppression.expiresAt");
    }
    expect(
      Date.parse(firstExpiresAt) - Date.parse(first.createdAt),
    ).toBe(24 * 3600000);
    const replica = setup(db);
    await replica.incident.onModuleInit();
    await replica.registry.prepareMatchingSuppressions(command.relatedDriverId);
    expect(
      replica.registry.getDriverAvailability(
        command.relatedDriverId,
        "business_dispatch",
      ),
    ).toBe(false);
    await controller.updateIncident(first.incidentId, { status: "resolved" });
    await replica.registry.prepareMatchingSuppressions(command.relatedDriverId);
    expect(
      replica.registry.getDriverAvailability(
        command.relatedDriverId,
        "business_dispatch",
      ),
    ).toBe(false);
    await expect(
      Promise.resolve().then(() =>
        controller.extendMatchingSuppression(
          second.incidentId,
          { extendByHours: 1, reason: "investigation" },
          undefined,
          null,
        ),
      ),
    ).rejects.toMatchObject({ status: 403 });
    const manager = {
      actorType: "ops_user",
      actorId: "ops-manager",
      realm: "ops",
      roles: ["ops_manager"],
      roleFamilies: ["ops"],
      scopes: ["incidents:write"],
      tenantId: null,
      authMode: "bootstrap_headers",
    } as const;
    const identity =
      manager as unknown as import("../../../apps/api/src/common/auth").BootstrapRequestIdentity;
    await expect(
      Promise.resolve().then(() =>
        controller.extendMatchingSuppression(
          second.incidentId,
          { extendByHours: 1, reason: "" },
          undefined,
          identity,
        ),
      ),
    ).rejects.toMatchObject({ status: 400 });
    db.reject = true;
    await expect(
      Promise.resolve().then(() =>
        controller.extendMatchingSuppression(
          second.incidentId,
          { extendByHours: 1, reason: "investigation" },
          undefined,
          identity,
        ),
      ),
    ).rejects.toThrow("SIM rejected COMMIT");
    expect(
      incident.getIncident(second.incidentId).matchingSuppression?.expiresAt,
    ).toBe(second.matchingSuppression?.expiresAt);
    db.reject = false;
    const extended = (
      await controller.extendMatchingSuppression(
        second.incidentId,
        { extendByHours: 1, reason: "investigation" },
        undefined,
        identity,
      )
    ).data;
    const secondExpiresAt = second.matchingSuppression?.expiresAt;
    const extendedExpiresAt = extended.matchingSuppression?.expiresAt;
    if (!secondExpiresAt || !extendedExpiresAt) {
      throw new Error("Expected second and extended matchingSuppression.expiresAt");
    }
    expect(
      Date.parse(extendedExpiresAt) - Date.parse(secondExpiresAt),
    ).toBe(3600000);
    vi.setSystemTime(new Date(secondExpiresAt));
    await replica.registry.prepareMatchingSuppressions(command.relatedDriverId);
    expect(
      replica.registry.getDriverAvailability(
        command.relatedDriverId,
        "business_dispatch",
      ),
    ).toBe(false);
    vi.setSystemTime(new Date(extendedExpiresAt));
    await replica.registry.prepareMatchingSuppressions(command.relatedDriverId);
    expect(
      replica.registry.getDriverAvailability(
        command.relatedDriverId,
        "business_dispatch",
      ),
    ).toBe(true);
    replica.registry.updateDriverWorkState(command.relatedDriverId, {
      workState: "paused",
    });
    expect(
      replica.registry.getDriverAvailability(
        command.relatedDriverId,
        "business_dispatch",
      ),
    ).toBe(false);
  });
  it("configured missing suppression authority fails honestly rather than returning zero holds", async () => {
    const { db, registry } = setup();
    db.failRead = true;
    await expect(
      registry.prepareMatchingSuppressions(command.relatedDriverId),
    ).rejects.toThrow("SIM suppression authority unavailable");
    await expect(
      registry.assertCurrentMatchingSuppressionClear(command.relatedDriverId),
    ).rejects.toThrow("SIM suppression authority unavailable");
  });
  it("a committed hold is read under the actual assignment executor/driver lock, and clearing the last hold restores", async () => {
    const { db, controller, registry } = setup();
    const tx = await db.connect();
    await tx.query("BEGIN");
    await registry.assertCurrentMatchingSuppressionClear(
      command.relatedDriverId,
      tx,
    );
    await tx.query("ROLLBACK");
    const created = (await controller.createIncident(command)).data;
    const current = await db.connect();
    await current.query("BEGIN");
    await expect(
      registry.assertCurrentMatchingSuppressionClear(
        command.relatedDriverId,
        current,
      ),
    ).rejects.toMatchObject({ status: 409 });
    await current.query("ROLLBACK");
    const lock = lastIndexWhere(
      db.calls,
      (x) =>
        x.text.includes("reg.phase1_registry_drivers") &&
        x.text.includes("FOR UPDATE"),
    );
    const holdRead = db.calls.findIndex(
      (x, i) =>
        i > lock && x.text.includes("ops.phase1_driver_matching_suppressions"),
    );
    expect(holdRead).toBeGreaterThan(lock);
    expect(db.calls[holdRead]?.connection).toBe(db.calls[lock]?.connection);
    await controller.updateIncident(created.incidentId, { status: "closed" });
    await registry.assertCurrentMatchingSuppressionClear(
      command.relatedDriverId,
    );
    expect(
      registry.getDriverAvailability(
        command.relatedDriverId,
        "business_dispatch",
      ),
    ).toBe(true);
  });
});

describe("actual healthy candidate and offered assignment boundary", () => {
  it("excludes only the committed incident driver from actual runtime eligibility and candidate reads", async () => {
    const { audit, registry, controller } = setup();
    const product = new ServiceProductService(audit);
    const vehicles = new VehicleEligibilityService(
      registry,
      audit,
      undefined,
      product,
    );
    const resolver = new EligibilityContextResolver(
      registry,
      product,
      vehicles,
    );
    const evaluator = new RuntimeEligibilityEvaluator(resolver, audit);
    const request = {
      orderId: "healthy-order",
      dispatchJobId: "healthy-job",
      driverId: "safety-op-001",
      vehicleId: "veh-av-demo-001",
      serviceProductCode: "enterprise_dispatch" as const,
      currentLocation: {
        driverId: "safety-op-001",
        vehicleId: "veh-av-demo-001",
        lat: 24.15,
        lng: 120.67,
        recordedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        accuracyM: 5,
      },
    };
    const before = await evaluator.evaluate(request);
    expect(before.hardReasonCodes).toEqual([]);
    const candidateBefore = registry.getEligibleCandidates("business_dispatch");
    expect(
      candidateBefore.some((c) => c.driverId === command.relatedDriverId),
    ).toBe(true);
    const context = resolver.resolve(request);
    await controller.createIncident(command);
    const blocked = await evaluator.evaluate({
      ...request,
      resolvedContext: context,
    });
    expect(blocked.decision).toBe("ineligible");
    expect(blocked.hardReasonCodes).toContain("INCIDENT_MATCHING_SUPPRESSION");
    expect(
      registry.listDrivers().find((d) => d.driverId === command.relatedDriverId)
        ?.eligibilityBlockedReasons,
    ).toContain("incident_matching_suppression");
    expect(
      registry.listDrivers().find((d) => d.driverId === command.relatedDriverId)
        ?.workState,
    ).toBe("available");
    expect(
      registry
        .getEligibleCandidates("business_dispatch")
        .some((c) => c.driverId === command.relatedDriverId),
    ).toBe(false);
  });
  it("actual manual assignment rejects a driver offered before the canonical hold without deleting history", async () => {
    const { audit, registry, controller, db } = setup();
    const owned = new OwnedMobilityService(
      registry,
      audit,
      new CallcenterService(audit),
      new OwnedMobilityTaskEventsService(new EventEmitter2()),
      undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined,
      createEnterpriseGeoServiceStub(),
      createEnterpriseFareRepositoryStub(),
    );
    const booking = await owned.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: new Date(Date.now() + 3600000).toISOString(),
        reservationWindowEnd: new Date(Date.now() + 7200000).toISOString(),
        pickup: { address: "台中市西屯區台灣大道1號" },
        dropoff: { address: "台中市南屯區公益路2號" },
        passenger: { name: "測試乘客", phone: "0911222333" },
      },
      "tenant-demo-001",
    );
    const job = await owned.dispatchOrder(booking.orderId, { mode: "auto" });
    const candidates = await owned.listDispatchCandidates(job.dispatchJobId);
    expect(candidates.some((c) => c.driverId === command.relatedDriverId)).toBe(
      true,
    );
    const history = owned.getDispatchAssignmentsForOrder(booking.orderId);
    await controller.createIncident(command);
    await expect(
      Promise.resolve().then(() =>
        owned.assignDispatch({
          dispatchJobId: job.dispatchJobId,
          vehicleId: "veh-av-demo-001",
          driverId: command.relatedDriverId,
        }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toEqual(
      history,
    );
    expect(
      (await owned.listDispatchCandidates(job.dispatchJobId)).some(
        (c) => c.driverId === command.relatedDriverId,
      ),
    ).toBe(false);
    expect(
      db.calls.some(
        (q) =>
          q.text.includes("ops.phase1_driver_matching_suppressions") &&
          q.values[0] === command.relatedDriverId,
      ),
    ).toBe(true);
  });
});

async function enabledAssignment() {
  const context = setup();
  const { audit, registry, db } = context;
  const fixture = new OwnedMobilityService(
    registry,
    audit,
    new CallcenterService(audit),
    new OwnedMobilityTaskEventsService(new EventEmitter2()),
    undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined,
    createEnterpriseGeoServiceStub(),
    createEnterpriseFareRepositoryStub(),
  );
  const booking = await fixture.createTenantBooking(
    {
      businessDispatchSubtype: "enterprise_dispatch",
      reservationWindowStart: new Date(Date.now() + 3600000).toISOString(),
      reservationWindowEnd: new Date(Date.now() + 7200000).toISOString(),
      pickup: { address: "台中市西屯區台灣大道1號" },
      dropoff: { address: "台中市南屯區公益路2號" },
      passenger: { name: "測試乘客", phone: "0911222333" },
    },
    "tenant-demo-001",
  );
  const job = await fixture.dispatchOrder(booking.orderId, { mode: "auto" });
  expect(
    (await fixture.listDispatchCandidates(job.dispatchJobId)).some(
      (c) => c.driverId === command.relatedDriverId,
    ),
  ).toBe(true);
  db.tables.set("ops.phase1_owned_orders", [fixture.getOrder(booking.orderId)]);
  db.tables.set("ops.phase1_dispatch_jobs", [
    fixture.getDispatchJob(job.dispatchJobId),
  ]);
  const owned = new OwnedMobilityService(
    registry,
    audit,
    new CallcenterService(audit),
    new OwnedMobilityTaskEventsService(new EventEmitter2()),
    undefined,
    new OwnedMobilityRepository(db.database()),
  );
  try {
    await new OwnedMobilityRepository(db.database()).loadState();
  } catch (error) {
    throw new Error(`fixture load ${String((error as Error).stack)}`);
  }
  await owned.onModuleInit();
  expect(owned.getDispatchJob(job.dispatchJobId)).not.toBeNull();
  return { ...context, owned, fixture, booking, job };
}

it("actual enabled assignment transaction rechecks committed suppression on its driver-lock executor", async () => {
  const { controller, db, owned, booking, job } = await enabledAssignment();
  await controller.createIncident(command);
  const start = db.calls.length;
  await expect(
    Promise.resolve().then(() =>
      owned.assignDispatch({
        dispatchJobId: job.dispatchJobId,
        vehicleId: "veh-av-demo-001",
        driverId: command.relatedDriverId,
      }),
    ),
  ).rejects.toMatchObject({ status: 409 });
  const queries = db.calls.slice(start);
  const lock = queries.find(
    (q) =>
      q.text.includes("reg.phase1_registry_drivers") &&
      q.text.includes("FOR UPDATE"),
  );
  expect(lock?.connection).toBeGreaterThan(0);
  expect(
    queries.some(
      (q) =>
        q.connection === lock!.connection &&
        q.text.includes("ops.phase1_driver_matching_suppressions"),
    ),
  ).toBe(true);
  expect(queries.some((q) => q.text === "ROLLBACK")).toBe(true);
  expect(
    queries.some((q) =>
      q.text.includes("INSERT INTO ops.phase1_dispatch_assignments"),
    ),
  ).toBe(false);
  expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toEqual([]);
});

it("the same actual enabled assignment path commits for the healthy driver with no hold", async () => {
  const { db, owned, booking, job } = await enabledAssignment();
  await owned.assignDispatch({
    dispatchJobId: job.dispatchJobId,
    vehicleId: "veh-av-demo-001",
    driverId: command.relatedDriverId,
  });
  expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toHaveLength(1);
  expect(db.rows.raw.get("ops.phase1_dispatch_assignments")).toHaveLength(1);
  expect(db.rows.raw.get("ops.dispatch_resource_reservations")).toHaveLength(2);
  expect(db.heldLocks).toBe(0);
  const commit = lastIndexWhere(db.calls, (q) => q.text === "COMMIT");
  const writes = db.calls.filter((q) =>
    q.text.includes("INSERT INTO ops.phase1_dispatch_assignments"),
  );
  expect(writes).toHaveLength(1);
  expect(writes[0]!.connection).toBe(db.calls[commit]!.connection);
});

function sosProducer(context: ReturnType<typeof setup>) {
  const service = new DriverSosService(
    context.audit,
    context.incident,
    new DriverSosRepository(context.db.database()),
  );
  const identity = {
    authMode: "bootstrap_headers",
    actorType: "driver_user",
    actorId: command.relatedDriverId,
    realm: "driver",
    tenantId: null,
    roleFamilies: ["driver"],
    roles: ["driver_user"],
    scopes: ["driver:read", "driver:write", "incident:write"],
  } as import("../../../apps/api/src/common/auth").BootstrapRequestIdentity;
  const payload = {
    clientEventId: "11111111-1111-4111-8111-111111111111",
    driverId: "spoofed-driver",
    vehicleId: "veh-av-demo-001",
    eventType: "security_incident" as const,
    severity: "major" as const,
    description: "Actual atomic SOS",
    originalTriggeredAt: new Date().toISOString(),
    offlineAtTrigger: true,
  };
  return {
    service,
    identity,
    payload,
    submit: () => service.submitSosEvent(payload, identity),
  };
}

it("actual SOS publishes only its coherent atomic submission ACK and restores durable dedup/correlation", async () => {
  const context = setup();
  const { db, incident, registry } = context;
  const sos = sosProducer(context);
  db.gate = deferred();
  let completed = false;
  const pending = sos.submit().then((result) => {
    completed = true;
    return result;
  });
  await db.commitEntered.promise;
  expect(completed).toBe(false);
  expect(incident.listIncidents()).toEqual([]);
  expect(db.rows.raw.get("safety.driver_sos_events")).toBeUndefined();
  expect(db.rows.suppressions.size).toBe(0);
  db.gate.resolve();
  const first = await pending;
  db.gate = null;
  expect(first.event.driverId).toBe(command.relatedDriverId);
  expect(first.receipt.duplicate).toBe(false);
  expect(
    incident.getIncident(first.receipt.incidentId).matchingSuppression,
  ).toMatchObject({
    status: "active",
    reason: "incident_hold",
    releasedAt: null,
    suppressionId: `incident:${first.receipt.incidentId}`,
  });
  expect(db.rows.suppressions.get(first.receipt.incidentId)).toMatchObject({
    active: true,
    reasonCode: "incident",
    liftedAt: null,
  });
  expect(db.rows.raw.get("safety.driver_sos_events")).toHaveLength(1);
  expect(
    db.rows.raw.get("safety.driver_sos_urgent_alert_outbox")?.[0]?.incident_id,
  ).toBe(first.receipt.incidentId);
  const writes = db.calls.filter((q) => q.text.includes("INSERT INTO"));
  expect(new Set(writes.map((q) => q.connection)).size).toBe(1);
  expect(writes[0]!.connection).toBeGreaterThan(0);
  const driverLock = db.calls.findIndex(
    (q) =>
      q.text.includes("reg.phase1_registry_drivers") &&
      q.text.includes("FOR UPDATE"),
  );
  const incidentWrite = db.calls.findIndex((q) =>
    q.text.includes("INSERT INTO ops.phase1_incidents"),
  );
  expect(driverLock).toBeLessThan(incidentWrite);
  const replica = setup(db);
  await replica.incident.onModuleInit();
  const restored = sosProducer(replica);
  const replay = await restored.submit();
  expect(replay.receipt.duplicate).toBe(true);
  expect(replay.receipt.incidentId).toBe(first.receipt.incidentId);
  expect(replay.event.sosEventId).toBe(first.event.sosEventId);
  expect(db.rows.incidents.size).toBe(1);
  expect(db.rows.raw.get("safety.driver_sos_urgent_alert_outbox")).toHaveLength(
    1,
  );
  await registry.prepareMatchingSuppressions(command.relatedDriverId);
  expect(
    registry.getDriverAvailability(
      command.relatedDriverId,
      "business_dispatch",
    ),
  ).toBe(false);
  expect(db.heldLocks).toBe(0);
});

it("actual SOS partial write rejection preserves atomicity and retry rather than publishing a partial hold", async () => {
  const context = setup();
  const sos = sosProducer(context);
  context.db.failTimeline = true;
  await expect(sos.submit()).rejects.toThrow("SIM rejected timeline");
  expect(context.db.rows.incidents.size).toBe(0);
  expect(context.incident.listIncidents()).toEqual([]);
  expect(context.db.rows.raw.size).toBe(0);
  expect(context.db.heldLocks).toBe(0);
  context.db.failTimeline = false;
  const retried = await sos.submit();
  expect(retried.receipt.duplicate).toBe(false);
  expect(context.db.rows.incidents.size).toBe(1);
  expect(context.db.rows.raw.get("safety.driver_sos_events")).toHaveLength(1);
});

it.each(["ordinary", "SOS"] as const)(
  "%s hold wins its driver row lock: actual offered assignment waits, rechecks, and rejects after the hold ACK",
  async (kind) => {
    const context = await enabledAssignment();
    const { db, controller, owned, booking, job } = context;
    db.gate = deferred();
    const hold =
      kind === "ordinary"
        ? Promise.resolve(controller.createIncident(command))
        : sosProducer(context).submit();
    await db.commitEntered.promise;
    db.lockRequested = deferred();
    let settled = false;
    const assignment = Promise.resolve(
      owned.assignDispatch({
        dispatchJobId: job.dispatchJobId,
        vehicleId: "veh-av-demo-001",
        driverId: command.relatedDriverId,
      }),
    ).then(
      (result) => {
        settled = true;
        return result;
      },
      (error) => {
        settled = true;
        return error;
      },
    );
    await db.lockRequested.promise;
    expect(settled).toBe(false);
    expect(
      db.calls.some((q) =>
        q.text.includes("INSERT INTO ops.phase1_dispatch_assignments"),
      ),
    ).toBe(false);
    db.gate.resolve();
    await hold;
    expect(await assignment).toMatchObject({ status: 409 });
    expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toEqual([]);
    expect(db.rows.raw.get("ops.phase1_dispatch_assignments")).toBeUndefined();
    expect(db.heldLocks).toBe(0);
  },
);

it("assignment wins the same driver lock: hold waits until committed offer and never terminates that assignment", async () => {
  const { db, controller, owned, booking, job, registry } =
    await enabledAssignment();
  db.gate = deferred();
  const assignment = Promise.resolve(
    owned.assignDispatch({
      dispatchJobId: job.dispatchJobId,
      vehicleId: "veh-av-demo-001",
      driverId: command.relatedDriverId,
    }),
  );
  await db.commitEntered.promise;
  db.lockRequested = deferred();
  let holdSettled = false;
  const hold = Promise.resolve(controller.createIncident(command)).then(
    (value) => {
      holdSettled = true;
      return value;
    },
  );
  await db.lockRequested.promise;
  expect(holdSettled).toBe(false);
  expect(db.rows.incidents.size).toBe(0);
  db.gate.resolve();
  await assignment;
  await hold;
  expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toHaveLength(1);
  expect(owned.getDispatchAssignmentsForOrder(booking.orderId)[0]?.status).toBe(
    "assigned",
  );
  expect(db.rows.raw.get("ops.phase1_dispatch_assignments")).toHaveLength(1);
  await registry.prepareMatchingSuppressions(command.relatedDriverId);
  expect(
    registry.getDriverAvailability(
      command.relatedDriverId,
      "business_dispatch",
    ),
  ).toBe(false);
  expect(db.heldLocks).toBe(0);
});

it("actual Callcenter wrapper waits for incident ACK before transfer receipt/audit and preserves call/order/agent", async () => {
  const { db, audit, incident } = setup();
  const calls = new CallcenterService(audit);
  const complaints = new ComplaintService(audit);
  const controller = new CallcenterController(
    calls,
    complaints,
    incident,
    undefined!,
  );
  const call = calls.openCallSession({
    callType: "booking",
    callerPhone: "0911222333",
    agentId: "call-agent",
  });
  calls.linkOrderToExistingSession(call.callId, { orderId: "original-order" });
  db.gate = deferred();
  db.reject = true;
  const pending = controller.transferCallToIncident(call.callId, command);
  const rejected = expect(pending).rejects.toThrow("SIM rejected COMMIT");
  await db.commitEntered.promise;
  expect(calls.getCallSession(call.callId).flags).not.toContain(
    "incident_transferred",
  );
  expect(
    audit
      .listAuditLogs()
      .filter((a) => a.actionName === "transfer_call_to_incident"),
  ).toHaveLength(0);
  db.gate.resolve();
  await rejected;
  expect(calls.getCallSession(call.callId).flags).not.toContain(
    "incident_transferred",
  );
  db.gate = null;
  db.reject = false;
  const result = await controller.transferCallToIncident(call.callId, command);
  expect(result.data.session.callId).toBe(call.callId);
  expect(result.data.incident.relatedOrderId).toBe("original-order");
  expect(result.data.incident.assignedTo).toBe("call-agent");
  expect(result.data.session.flags).toContain("incident_transferred");
  expect(
    db.rows.incidents.get(result.data.incident.incidentId)?.assignedTo,
  ).toBe("call-agent");
});

it("actual Complaint escalation preserves its operation identity on incident rejection, then returns the committed case/incident link", async () => {
  const { db, audit, incident } = setup();
  const complaints = new ComplaintService(
    audit,
    new ComplaintRepository(db.database()),
  );
  const controller = new ComplaintController(
    complaints,
    incident,
    new IdempotencyService(new IdempotencyRepository()),
  );
  const complaint = await complaints.createComplaintCase({
    caseSource: "ops",
    category: "safety_concern",
    severity: "high",
    description: "Canonical complaint escalation",
  });
  const payload = {
    title: "Escalated safety complaint",
    severity: "high" as const,
    reason: "Requires investigation",
  };
  db.rejectIncident = true;
  await expect(
    controller.escalateToIncident(
      complaint.caseNo,
      payload,
      "request-one",
      "same-operation",
    ),
  ).rejects.toThrow("SIM rejected COMMIT");
  expect(incident.listIncidents()).toEqual([]);
  expect(db.rows.incidents.size).toBe(0);
  const preparedId = complaints.getComplaintCase(
    complaint.caseNo,
  ).relatedIncidentId;
  expect(preparedId).toBeTruthy();
  db.rejectIncident = false;
  const result = await controller.escalateToIncident(
    complaint.caseNo,
    payload,
    "request-retry",
    "same-operation",
  );
  expect(result.data.incident.incidentId).toBe(preparedId);
  expect(result.data.complaintCase.relatedIncidentId).toBe(preparedId);
  expect(result.data.incident.relatedComplaintCaseNo).toBe(complaint.caseNo);
  expect(db.rows.incidents.get(preparedId!)?.relatedComplaintCaseNo).toBe(
    complaint.caseNo,
  );
  expect(db.rows.incidents.size).toBe(1);
});

it("actual ROC controller publishes linked cache/receipt only after ordinary Incident ACK", async () => {
  const { db, audit, incident } = setup();
  const evidence = new VehicleEvidenceService();
  const recorder = buildMockRecorderFixture({
    recorderId: "rec-incident-ack",
    vehicleId: "veh-incident-ack",
  });
  evidence.registerRecorder(recorder);
  evidence.updateRecorderHealth(recorder.recorderId, {
    overall: "unhealthy",
    clockDriftMs: 20000,
    uploadQueueState: "error",
    uploadPendingCount: 2,
    storageState: "error",
  });
  const service = new RocOperationsService(
    new SafetyOperatorService(audit),
    incident,
    evidence,
  );
  const controller = new RocOperationsController(service);
  const identity = {
    authMode: "bootstrap_headers",
    actorType: "ops_user",
    actorId: "roc-manager",
    realm: "ops",
    tenantId: null,
    roleFamilies: ["ops"],
    roles: ["roc_operator", "ops_manager", "safety_officer"],
    scopes: ["dispatch:read", "dispatch:write", "incident:write"],
  } as import("../../../apps/api/src/common/auth").BootstrapRequestIdentity;
  const alert = service
    .listAlerts(identity)
    .find((a) => a.vehicleId === "veh-incident-ack")!;
  expect(alert).toBeDefined();
  db.gate = deferred();
  db.reject = true;
  const pending = controller.openIncident(
    alert.alertId,
    { reason: "Recorder unavailable" },
    undefined,
    identity,
  );
  const rejected = expect(pending).rejects.toThrow("SIM rejected COMMIT");
  await db.commitEntered.promise;
  expect(
    service.listAlerts(identity).find((a) => a.alertId === alert.alertId)
      ?.linkedIncidentId,
  ).toBeNull();
  db.gate.resolve();
  await rejected;
  expect(
    service.listAlerts(identity).find((a) => a.alertId === alert.alertId)
      ?.linkedIncidentId,
  ).toBeNull();
  db.gate = null;
  db.reject = false;
  const result = await controller.openIncident(
    alert.alertId,
    { reason: "Recorder unavailable" },
    undefined,
    identity,
  );
  expect(result.data.status).toBe("completed");
  const linked = service
    .listAlerts(identity)
    .find((a) => a.alertId === alert.alertId)?.linkedIncidentId;
  expect(linked).toBeTruthy();
  expect(db.rows.incidents.has(linked!)).toBe(true);
});

it.each([false, true])(
  "actual autonomous offer uses current incident authority (hold=%s)",
  async (held) => {
    const { fixture, registry, controller, booking } =
      await enabledAssignment();
    const excluded = registry
      .listDrivers()
      .filter((d) => d.driverId !== command.relatedDriverId)
      .map((d) => d.driverId);
    expect(
      (
        await fixture.listEligibleDispatchCandidatesForOrder(booking.orderId)
      ).some((c) => c.driverId === command.relatedDriverId),
    ).toBe(true);
    if (held) await controller.createIncident(command);
    const result = await fixture
      .getAutonomousDispatchExecutor()
      .executeOfferRound(booking.orderId, { excludedDriverIds: excluded });
    expect(result.status).toBe(held ? "no_supply" : "offered");
    if (held)
      expect(fixture.getDispatchAssignmentsForOrder(booking.orderId)).toEqual(
        [],
      );
    else {
      expect(result.driverId).toBe(command.relatedDriverId);
      expect(
        fixture.getDispatchAssignmentsForOrder(booking.orderId),
      ).toHaveLength(1);
    }
  },
);

it("the same canonical assignment resumes after the last overlapping hold lifts and remaining readiness gates pass", async () => {
  const { controller, registry, owned, booking, job, db } =
    await enabledAssignment();
  const first = (await controller.createIncident(command)).data;
  const second = (
    await controller.createIncident({
      ...command,
      title: "Overlapping independent investigation",
    })
  ).data;
  const assign = () =>
    owned.assignDispatch({
      dispatchJobId: job.dispatchJobId,
      vehicleId: "veh-av-demo-001",
      driverId: command.relatedDriverId,
    });
  await controller.updateIncident(first.incidentId, { status: "resolved" });
  await expect(assign()).rejects.toMatchObject({ status: 409 });
  expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toEqual([]);
  await controller.updateIncident(second.incidentId, { status: "closed" });
  registry.updateDriverWorkState(command.relatedDriverId, {
    workState: "paused",
  });
  await expect(assign()).rejects.toMatchObject({ status: 409 });
  expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toEqual([]);
  registry.updateDriverWorkState(command.relatedDriverId, {
    workState: "available",
  });
  await assign();
  expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toHaveLength(1);
  expect(db.rows.raw.get("ops.phase1_dispatch_assignments")).toHaveLength(1);
  expect(db.heldLocks).toBe(0);
});

describe("Codex Finding 1: cross-instance suppression truth, expiry readback, and durable auditId", () => {
  const managerIdentity = {
    actorType: "ops_user",
    actorId: "ops-manager-001",
    realm: "ops",
    roles: ["ops_manager"],
    roleFamilies: ["ops"],
    scopes: ["incidents:write"],
    tenantId: null,
    authMode: "bootstrap_headers",
  } as unknown as import("../../../apps/api/src/common/auth").BootstrapRequestIdentity;

  it("rejects extendMatchingSuppression after another replica resolves the incident and preserves released state on general updates", async () => {
    const db = new SqlTransport();
    const replicaA = setup(db);
    const replicaB = setup(db);

    const created = (
      await replicaA.controller.createIncident(command, "req-f1-create")
    ).data;
    expect(created.matchingSuppression?.status).toBe("active");
    expect(created.actionReceipt?.auditId).toBeTruthy();

    await replicaA.registry.prepareMatchingSuppressions(command.relatedDriverId);
    const afterCreatePublic =
      replicaA.registry.getPublicMatchingSuppressions(command.relatedDriverId);
    expect(afterCreatePublic).toHaveLength(1);
    expect(afterCreatePublic[0]?.status).toBe("active");
    expect(afterCreatePublic[0]?.auditId).toBe(created.actionReceipt?.auditId);

    const resolved = (
      await replicaB.controller.updateIncident(
        created.incidentId,
        { status: "resolved", resolutionNote: "resolved on B" },
        "req-f1-resolve",
        managerIdentity,
      )
    ).data;
    expect(resolved.status).toBe("resolved");
    expect(resolved.matchingSuppression?.status).toBe("released");

    await replicaB.registry.prepareMatchingSuppressions(command.relatedDriverId);
    const afterResolvePublic =
      replicaB.registry.getPublicMatchingSuppressions(command.relatedDriverId);
    expect(afterResolvePublic[0]?.status).toBe("released");
    expect(afterResolvePublic[0]?.auditId).toBe(resolved.actionReceipt?.auditId);

    // Instance A has stale in-memory this.suppressions; extend must use locked current and fail 409.
    await expect(
      Promise.resolve().then(() =>
        replicaA.controller.extendMatchingSuppression(
          created.incidentId,
          { extendByHours: 6, reason: "stale replica extend attempt" },
          "req-f1-stale-extend",
          managerIdentity,
        ),
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSION_NOT_ACTIVE",
    });

    await replicaA.registry.prepareMatchingSuppressions(command.relatedDriverId);
    expect(
      replicaA.registry.getDriverAvailability(
        command.relatedDriverId,
        "business_dispatch",
      ),
    ).toBe(true);
    expect(
      db.rows.suppressions.get(created.incidentId)?.active,
    ).toBe(false);
    expect(db.rows.incidents.get(created.incidentId)?.status).toBe("resolved");

    // General update on replica A must also preserve released suppression from locked current.
    const noted = (
      await replicaA.controller.updateIncident(
        created.incidentId,
        { resolutionNote: "post-resolution note on A" },
        "req-f1-general-update",
        managerIdentity,
      )
    ).data;
    expect(noted.status).toBe("resolved");
    expect(noted.matchingSuppression?.status).toBe("released");
    expect(
      db.rows.suppressions.get(created.incidentId)?.active,
    ).toBe(false);
  });

  it("persists extend auditId durably and clears opsInstructions after expiry readback", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T00:00:00.000Z"));

    const db = new SqlTransport();
    const replicaA = setup(db);
    const replicaB = setup(db);

    const created = (
      await replicaA.controller.createIncident(command, "req-f1-ext-create")
    ).data;
    const extended = (
      await replicaB.controller.extendMatchingSuppression(
        created.incidentId,
        { extendByHours: 6, reason: "extended by B" },
        "req-f1-ext-b",
        managerIdentity,
      )
    ).data;

    expect(extended.actionReceipt?.auditId).toBeTruthy();
    expect(extended.actionReceipt?.auditId).not.toBe(
      created.actionReceipt?.auditId,
    );
    expect(extended.matchingSuppression?.auditId).toBe(
      extended.actionReceipt?.auditId,
    );

    await replicaA.registry.prepareMatchingSuppressions(command.relatedDriverId);
    const afterExtendPublic =
      replicaA.registry.getPublicMatchingSuppressions(command.relatedDriverId);
    expect(afterExtendPublic[0]?.status).toBe("active");
    expect(afterExtendPublic[0]?.auditId).toBe(extended.actionReceipt?.auditId);
    expect(afterExtendPublic[0]?.expiresAt).toBe(
      extended.matchingSuppression?.expiresAt,
    );

    // Advance past extended expiry -> readback must return released and clear old opsInstructions.
    vi.setSystemTime(
      new Date(Date.parse(extended.matchingSuppression!.expiresAt!) + 60_000),
    );
    const readback = await replicaA.incident.getIncidentForReadback(
      created.incidentId,
      managerIdentity,
    );
    expect(readback.matchingSuppression?.status).toBe("released");
    expect(readback.opsInstructions).toBeUndefined();
  });
});

describe("R5-A scoped matching suppression across OwnedMobilityService & VehicleEligibilityService", () => {
  function seedScopedManualHold(
    db: SqlTransport,
    options: {
      suppressionId?: string;
      driverId?: string;
      platformCode: string | null;
      serviceBucket: string | null;
      active?: boolean;
      liftedAt?: string | null;
    },
  ) {
    const id = options.suppressionId ?? "manual:r5a-scoped";
    const driverId = options.driverId ?? command.relatedDriverId;
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();
    const nowIso = new Date().toISOString();
    const active = options.active ?? true;
    const liftedAt = options.liftedAt ?? null;
    db.rows.suppressions.set(id, {
      sourceIncidentId: id,
      driverId,
      active,
      reasonCode: "manual_ops_hold",
      expiresAt: futureIso,
      liftedAt,
      updatedAt: nowIso,
      record: {
        suppressionId: id,
        driverId,
        platformCode: options.platformCode,
        serviceBucket: options.serviceBucket,
        reason: "manual_ops_hold",
        reasonCode: "manual_ops_hold",
        reasonMessage: "R5-A scoped hold",
        status: active ? "active" : "released",
        createdAt: nowIso,
        releasedAt: liftedAt,
        expiresAt: futureIso,
        auditId: `aud-${id}`,
      },
    });
  }

  async function enabledEligibilityAssignment() {
    const context = setup();
    const { audit, registry, db } = context;
    const serviceProductService = new ServiceProductService(audit, undefined);
    const vehicleEligibilityService = new VehicleEligibilityService(
      registry,
      audit,
      undefined,
      serviceProductService,
    );
    const resolver = new EligibilityContextResolver(
      registry,
      serviceProductService,
      vehicleEligibilityService,
    );
    const evaluator = new RuntimeEligibilityEvaluator(
      resolver,
      audit,
      undefined,
      undefined,
      undefined,
    );
    const fixture = new OwnedMobilityService(
      registry,
      audit,
      new CallcenterService(audit),
      new OwnedMobilityTaskEventsService(new EventEmitter2()),
      undefined,
      undefined,
      undefined,
      vehicleEligibilityService,
      serviceProductService,
      undefined,
      evaluator,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      createEnterpriseGeoServiceStub(),
      createEnterpriseFareRepositoryStub(),
    );
    const booking = await fixture.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: new Date(Date.now() + 3600000).toISOString(),
        reservationWindowEnd: new Date(Date.now() + 7200000).toISOString(),
        pickup: { address: "台中市西屯區台灣大道1號" },
        dropoff: { address: "台中市南屯區公益路2號" },
        passenger: { name: "測試乘客", phone: "0911222333" },
      },
      "tenant-demo-001",
    );
    const job = await fixture.dispatchOrder(booking.orderId, { mode: "auto" });
    db.tables.set("ops.phase1_owned_orders", [fixture.getOrder(booking.orderId)]);
    db.tables.set("ops.phase1_dispatch_jobs", [
      fixture.getDispatchJob(job.dispatchJobId),
    ]);
    const owned = new OwnedMobilityService(
      registry,
      audit,
      new CallcenterService(audit),
      new OwnedMobilityTaskEventsService(new EventEmitter2()),
      undefined,
      new OwnedMobilityRepository(db.database()),
      undefined,
      vehicleEligibilityService,
      serviceProductService,
      undefined,
      evaluator,
    );
    await owned.onModuleInit();
    return {
      ...context,
      owned,
      booking,
      job,
      vehicleEligibilityService,
      evaluator,
    };
  }

  it.each([
    { label: "platformCode=drts", platformCode: "drts", serviceBucket: null },
    {
      label: "serviceBucket=business_dispatch",
      platformCode: null,
      serviceBucket: "business_dispatch",
    },
    {
      label: "platformCode=drts + serviceBucket=business_dispatch",
      platformCode: "drts",
      serviceBucket: "business_dispatch",
    },
  ])(
    "blocks availability, dispatch candidates (direct & eligibility-wired), and assignment for $label",
    async ({ platformCode, serviceBucket }) => {
      for (const harness of [
        await enabledAssignment(),
        await enabledEligibilityAssignment(),
      ]) {
        const { db, registry, owned, booking, job } = harness;
        seedScopedManualHold(db, { platformCode, serviceBucket });
        await registry.prepareMatchingSuppressions(command.relatedDriverId);

        expect(
          registry.getDriverAvailability(
            command.relatedDriverId,
            "business_dispatch",
          ),
        ).toBe(false);
        expect(
          (await owned.listDispatchCandidates(job.dispatchJobId)).some(
            (c) => c.driverId === command.relatedDriverId,
          ),
        ).toBe(false);
        expect(
          (await owned.listDispatchCandidates(job.dispatchJobId, true)).some(
            (c) => c.driverId === command.relatedDriverId,
          ),
        ).toBe(false);

        const beforeWriteCount = db.rows.raw.get(
          "ops.phase1_dispatch_assignments",
        )?.length ?? 0;
        await expect(
          Promise.resolve().then(() =>
            owned.assignDispatch({
              dispatchJobId: job.dispatchJobId,
              vehicleId: "veh-av-demo-001",
              driverId: command.relatedDriverId,
            }),
          ),
        ).rejects.toMatchObject({
          status: 409,
          code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
          response: {
            error: {
              code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
              details: {
                reasonCodes: ["INCIDENT_MATCHING_SUPPRESSION"],
              },
            },
          },
        });
        expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toEqual(
          [],
        );
        expect(
          db.rows.raw.get("ops.phase1_dispatch_assignments")?.length ?? 0,
        ).toBe(beforeWriteCount);
      }
    },
  );

  it.each([
    {
      label: "other platform (grab_taiwan)",
      platformCode: "grab_taiwan",
      serviceBucket: null,
    },
    {
      label: "other serviceBucket (standard_taxi)",
      platformCode: null,
      serviceBucket: "standard_taxi",
    },
    {
      label: "same platform + other bucket (drts + standard_taxi)",
      platformCode: "drts",
      serviceBucket: "standard_taxi",
    },
  ])(
    "allows DRTS business_dispatch candidates and assignment under non-matching $label suppression",
    async ({ platformCode, serviceBucket }) => {
      const { db, registry, owned, booking, job } =
        await enabledEligibilityAssignment();
      seedScopedManualHold(db, { platformCode, serviceBucket });
      await registry.prepareMatchingSuppressions(command.relatedDriverId);

      expect(
        registry.getDriverAvailability(
          command.relatedDriverId,
          "business_dispatch",
        ),
      ).toBe(true);
      expect(
        (await owned.listDispatchCandidates(job.dispatchJobId)).some(
          (c) => c.driverId === command.relatedDriverId,
        ),
      ).toBe(true);

      await owned.assignDispatch({
        dispatchJobId: job.dispatchJobId,
        vehicleId: "veh-av-demo-001",
        driverId: command.relatedDriverId,
      });
      expect(
        owned.getDispatchAssignmentsForOrder(booking.orderId),
      ).toHaveLength(1);
    },
  );

  it("fails closed when order platform or serviceBucket scope is unknown, and fails closed on omitted assertCurrentMatchingSuppressionClear target", async () => {
    const { db, registry, owned, booking, job } = await enabledAssignment();
    seedScopedManualHold(db, {
      platformCode: "grab_taiwan",
      serviceBucket: null,
    });
    await registry.prepareMatchingSuppressions(command.relatedDriverId);

    // Direct assertCurrentMatchingSuppressionClear without target must fail closed
    await expect(
      Promise.resolve().then(() =>
        registry.assertCurrentMatchingSuppressionClear(command.relatedDriverId),
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
    });

    // Mutate orderDomain to unknown on persisted order (not in forwarderSourceMap)
    const storedOrder = db.tables.get("ops.phase1_owned_orders")![0] as {
      orderDomain: string;
      serviceBucket: string;
    };
    storedOrder.orderDomain = "unknown_domain";
    await owned.onModuleInit();
    expect(
      (await owned.listDispatchCandidates(job.dispatchJobId)).some(
        (c) => c.driverId === command.relatedDriverId,
      ),
    ).toBe(false);
    await expect(
      Promise.resolve().then(() =>
        owned.assignDispatch({
          dispatchJobId: job.dispatchJobId,
          vehicleId: "veh-av-demo-001",
          driverId: command.relatedDriverId,
        }),
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
    });
    expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toEqual([]);

    // Restore owned orderDomain, set unknown serviceBucket under business_dispatch hold -> fail closed
    storedOrder.orderDomain = "owned";
    storedOrder.serviceBucket = "unknown_bucket";
    await owned.onModuleInit();
    seedScopedManualHold(db, {
      platformCode: null,
      serviceBucket: "business_dispatch",
    });
    await registry.prepareMatchingSuppressions(command.relatedDriverId);
    expect(
      (await owned.listDispatchCandidates(job.dispatchJobId)).some(
        (c) => c.driverId === command.relatedDriverId,
      ),
    ).toBe(false);
    await expect(
      Promise.resolve().then(() =>
        owned.assignDispatch({
          dispatchJobId: job.dispatchJobId,
          vehicleId: "veh-av-demo-001",
          driverId: command.relatedDriverId,
        }),
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
    });
    expect(owned.getDispatchAssignmentsForOrder(booking.orderId)).toEqual([]);
  });

  it("re-checks committed DB suppressions under driver lock during transaction (newly suppressed vs lifted mid-flight)", async () => {
    // Case A: Candidate initially clear, then scoped manual_ops_hold commits in DB before assignDispatch lock
    const caseA = await enabledAssignment();
    expect(
      (await caseA.owned.listDispatchCandidates(caseA.job.dispatchJobId)).some(
        (c) => c.driverId === command.relatedDriverId,
      ),
    ).toBe(true);
    seedScopedManualHold(caseA.db, {
      suppressionId: "manual:r5a-race-suppressed",
      platformCode: "drts",
      serviceBucket: "business_dispatch",
    });
    const callStart = caseA.db.calls.length;
    await expect(
      Promise.resolve().then(() =>
        caseA.owned.assignDispatch({
          dispatchJobId: caseA.job.dispatchJobId,
          vehicleId: "veh-av-demo-001",
          driverId: command.relatedDriverId,
        }),
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
      response: {
        error: {
          code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
          details: {
            reasonCodes: ["INCIDENT_MATCHING_SUPPRESSION"],
          },
        },
      },
    });
    const caseAQueries = caseA.db.calls.slice(callStart);
    const caseALock = caseAQueries.find(
      (q) =>
        q.text.includes("reg.phase1_registry_drivers") &&
        q.text.includes("FOR UPDATE"),
    );
    expect(caseALock?.connection).toBeGreaterThan(0);
    expect(
      caseAQueries.some(
        (q) =>
          q.connection === caseALock!.connection &&
          q.text.includes("ops.phase1_driver_matching_suppressions"),
      ),
    ).toBe(true);
    expect(caseAQueries.some((q) => q.text === "ROLLBACK")).toBe(true);
    expect(
      caseAQueries.some((q) =>
        q.text.includes("INSERT INTO ops.phase1_dispatch_assignments"),
      ),
    ).toBe(false);
    expect(
      caseA.owned.getDispatchAssignmentsForOrder(caseA.booking.orderId),
    ).toEqual([]);

    // Case B: Driver cached as suppressed (drts), then lifted in DB before assignDispatch lock -> succeeds
    const caseB = await enabledAssignment();
    seedScopedManualHold(caseB.db, {
      suppressionId: "manual:r5a-race-lift",
      platformCode: "drts",
      serviceBucket: null,
      active: true,
    });
    await caseB.registry.prepareMatchingSuppressions(command.relatedDriverId);
    expect(
      (await caseB.owned.listDispatchCandidates(caseB.job.dispatchJobId)).some(
        (c) => c.driverId === command.relatedDriverId,
      ),
    ).toBe(false);

    seedScopedManualHold(caseB.db, {
      suppressionId: "manual:r5a-race-lift",
      platformCode: "drts",
      serviceBucket: null,
      active: false,
      liftedAt: new Date().toISOString(),
    });
    await caseB.owned.assignDispatch({
      dispatchJobId: caseB.job.dispatchJobId,
      vehicleId: "veh-av-demo-001",
      driverId: command.relatedDriverId,
    });
    expect(
      caseB.owned.getDispatchAssignmentsForOrder(caseB.booking.orderId),
    ).toHaveLength(1);
  });

  it("blocks owned driver accept when matching suppression activates mid-read or via OwnedAutonomousDispatchExecutorService / repo tx lock, while preserving cross-scope, lift, reject, and on-trip transitions (R7-A)", async () => {
    const driverId = command.relatedDriverId;
    const driverIdentity = {
      authMode: "bootstrap_headers",
      actorType: "driver_user",
      actorId: driverId,
      realm: "driver",
      tenantId: null,
      roleFamilies: ["driver"],
      roles: ["driver_user"],
      scopes: ["driver:read", "driver:write"],
      requestId: null,
    } as import("../../../apps/api/src/common/auth").BootstrapRequestIdentity;

    // 1) Mid-read suppression on OwnedMobilityController.acceptDriverTask (suppression activates after getOrderForRead reads)
    const midRead = await enabledAssignment();
    const midAssignment = await midRead.fixture.assignDispatch({
      dispatchJobId: midRead.job.dispatchJobId,
      vehicleId: "veh-av-demo-001",
      driverId,
    });
    const midController = new OwnedMobilityController(
      midRead.fixture,
      {} as never,
      undefined,
      midRead.audit,
      undefined,
      midRead.registry,
    );
    const origGetOrderForRead = midRead.fixture.getOrderForRead.bind(
      midRead.fixture,
    );
    vi.spyOn(midRead.fixture, "getOrderForRead").mockImplementationOnce(
      async (orderId: string) => {
        const order = await origGetOrderForRead(orderId);
        await midRead.controller.createIncident(command);
        await midRead.registry.prepareMatchingSuppressions(driverId);
        return order;
      },
    );

    await expect(
      midController.acceptDriverTask(
        midAssignment.taskId,
        { acceptedAt: "2026-12-14T08:30:00.000Z" },
        driverIdentity,
        "req-r7a-owned-mid-read",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(
      midRead.registry.hasActiveMatchingSuppression(driverId, Date.now(), {
        platformCode: "drts",
        serviceBucket: "business_dispatch",
        failClosedOnUnknownScope: true,
      }),
    ).toBe(true);
    expect(midRead.registry.getDriverAvailability(driverId, "business_dispatch")).toBe(
      false,
    );
    expect(midRead.fixture.getDriverTask(midAssignment.taskId).status).toBe(
      "pending_acceptance",
    );
    expect(
      midRead.audit
        .listAuditLogs()
        .filter((entry) => entry.actionName === "accept_task"),
    ).toHaveLength(0);

    // 2) Direct OwnedAutonomousDispatchExecutorService.handleDriverAccept must also reject MATCHING_SUPPRESSED
    const execCtx = await enabledAssignment();
    const execAssignment = await execCtx.fixture.assignDispatch({
      dispatchJobId: execCtx.job.dispatchJobId,
      vehicleId: "veh-av-demo-001",
      driverId,
    });
    const execController = new OwnedMobilityController(
      execCtx.fixture,
      {} as never,
      undefined,
      execCtx.audit,
      undefined,
      execCtx.registry,
    );
    await execCtx.controller.createIncident(command);
    await execCtx.registry.prepareMatchingSuppressions(driverId);
    await expect(
      execController.acceptDriverTask(
        execAssignment.taskId,
        { acceptedAt: "2026-12-14T08:31:00.000Z" },
        driverIdentity,
        "req-r7a-owned-ctrl-first",
      ),
    ).rejects.toMatchObject({ status: 409, code: "MATCHING_SUPPRESSED" });

    const executor = new OwnedAutonomousDispatchExecutorService(execCtx.fixture);
    await expect(
      executor.handleDriverAccept(
        execAssignment.taskId,
        { acceptedAt: "2026-12-14T08:31:05.000Z" },
        { requestId: "req-r7a-owned-exec" },
      ),
    ).rejects.toMatchObject({ status: 409, code: "MATCHING_SUPPRESSED" });
    expect(execCtx.fixture.getDriverTask(execAssignment.taskId).status).toBe(
      "pending_acceptance",
    );

    // 3) Repository-backed in-tx lock path rechecks ops.phase1_driver_matching_suppressions with zero writes
    const txCtx = await enabledAssignment();
    const txAssignment = await txCtx.owned.assignDispatch({
      dispatchJobId: txCtx.job.dispatchJobId,
      vehicleId: "veh-av-demo-001",
      driverId,
    });
    await txCtx.controller.createIncident(command);
    const txCallStart = txCtx.db.calls.length;
    await expect(
      Promise.resolve().then(() =>
        txCtx.owned.acceptDriverTask(
          txAssignment.taskId,
          { acceptedAt: "2026-12-14T08:32:00.000Z" },
          "req-r7a-owned-tx",
        ),
      ),
    ).rejects.toMatchObject({ status: 409, code: "MATCHING_SUPPRESSED" });
    const txQueries = txCtx.db.calls.slice(txCallStart);
    const txLock = txQueries.find(
      (q) =>
        q.text.includes("reg.phase1_registry_drivers") &&
        q.text.includes("FOR UPDATE"),
    );
    expect(txLock?.connection).toBeGreaterThan(0);
    expect(
      txQueries.some(
        (q) =>
          q.connection === txLock!.connection &&
          q.text.includes("ops.phase1_driver_matching_suppressions"),
      ),
    ).toBe(true);
    expect(txQueries.some((q) => q.text === "ROLLBACK")).toBe(true);
    expect(
      txQueries.some(
        (q) =>
          q.text.includes("UPDATE ops.phase1_owned_orders") ||
          q.text.includes("INSERT INTO ops.phase1_driver_tasks") ||
          q.text.includes("UPDATE ops.phase1_driver_tasks"),
      ),
    ).toBe(false);
    expect(txCtx.owned.getDriverTask(txAssignment.taskId).status).toBe(
      "pending_acceptance",
    );

    // 4) Preserves: reject while suppressed, cross-scope allow, lift allow, and in-progress trip transitions
    const rejectResult = await execController.rejectDriverTask(
      execAssignment.taskId,
      {
        reasonCode: "driver_unavailable",
      },
      driverIdentity,
      "req-r7a-owned-reject",
    );
    expect(rejectResult.data.status).toBe("rejected");

    // Cross-scope hold (grab_taiwan) must NOT block drts accept
    const crossCtx = await enabledAssignment();
    const crossAssignment = await crossCtx.fixture.assignDispatch({
      dispatchJobId: crossCtx.job.dispatchJobId,
      vehicleId: "veh-av-demo-001",
      driverId,
    });
    const crossController = new OwnedMobilityController(
      crossCtx.fixture,
      {} as never,
      undefined,
      crossCtx.audit,
      undefined,
      crossCtx.registry,
    );
    seedScopedManualHold(crossCtx.db, {
      suppressionId: "manual:r7a-cross-platform",
      platformCode: "grab_taiwan",
      serviceBucket: null,
    });
    await crossCtx.registry.prepareMatchingSuppressions(driverId);
    const crossAccepted = await crossController.acceptDriverTask(
      crossAssignment.taskId,
      { acceptedAt: "2026-12-14T08:34:00.000Z" },
      driverIdentity,
      "req-r7a-owned-cross-ok",
    );
    expect(crossAccepted.data.status).toBe("accepted");

    // In-progress trip transitions remain allowed even if suppression activates after accept
    await crossCtx.controller.createIncident(command);
    await crossCtx.registry.prepareMatchingSuppressions(driverId);
    const departed = await crossController.departDriverTask(
      crossAssignment.taskId,
      { departedAt: "2026-12-14T08:35:00.000Z" },
      driverIdentity,
      "req-r7a-owned-depart",
    );
    expect(departed.data.status).toBe("enroute_pickup");
  });

  it("re-verifies latest task and assignment before finalizing in-memory owned accept so concurrent reject cannot be overwritten back to accepted (R8-B)", async () => {
    const driverId = command.relatedDriverId;
    const driverIdentity = {
      authMode: "bootstrap_headers",
      actorType: "driver_user",
      actorId: driverId,
      realm: "driver",
      tenantId: null,
      roleFamilies: ["driver"],
      roles: ["driver_user"],
      scopes: ["driver:read", "driver:write"],
      requestId: null,
    } as import("../../../apps/api/src/common/auth").BootstrapRequestIdentity;

    const midRead = await enabledAssignment();
    const midAssignment = await midRead.fixture.assignDispatch({
      dispatchJobId: midRead.job.dispatchJobId,
      vehicleId: "veh-av-demo-001",
      driverId,
    });
    const midController = new OwnedMobilityController(
      midRead.fixture,
      {} as never,
      undefined,
      midRead.audit,
      undefined,
      midRead.registry,
    );

    let suppressionQueryCount = 0;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      entered = r;
    });
    let release!: () => void;
    const releasePromise = new Promise<void>((r) => {
      release = r;
    });
    const origQuery = midRead.db.query.bind(midRead.db);
    vi.spyOn(midRead.db, "query").mockImplementation(
      async (text: string, params?: readonly unknown[]) => {
        if (text.includes("FROM ops.phase1_driver_matching_suppressions")) {
          suppressionQueryCount += 1;
          if (suppressionQueryCount === 2) {
            entered();
            await releasePromise;
          }
        }
        return origQuery(text, params);
      },
    );

    const acceptPromise = midController.acceptDriverTask(
      midAssignment.taskId,
      { acceptedAt: "2026-12-14T08:40:00.000Z" },
      driverIdentity,
      "req-r8b-owned-accept",
    );
    await enteredPromise;

    const rejectResp = await midController.rejectDriverTask(
      midAssignment.taskId,
      {
        reasonCode: "driver_unavailable",
      },
      driverIdentity,
      "req-r8b-owned-reject",
    );
    expect(rejectResp.data.status).toBe("rejected");

    release();
    await expect(acceptPromise).rejects.toMatchObject({
      status: 409,
      code: "DRIVER_TASK_TRANSITION_INVALID",
    });
    expect(midRead.fixture.getDriverTask(midAssignment.taskId).status).toBe(
      "rejected",
    );
    expect(
      midRead.fixture
        .getDispatchAssignmentsForOrder(midRead.booking.orderId)
        .find((a) => a.assignmentId === midAssignment.assignmentId)?.status,
    ).toBe("rejected");
    expect(
      midRead.fixture.getOrder(midRead.booking.orderId).status,
    ).not.toBe("driver_accepted");
    expect(
      midRead.audit
        .listAuditLogs()
        .filter((entry) => entry.actionName === "accept_task"),
    ).toHaveLength(0);
  });

  it("treats forwarded mirror tasks as forwarded read-only across ForwarderController and blocks all owned lifecycle actions on OwnedMobilityController & OwnedMobilityService while keeping genuine owned tasks working (R10-B)", async () => {
    const driverId = command.relatedDriverId;
    const driverIdentity = {
      authMode: "bootstrap_headers",
      actorType: "driver_user",
      actorId: driverId,
      realm: "driver",
      tenantId: null,
      roleFamilies: ["driver"],
      roles: ["driver_user"],
      scopes: ["driver:read", "driver:write"],
      requestId: null,
    } as import("../../../apps/api/src/common/auth").BootstrapRequestIdentity;

    // 1) Mirror task registered via registerForwarderSource before assignDispatch
    const mirrorCtx = await enabledAssignment();
    mirrorCtx.fixture.registerForwarderSource(
      mirrorCtx.booking.orderId,
      "forwarder_sandbox",
    );
    const mirrorAssignment = await mirrorCtx.fixture.assignDispatch({
      dispatchJobId: mirrorCtx.job.dispatchJobId,
      vehicleId: "veh-av-demo-001",
      driverId,
    });
    const ownedController = new OwnedMobilityController(
      mirrorCtx.fixture,
      {} as never,
      undefined,
      mirrorCtx.audit,
      undefined,
      mirrorCtx.registry,
    );
    const forwarderService = new ForwarderService(
      mirrorCtx.registry,
      mirrorCtx.audit,
      [],
      undefined,
      mirrorCtx.fixture,
    );
    const forwarderController = new ForwarderController(
      forwarderService,
      mirrorCtx.audit,
      mirrorCtx.registry,
    );

    const ownedTaskResp = await ownedController.getDriverTask(
      mirrorAssignment.taskId,
      driverIdentity,
      "req-r10b-owned-get",
    );
    expect(ownedTaskResp.data.sourcePlatform).toBe("forwarder_sandbox");
    expect(ownedTaskResp.data.availableActions).toEqual([]);

    const viewResp = await forwarderController.getDriverTaskView(
      mirrorAssignment.taskId,
      driverIdentity,
      undefined,
      "req-r10b-fwd-view",
    );
    expect(viewResp.data).toMatchObject({
      taskId: mirrorAssignment.taskId,
      orderDomain: "forwarded",
      sourcePlatform: "forwarder_sandbox",
      routeLocked: true,
      allowedActions: [],
      availableActions: [],
      fareAuthority: "external_platform",
      settlementAuthority: "external_platform",
      driverPayoutAuthority: "external_platform",
    });

    const listResp = await forwarderController.listDriverTaskViews(
      driverIdentity,
      undefined,
      "req-r10b-fwd-list",
    );
    expect(
      listResp.data.items.find(
        (item) => item.taskId === mirrorAssignment.taskId,
      ),
    ).toMatchObject({
      orderDomain: "forwarded",
      sourcePlatform: "forwarder_sandbox",
      routeLocked: true,
      allowedActions: [],
      availableActions: [],
    });

    // All 7 owned controller write actions must fail 403 ACTION_NOT_AUTHORIZED
    await expect(
      ownedController.acceptDriverTask(
        mirrorAssignment.taskId,
        { acceptedAt: "2026-12-14T08:50:00.000Z" },
        driverIdentity,
        "req-r10b-acc",
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACTION_NOT_AUTHORIZED" });
    await expect(
      ownedController.rejectDriverTask(
        mirrorAssignment.taskId,
        {
          reasonCode: "driver_unavailable",
        },
        driverIdentity,
        "req-r10b-rej",
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACTION_NOT_AUTHORIZED" });
    await expect(
      ownedController.departDriverTask(
        mirrorAssignment.taskId,
        { departedAt: "2026-12-14T08:50:02.000Z" },
        driverIdentity,
        "req-r10b-dep",
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACTION_NOT_AUTHORIZED" });
    await expect(
      ownedController.updateDriverTaskEta(
        mirrorAssignment.taskId,
        { etaMinutes: 5 },
        driverIdentity,
        "req-r10b-eta",
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACTION_NOT_AUTHORIZED" });
    await expect(
      ownedController.arrivePickup(
        mirrorAssignment.taskId,
        { arrivedAt: "2026-12-14T08:50:03.000Z" },
        driverIdentity,
        "req-r10b-arr",
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACTION_NOT_AUTHORIZED" });
    await expect(
      ownedController.startDriverTask(
        mirrorAssignment.taskId,
        { startedAt: "2026-12-14T08:50:04.000Z" },
        driverIdentity,
        "req-r10b-start",
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACTION_NOT_AUTHORIZED" });
    await expect(
      ownedController.completeDriverTask(
        mirrorAssignment.taskId,
        {
          completedAt: "2026-12-14T08:50:05.000Z",
          actualDistanceKm: 1.5,
          actualDurationSec: 120,
        },
        driverIdentity,
        "req-r10b-comp",
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACTION_NOT_AUTHORIZED" });

    // Direct OwnedMobilityService calls must also reject 403 ACTION_NOT_AUTHORIZED
    await expect(
      mirrorCtx.fixture.acceptDriverTask(
        mirrorAssignment.taskId,
        { acceptedAt: "2026-12-14T08:50:06.000Z" },
        "req-r10b-svc-acc",
      ),
    ).rejects.toMatchObject({ status: 403, code: "ACTION_NOT_AUTHORIZED" });

    expect(mirrorCtx.fixture.getDriverTask(mirrorAssignment.taskId).status).toBe(
      "pending_acceptance",
    );
    expect(
      mirrorCtx.audit
        .listAuditLogs()
        .filter((entry) => entry.resourceId === mirrorAssignment.taskId),
    ).toHaveLength(0);

    // 2) Genuine owned task (no registerForwarderSource) still works normally
    const ownedCtx = await enabledAssignment();
    const ownedAssignment = await ownedCtx.fixture.assignDispatch({
      dispatchJobId: ownedCtx.job.dispatchJobId,
      vehicleId: "veh-av-demo-001",
      driverId,
    });
    const genuineOwnedController = new OwnedMobilityController(
      ownedCtx.fixture,
      {} as never,
      undefined,
      ownedCtx.audit,
      undefined,
      ownedCtx.registry,
    );
    const genuineForwarder = new ForwarderController(
      new ForwarderService(
        ownedCtx.registry,
        ownedCtx.audit,
        [],
        undefined,
        ownedCtx.fixture,
      ),
      ownedCtx.audit,
      ownedCtx.registry,
    );
    const genuineView = await genuineForwarder.getDriverTaskView(
      ownedAssignment.taskId,
      driverIdentity,
      undefined,
      "req-r10b-gen-view",
    );
    expect(genuineView.data).toMatchObject({
      orderDomain: "owned",
      sourcePlatform: "drts",
      routeLocked: false,
    });
    const acc = await genuineOwnedController.acceptDriverTask(
      ownedAssignment.taskId,
      { acceptedAt: "2026-12-14T08:55:00.000Z" },
      driverIdentity,
      "req-r10b-gen-acc",
    );
    expect(acc.data.status).toBe("accepted");
    const dep = await genuineOwnedController.departDriverTask(
      ownedAssignment.taskId,
      { departedAt: "2026-12-14T08:56:00.000Z" },
      driverIdentity,
      "req-r10b-gen-dep",
    );
    expect(dep.data.status).toBe("enroute_pickup");
    const arr = await genuineOwnedController.arrivePickup(
      ownedAssignment.taskId,
      { arrivedAt: "2026-12-14T08:57:00.000Z" },
      driverIdentity,
      "req-r10b-gen-arr",
    );
    expect(arr.data.status).toBe("arrived_pickup");
    const started = await genuineOwnedController.startDriverTask(
      ownedAssignment.taskId,
      { startedAt: "2026-12-14T08:58:00.000Z" },
      driverIdentity,
      "req-r10b-gen-start",
    );
    expect(started.data.status).toBe("on_trip");
  });
});
