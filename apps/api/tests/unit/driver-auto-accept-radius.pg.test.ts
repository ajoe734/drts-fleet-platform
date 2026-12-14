import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { PlatformPresenceRepository } from "../../src/modules/platform-presence/platform-presence.repository";
import { PlatformPresenceService } from "../../src/modules/platform-presence/platform-presence.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { OwnedMobilityRepository } from "../../src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverDeviceSessionRepository } from "../../src/modules/auth/driver-device-session.repository";
import { DriverSettingsController } from "../../src/modules/driver-settings/driver-settings.controller";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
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

    it.each([true, false])(
      "checks the locked order before writing a no-supply job (peer cancelled: %s)",
      async (cancel) => {
        await isolated(async () => {
          const repository = new OwnedMobilityRepository(database);
          const peer = (persisted = true) => {
            const audit = new AuditNotificationService();
            const events = new EventEmitter2();
            const ops = new OpsDispatchEventsService(events);
            const settings = new DriverSettingsService(
              audit,
              new DriverSettingsRepository(database),
            );
            const args: ConstructorParameters<typeof OwnedMobilityService> = [
              new RegulatoryRegistryService(
                ops,
                audit,
                new DriverProfileService(audit),
              ),
              audit,
              new CallcenterService(audit),
              new OwnedMobilityTaskEventsService(events),
              ops,
              persisted ? repository : undefined,
            ];
            args[28] = settings;
            return { service: new OwnedMobilityService(...args), settings };
          };
          // Use separate service projections and real repository transitions.
          // The outer rollback isolates the fixture. The two commands are
          // ordered via savepoints, not concurrent PostgreSQL connections.
          const order = await peer(false).service.createPassengerOrder({
            pickup: { address: "No location" },
            dropoff: { address: "Destination" },
            passenger: { name: "Test rider", phone: "0900000000" },
          });
          const { orderId } = order;
          await repository.persistChanges({ orders: [order] });
          const { service, settings } = peer();
          const other = peer().service;
          const read = settings.readForDispatch.bind(settings);
          vi.spyOn(settings, "readForDispatch").mockImplementationOnce(
            async (...args) => {
              const result = await read(...args);
              if (cancel) {
                await other.prepareOrderAction({ orderId });
                await other.cancelOwnedOrder(orderId, {
                  reason: "changed plans",
                });
                expect(other.getOrder(orderId).status).toBe("cancelled");
              }
              return result;
            },
          );
          const dispatch = service.executeAutoDispatch(orderId);
          if (cancel)
            await expect(dispatch).rejects.toMatchObject({
              code: "DISPATCH_ROUND_SUPERSEDED",
            });
          else
            await expect(dispatch).resolves.toMatchObject({
              status: "no_supply",
            });
          const stored = await repository.loadOrderActionContext({ orderId });
          expect(stored?.orders[0]).toMatchObject({
            status: cancel ? "cancelled" : "delayed_queue",
            cancelReason: cancel ? "changed plans" : null,
          });
          expect(stored?.dispatchJobs).toHaveLength(cancel ? 0 : 1);
          expect(stored?.dispatchAssignments).toEqual([]);
          expect(stored?.driverTasks).toEqual([]);
          expect(
            service.getAutonomousDispatchExecutor().getOutboxRecords(),
          ).toEqual([]);
        });
      },
    );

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
        const identity = {
          realm: "driver",
          actorId: driverId,
        } as BootstrapRequestIdentity;
        const firstApi = new DriverSettingsController(first);
        const secondApi = new DriverSettingsController(second);
        await first.updateSettings(driverId, {
          maxAcceptRadius: 5,
          autoAcceptEnabled: true,
          autoAcceptByPlatform: { owned: true },
        });
        expect(
          (await second.readForDispatch([driverId], database)).get(driverId)
            ?.autoAcceptByPlatform?.owned,
        ).toBe(true);
        expect(
          (await secondApi.getSettings(driverId, identity)).data,
        ).toMatchObject({
          autoAcceptByPlatform: { owned: true },
          maxAcceptRadius: 5,
        });
        await second.updateSettings(driverId, {
          maxAcceptRadius: 1,
          autoAcceptByPlatform: { owned: false },
        });
        expect((await firstApi.listAll(identity)).data.items).toMatchObject([
          {
            autoAcceptByPlatform: { owned: false },
            maxAcceptRadius: 1,
          },
        ]);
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
        const registry = new RegulatoryRegistryRepository(database);
        const audit = new AuditNotificationService();
        const seed = new RegulatoryRegistryService(
          new OpsDispatchEventsService(new EventEmitter2()),
          audit,
          new DriverProfileService(audit),
        )
          .listDrivers()
          .find((row) => row.driverId === "drv-demo-001")!;
        const driver = { ...seed, driverId, workState: "available" as const };
        await registry.persistChanges({ drivers: [driver] });
        await registry.recordDriverLocationEvent({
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
        await registry.persistChanges({
          drivers: [{ ...driver, workState: "offline" }],
        });
        expect(
          await lockOwnedAvailability(database, driverId, vehicleId),
        ).toBeNull();
        await registry.persistChanges({ drivers: [driver] });
        const presence = new PlatformPresenceService(
          new PlatformPresenceRepository(database),
        );
        await presence.setBusy(driverId, "grab");
        expect(
          await lockOwnedAvailability(database, driverId, vehicleId),
        ).toBeNull();
        await presence.setOffline(driverId, "grab");
        expect(
          await lockOwnedAvailability(database, driverId, vehicleId),
        ).toEqual(currentLocation);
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
