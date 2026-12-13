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

async function fixture(distanceKm = 0.1) {
  const events = new EventEmitter2();
  const audit = new AuditNotificationService();
  const dispatchEvents = new OpsDispatchEventsService(events);
  const registry = new RegulatoryRegistryService(
    dispatchEvents,
    audit,
    new DriverProfileService(audit),
  );
  const settings = new DriverSettingsService(audit);
  const mobility = new OwnedMobilityService(
    registry,
    audit,
    new CallcenterService(audit),
    new OwnedMobilityTaskEventsService(events),
    dispatchEvents,
    ...(Array<undefined>(23).fill(undefined) as []),
    settings,
  );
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
