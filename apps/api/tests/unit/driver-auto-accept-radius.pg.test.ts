import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverDeviceSessionRepository } from "../../src/modules/auth/driver-device-session.repository";
import { DriverSettingsRepository } from "../../src/modules/driver-settings/driver-settings.repository";
import { DriverSettingsService } from "../../src/modules/driver-settings/driver-settings.service";
import { lockOwnedAvailability } from "../../src/modules/driver-settings/owned-auto-accept";
import {
  lockDispatchLocation,
  withinOwnedDispatchRadius,
} from "../../src/modules/driver-settings/owned-dispatch-radius";
import { RegulatoryRegistryRepository } from "../../src/modules/regulatory-registry/regulatory-registry.repository";
import { ShiftAttendanceRepository } from "../../src/modules/shift-attendance/shift-attendance.repository";
import { ShiftAttendanceService } from "../../src/modules/shift-attendance/shift-attendance.service";

// The hosted API unit shards migrate their PostgreSQL database before Vitest.
// Use production writers inside a rollback-only transaction for each fixture.
describe.skipIf(!process.env.DATABASE_URL)(
  "owned dispatch authorities on PostgreSQL",
  () => {
    const database = new DatabaseService();
    afterAll(() => database.onModuleDestroy());
    afterEach(() => vi.unstubAllEnvs());

    async function isolated(check: () => Promise<void>) {
      const rollback = new Error("rollback dispatch fixture");
      try {
        await database.withTransaction(async () => {
          await check();
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      }
    }

    it("reads the current radius and does not resurrect revoked consent from a stale settings cache", async () => {
      vi.stubEnv("DRTS_OWNED_AUTO_ACCEPT_ALLOWED", "true");
      await isolated(async () => {
        const driverId = randomUUID();
        const peer = () =>
          new DriverSettingsService(
            new AuditNotificationService(),
            new DriverSettingsRepository(database),
          );
        const first = peer();
        const second = peer();
        await first.updateSettings(driverId, {
          maxAcceptRadius: 5,
          autoAcceptEnabled: true,
          autoAcceptByPlatform: { owned: true },
        });
        expect(
          (await second.readForDispatch([driverId], database)).get(driverId)
            ?.autoAcceptByPlatform?.owned,
        ).toBe(true);
        await second.updateSettings(driverId, {
          maxAcceptRadius: 1,
          autoAcceptByPlatform: { owned: false },
        });
        const saved = await first.updateSettings(driverId, {
          notificationsEnabled: false,
        });
        expect(saved).toMatchObject({
          maxAcceptRadius: 1,
          notificationsEnabled: false,
          autoAcceptEnabled: true,
          autoAcceptByPlatform: { owned: false },
        });
        const result = await peer().readForDispatch(
          [driverId, randomUUID()],
          database,
        );
        expect([...result.values()]).toEqual([saved]);
      });
    });

    it("binds an in-range heartbeat to the active shift and device, and denies acceptance on revocation", async () => {
      await isolated(async () => {
        const driverId = randomUUID();
        const vehicleId = randomUUID();
        const deviceId = randomUUID();
        const shift = await new ShiftAttendanceService(
          new AuditNotificationService(),
        ).clockIn({ driverId, vehicleId });
        await new ShiftAttendanceRepository(database).persistChanges({
          shifts: [{ ...shift, shiftId: randomUUID() }],
        });
        const bindings = new DriverDeviceSessionRepository(database);
        const time = new Date().toISOString();
        const binding = await bindings.saveBinding({
          bindingId: randomUUID(),
          driverId,
          deviceId,
          deviceLabel: null,
          status: "active",
          issuedAt: time,
          refreshedAt: time,
          revokedAt: null,
          createdAt: time,
          updatedAt: time,
        });
        await new RegulatoryRegistryRepository(
          database,
        ).recordDriverLocationEvent({
          eventId: randomUUID(),
          driverId,
          deviceId,
          vehicleId,
          taskId: null,
          sequenceNo: 1,
          recordedAt: time,
          lat: 24.25,
          lng: 120.52,
          accuracyM: 10,
          workState: "available",
          appState: "foreground",
          transportMode: "foreground",
          networkType: "wifi",
        });
        const currentLocation = await lockDispatchLocation(database, driverId);
        expect(
          withinOwnedDispatchRadius(
            { address: "Pickup", lat: 24.251, lng: 120.52 },
            { driverId, currentLocation },
            1,
          ),
        ).toBe(true);
        expect(
          await lockOwnedAvailability(database, driverId, vehicleId),
        ).toEqual(currentLocation);
        expect(
          await lockOwnedAvailability(database, driverId, randomUUID()),
        ).toBeNull();
        await bindings.saveBinding({
          ...binding,
          status: "revoked",
          revokedAt: time,
        });
        expect(
          await lockOwnedAvailability(database, driverId, vehicleId),
        ).toBeNull();
      });
    });
  },
);
