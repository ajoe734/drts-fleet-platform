import {
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
} from "../../../../tests/unit/enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { DriverSettingsService } from "../../src/modules/driver-settings/driver-settings.service";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";

const driverId = "drv-demo-001";
const pickup = { address: "Test pickup", lat: 24.25, lng: 120.52 };
const now = "2026-12-12T07:30:00.000Z";

async function fixture(distanceKm: number | null = 0.1) {
  const events = new EventEmitter2();
  const audit = new AuditNotificationService();
  const dispatchEvents = new OpsDispatchEventsService(events);
  const registry = new RegulatoryRegistryService(
    dispatchEvents,
    audit,
    new DriverProfileService(audit),
  );
  const settings = new DriverSettingsService(audit);
  const args: ConstructorParameters<typeof OwnedMobilityService> = [
    registry,
    audit,
    new CallcenterService(audit),
    new OwnedMobilityTaskEventsService(events),
    dispatchEvents,
  ];
  args[24] = createEnterpriseGeoServiceStub();
  args[25] = createEnterpriseFareRepositoryStub();
  args[28] = settings;
  const mobility = new OwnedMobilityService(...args);
  if (distanceKm !== null)
    await registry.recordDriverLocation({
      driverId,
      lat: pickup.lat + (distanceKm / 6371) * (180 / Math.PI),
      lng: pickup.lng,
      accuracyM: 10,
    });
  const { orderId } = await mobility.createPassengerOrder({
    pickup,
    dropoff: { address: "Test destination", lat: 24.27, lng: 120.55 },
    passenger: { name: "Probe rider", phone: "0900000000" },
  });
  const candidates = async () =>
    (await mobility.listEligibleDispatchCandidatesForOrder(orderId)).map(
      (c) => c.driverId,
    );
  return { registry, mobility, settings, orderId, candidates, audit };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(now));
  vi.stubEnv("DRTS_OWNED_AUTO_ACCEPT_ALLOWED", "true");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("owned dispatch preferences", () => {
  it("applies a saved kilometre limit even though ETA rounds to the same minute", async () => {
    const { settings, candidates } = await fixture(1.001);
    expect(await candidates()).toContain(driverId);
    await settings.updateSettings(driverId, { maxAcceptRadius: 1 });
    expect(await candidates()).not.toContain(driverId);
  });

  it("rejects opt-in when the platform has not allowed it", async () => {
    vi.stubEnv("DRTS_OWNED_AUTO_ACCEPT_ALLOWED", undefined);
    const { settings } = await fixture();
    await expect(
      settings.updateSettings(driverId, {
        autoAcceptByPlatform: { owned: true },
      }),
    ).rejects.toMatchObject({ code: "AUTO_ACCEPT_NOT_ALLOWED" });
  });

  it("preserves explicit consent independently of legacy global preferences", async () => {
    const { settings } = await fixture();
    const old = await settings.updateSettings(driverId, {
      autoAcceptEnabled: true,
    });
    expect(old.autoAcceptByPlatform?.owned).not.toBe(true);
    await settings.updateSettings(driverId, {
      autoAcceptByPlatform: { owned: true },
    });
    const saved = await settings.updateSettings(driverId, { language: "en" });
    expect(saved.autoAcceptByPlatform?.owned).toBe(true);
    expect(saved.autoAcceptEnabled).toBe(true);
  });
});

describe("automatic matching and manual assignment", () => {
  it.each([5, 5.001])(
    "checks the inclusive default of 5 km at %s km",
    async (distance) => {
      const { candidates, settings } = await fixture(distance);
      expect((await candidates()).includes(driverId)).toBe(distance === 5);
      await settings.updateSettings(driverId, { maxAcceptRadius: 6 });
      expect(await candidates()).toContain(driverId);
      await settings.updateSettings(driverId, { maxAcceptRadius: null });
      expect((await candidates()).includes(driverId)).toBe(distance === 5);
    },
  );

  it("excludes stale positions at matching time, including offline reuploads", async () => {
    const { registry, candidates, mobility, orderId } = await fixture();
    vi.setSystemTime(Date.parse(now) + 90000);
    expect(await candidates()).toContain(driverId);
    vi.setSystemTime(Date.parse(now) + 90002);
    await registry.recordDriverLocation({
      driverId,
      lat: pickup.lat,
      lng: pickup.lng,
      recordedAt: new Date(Date.parse(now) + 1).toISOString(),
    });
    expect(await candidates()).not.toContain(driverId);
    expect(await mobility.executeAutoDispatch(orderId)).toMatchObject({
      status: "no_supply",
    });
    expect(mobility.getDriverTasksForOrder(orderId)).toHaveLength(0);
  });

  it("requires a driver position with adequate accuracy", async () => {
    const { registry, candidates } = await fixture(null);
    expect(await candidates()).not.toContain(driverId);
    await registry.recordDriverLocation({
      driverId,
      lat: pickup.lat,
      lng: pickup.lng,
      accuracyM: 101,
    });
    expect(await candidates()).not.toContain(driverId);
  });

  it("does not turn a fallback ETA for a text pickup into a valid distance", async () => {
    const { mobility } = await fixture();
    const { orderId } = await mobility.createPassengerOrder({
      pickup: { address: "No pin" },
      dropoff: { address: "Destination" },
      passenger: { name: "Probe rider", phone: "0900000000" },
    });
    expect(
      await mobility.listEligibleDispatchCandidatesForOrder(orderId),
    ).toEqual([]);
  });

  it("applies a driver's radius when business reservations enter matching", async () => {
    const { mobility, settings } = await fixture(2);
    const { orderId } = await mobility.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: new Date(Date.now() + 3600000).toISOString(),
        reservationWindowEnd: new Date(Date.now() + 7200000).toISOString(),
        pickup,
        dropoff: { address: "Destination", lat: 24.27, lng: 120.55 },
        passenger: { name: "Probe rider", phone: "0900000000" },
      },
      "tenant-demo-001",
    );
    expect(
      await mobility.listEligibleDispatchCandidatesForOrder(orderId),
    ).toEqual([expect.objectContaining({ driverId })]);
    await settings.updateSettings(driverId, { maxAcceptRadius: 1 });
    expect(
      await mobility.listEligibleDispatchCandidatesForOrder(orderId),
    ).toEqual([]);
  });

  it("keeps a qualified manual assignment outside the radius pending until manually accepted", async () => {
    const { mobility, settings, orderId } = await fixture(2);
    const { dispatchJobId } = await mobility.dispatchOrder(orderId, {
      mode: "auto",
    });
    await settings.updateSettings(driverId, {
      maxAcceptRadius: 1,
      autoAcceptByPlatform: { owned: true },
    });
    expect(
      await mobility.listEligibleDispatchCandidatesForOrder(orderId),
    ).toEqual([]);
    const [pair] = await mobility.listDispatchCandidates(dispatchJobId);
    expect(pair?.driverId).toBe(driverId);
    const { taskId } = await mobility.assignDispatch({
      dispatchJobId,
      driverId,
      vehicleId: pair!.vehicleId,
    });
    expect(mobility.getDriverTask(taskId).status).toBe("pending_acceptance");
    await mobility.acceptDriverTask(taskId, { acceptedAt: now });
    expect(mobility.getOrder(orderId).status).toBe("driver_accepted");
  });

  it("does not apply owned preferences to a forwarder mirror", async () => {
    const { mobility, settings, orderId, candidates } = await fixture(2);
    await settings.updateSettings(driverId, { maxAcceptRadius: 1 });
    expect(await candidates()).toEqual([]);
    mobility.registerForwarderSource(orderId, "forwarder_sandbox");
    expect(await candidates()).toContain(driverId);
  });
});
