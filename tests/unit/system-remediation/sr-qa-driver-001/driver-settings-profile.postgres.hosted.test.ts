import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { ApiClient } from "@drts/api-client";
import type { DriverProfileRecord, DriverSettings } from "@drts/contracts";

import { DatabaseService } from "../../../../apps/api/src/common/db/database.service";
import { InMemoryDocumentArtifactStore } from "../../../../apps/api/src/common/document-artifacts";
import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementService } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { DriverProfileController } from "../../../../apps/api/src/modules/driver-profile/driver-profile.controller";
import { DriverProfileRepository } from "../../../../apps/api/src/modules/driver-profile/driver-profile.repository";
import { DriverProfileService } from "../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { DriverSettingsController } from "../../../../apps/api/src/modules/driver-settings/driver-settings.controller";
import { DriverSettingsRepository } from "../../../../apps/api/src/modules/driver-settings/driver-settings.repository";
import { DriverSettingsService } from "../../../../apps/api/src/modules/driver-settings/driver-settings.service";
import { OWNED_MOBILITY_TRIP_COMPLETED_EVENT } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-events";
import { OwnedMobilityTaskEventsService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import { TenantPartnerService } from "../../../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import {
  buildProfileCommand,
  buildSettingsCommand,
  profileValuesFromRecord,
  settingsValuesFromRecord,
  validateProfileValues,
  validateSettingsValues,
} from "../../../../apps/driver-app/lib/settings-form";
import {
  ENTERPRISE_QUOTE_FARE_TARIFF,
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
} from "../../enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";
import {
  TENANT,
  admin,
  command,
} from "../sr-accept-001/partner-fare-invoice-fixture";

// Hosted CI runs with GITHUB_ACTIONS=true and DATABASE_URL; local VM
// verification explicitly opts in with C060_ALLOW_LOCAL_PG=true.
const hosted =
  (process.env.GITHUB_ACTIONS === "true" ||
    process.env.C060_ALLOW_LOCAL_PG === "true") &&
  Boolean(process.env.DATABASE_URL);

const { EventEmitter2 } = createRequire(resolve("apps/api/package.json"))(
  "eventemitter2",
);
const { Pool } = createRequire(resolve("apps/api/package.json"))("pg");

async function createInstance(driverId: string, label: string) {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    max: 1,
  });
  const database = new DatabaseService(pool);
  const audit = new AuditNotificationService();
  const profileService = new DriverProfileService(
    audit,
    new DriverProfileRepository(database),
  );
  const settingsService = new DriverSettingsService(
    audit,
    new DriverSettingsRepository(database),
  );
  await profileService.onModuleInit();
  await settingsService.onModuleInit();

  const profileController = new DriverProfileController(profileService, audit);
  const settingsController = new DriverSettingsController(settingsService);
  const person = {
    authMode: "bootstrap_headers" as const,
    realm: "driver" as const,
    actorType: "driver_user" as const,
    actorId: driverId,
    tenantId: null,
    roleFamilies: ["driver" as const],
    roles: ["driver_user"],
    scopes: ["driver:read", "driver:write"],
    requestId: null,
  };
  let seq = 0;

  const client = new ApiClient({
    baseUrl: "https://example.test",
    fetch: async (url, init) => {
      const parsed = new URL(String(url));
      expect(parsed.origin).toBe("https://example.test");
      const action = `${init?.method ?? "GET"} ${parsed.pathname.replace(driverId, "<driver>")}`;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const requestId = `c060-${label}-${++seq}`;
      let output: unknown;
      switch (action) {
        case "GET /api/driver/profile":
          output = await profileController.getProfile(person, requestId);
          break;
        case "POST /api/driver/profile":
          output = await profileController.createProfile(
            person,
            body,
            requestId,
          );
          break;
        case "PATCH /api/driver/profile":
          output = await profileController.updateProfile(
            person,
            body,
            requestId,
          );
          break;
        case "GET /api/driver-settings/<driver>":
          output = await settingsController.getSettings(
            driverId,
            person,
            requestId,
          );
          break;
        case "PATCH /api/driver-settings/<driver>":
          output = await settingsController.updateSettings(
            driverId,
            body,
            person,
            requestId,
          );
          break;
        default:
          throw new Error(`Unexpected SDK call: ${action}`);
      }
      return new Response(JSON.stringify(output), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const stored = async () => {
    const { rows } = await pool.query(
      `SELECT p.record AS p, s.record AS s
       FROM ops.phase1_driver_profiles p
       JOIN ops.phase1_driver_settings s ON s.driver_id = p.driver_id
       WHERE p.driver_id = $1`,
      [driverId],
    );
    expect(rows).toHaveLength(1);
    return rows[0] as { p: DriverProfileRecord; s: DriverSettings };
  };

  return {
    pool,
    database,
    audit,
    client,
    stored,
    close: async () => {
      await database.onModuleDestroy();
    },
  };
}

async function runDispatchAndStatementJourney(
  audit: AuditNotificationService,
  driverId: string,
  expectedDelivered: boolean,
) {
  const initialIds = new Set(
    audit.listNotifications().map((item) => item.notificationId),
  );
  const recent = () =>
    audit
      .listNotifications()
      .filter((item) => !initialIds.has(item.notificationId));
  const byTitle = (title: string) =>
    recent().filter((item) => item.channel === "driver_task" && item.title === title);

  vi.stubGlobal("fetch", async () => {
    throw new Error("Offline fixture cannot make external requests");
  });
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date("2026-09-15T01:00:00.000Z"),
  });

  try {
    const bus = new EventEmitter2();
    const events: Array<{ orderId: string }> = [];
    const billing = new BillingSettlementService(
      audit,
      undefined,
      undefined,
      undefined,
      new InMemoryDocumentArtifactStore(),
    );
    bus.on(OWNED_MOBILITY_TRIP_COMPLETED_EVENT, async (event: { orderId: string }) => {
      events.push(event);
      await billing.handleOwnedMobilityTripCompleted(event as never);
    });

    const tenantPartner = new TenantPartnerService(audit as never);
    const products = new ServiceProductService(audit as never, undefined);
    products.createServiceProduct({
      serviceProductType: "travel_agency_transfer",
      displayName: "Synthetic travel package (partner pays directly)",
      timing: "reservation",
      active: true,
      allowedLicenseTypes: ["business_vehicle"],
      defaultBillingMode: "partner_settlement",
      defaultProofRequirements: ["photo"],
    });
    const registry = {
      prepareMatchingSuppressions: () => undefined,
      assertCurrentMatchingSuppressionClear: () => undefined,
      getEligibleCandidates: vi.fn(() => [
        {
          driverId,
          vehicleId: `vehicle-${driverId}`,
          etaMinutes: 6,
          operatingArea: "taipei",
          serviceBuckets: ["business_dispatch"],
        },
      ]),
      getVehicleDispatchability: vi.fn(() => true),
      getDriverAvailability: vi.fn(() => true),
    };
    const mobility = new OwnedMobilityService(
      registry as never,
      audit as never,
      {
        registerRecordingAttachmentListener: vi.fn(),
        registerRecordingStateChangeListener: vi.fn(),
        linkOrderToCallSession: vi.fn(),
      } as never,
      new OwnedMobilityTaskEventsService(bus),
      new OpsDispatchEventsService(bus),
      undefined,
      tenantPartner,
      {
        resolveRuntimeVehicleCapability: () => ({
          active: true,
          seatCount: 4,
          luggageCapacity: 4,
        }),
        resolveServiceProductForOwnedOrder: (order: {
          businessDispatchSubtype: string;
        }) => order.businessDispatchSubtype,
        listEligibleSupply: () => registry.getEligibleCandidates(),
        assertDispatchAssignmentEligible: () => undefined,
      } as never,
      products,
      bus,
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
      undefined,
      createEnterpriseGeoServiceStub(),
      createEnterpriseFareRepositoryStub(ENTERPRISE_QUOTE_FARE_TARIFF),
    );
    tenantPartner.registerOrderFeedProvider(() => mobility.listOrders());

    await billing.publishDriverFeePlan({
      planName: "C060 Fixture",
      version: "qa-15",
      serviceFeeBps: 1500,
      reimbursementMode: "platform_funded",
    });
    const verification = await tenantPartner.verifyPartnerEligibility(
      { entrySlug: "bank-demo-alpha-airport", cardLast4: "2468" },
      "qa",
    );
    expect(verification.verificationStatus).toBe("eligible");

    const { orderId } = await mobility.createTenantBooking(
      {
        ...command("credit_card_airport_transfer"),
        partnerEntrySlug: verification.partnerEntrySlug,
        eligibilityVerificationId: verification.eligibilityVerificationId,
      } as never,
      TENANT,
      admin,
      `qa-book-${driverId}`,
    );

    const job = mobility.dispatchOrder(orderId, { mode: "auto" }, "dispatch-1");
    const assignment = await mobility.assignDispatch(
      {
        dispatchJobId: job.dispatchJobId,
        vehicleId: `vehicle-${driverId}`,
        driverId,
      },
      "assign-1",
    );
    const taskId = assignment.taskId;
    await mobility.acceptDriverTask(taskId, {
      acceptedAt: "2026-09-15T01:05:00.000Z",
    });
    await mobility.departDriverTask(taskId, {
      departedAt: "2026-09-15T01:10:00.000Z",
    });
    await mobility.arrivedPickup(taskId, {
      arrivedAt: "2026-09-15T01:20:00.000Z",
    });
    await mobility.startDriverTask(taskId, {
      startedAt: "2026-09-15T01:25:00.000Z",
    });
    await mobility.completeDriverTask(
      taskId,
      {
        completedAt: "2026-09-15T01:45:00.000Z",
        actualDistanceKm: 12.5,
        actualDurationSec: 1200,
        proof: { photos: ["cHJvb2Y="] },
      },
      "complete-1",
    );

    const task = mobility.listDriverTasks().find((item) => item.taskId === taskId)!;
    expect(task).toMatchObject({
      driverId,
      status: "completed",
      orderId,
      fare: { amountMinor: 110000 },
    });
    expect(events.map((event) => event.orderId)).toEqual([orderId]);

    const assigned = byTitle("Driver task assigned");
    expect(assigned).toHaveLength(expectedDelivered ? 1 : 0);
    expect(byTitle("Driver statement generated")).toHaveLength(0);
    for (const item of assigned) {
      expect(item.message).toContain(task.taskId);
      expect(item.message).toContain(driverId);
      expect(item.message).toContain(mobility.getOrder(orderId).orderNo);
    }

    vi.setSystemTime(new Date("2026-10-01T12:00:00.000Z"));
    const generate = () =>
      billing.generateDriverStatements({ periodMonth: "2026-09", driverId });
    const monthly = await generate();
    expect(monthly.items).toHaveLength(1);
    const statementId = monthly.items[0].statementId;
    const read = billing.getDriverStatement(statementId, driverId);
    expect(read.lines.map((line) => line.orderId)).toEqual([orderId]);
    expect(read).toMatchObject({
      driverId,
      periodMonth: "2026-09",
      grossEarning: { amountMinor: 110000 },
      serviceFee: { amountMinor: 16500 },
      netAmount: { amountMinor: 93500 },
    });

    const billed = byTitle("Driver statement generated");
    expect(billed).toHaveLength(expectedDelivered ? 1 : 0);
    for (const item of billed) {
      expect(item.message).toContain(read.receiptNo);
      expect(item.message).toContain(driverId);
    }

    // Re-running statement generation must reuse the same statement without duplicating notifications.
    const retry = await generate();
    expect(retry.items[0].statementId).toBe(statementId);
    expect(byTitle("Driver statement generated")).toHaveLength(billed.length);
    expect(byTitle("Driver task assigned")).toHaveLength(assigned.length);

    // Synchronous ops_notice remains unaffected by driver opt-out/opt-in.
    const opsNotice = audit.recordNotification({
      tenantId: null,
      channel: "ops_notice",
      title: "Test operations notice",
      message: `Ready for driver ${driverId}.`,
      status: "unread",
    });
    expect(opsNotice.notificationId).toBeTruthy();
    expect(
      recent().filter((item) => item.notificationId === opsNotice.notificationId),
    ).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

describe.skipIf(!hosted)(
  "C060 driver settings, profile readback, and notification delivery (PostgreSQL)",
  () => {
    it(
      "reads authoritative notificationsEnabled and profile name across instances for dispatch and statements",
      async () => {
        const driverId = `drv-c060-pg-${randomUUID()}`;
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (label: string) => {
          const instance = await createInstance(driverId, label);
          instances.push(instance);
          return instance;
        };
        try {
          const primary = await spawn("A");
          await primary.client.createDriverProfile({ name: "QA Initial" });
          await primary.client.updateDriverSettings(driverId, {
            notificationsEnabled: true,
          });

          const warmPeer = await spawn("B");
          expect((await warmPeer.client.getDriverProfile()).name).toBe(
            "QA Initial",
          );
          expect(
            (await warmPeer.client.getDriverSettings(driverId))
              .notificationsEnabled,
          ).toBe(true);

          // Instance A renames and disables driver notifications.
          await primary.client.updateDriverProfile({ name: "QA Updated" });
          await primary.client.updateDriverSettings(driverId, {
            notificationsEnabled: false,
          });

          // Warm Instance B sees new name and suppresses both dispatch & statement driver_task notices.
          const peerProfile = await warmPeer.client.getDriverProfile();
          const peerSettings = await warmPeer.client.getDriverSettings(driverId);
          const dbAfterOff = await warmPeer.stored();
          expect(peerProfile.name).toBe("QA Updated");
          expect(dbAfterOff.p.name).toBe("QA Updated");
          expect(peerSettings.notificationsEnabled).toBe(false);
          expect(dbAfterOff.s.notificationsEnabled).toBe(false);

          await runDispatchAndStatementJourney(warmPeer.audit, driverId, false);

          // Instance C boots while notificationsEnabled is false.
          const optedOutPeer = await spawn("C");
          expect(
            (await optedOutPeer.client.getDriverSettings(driverId))
              .notificationsEnabled,
          ).toBe(false);

          // Instance A re-enables notifications.
          await primary.client.updateDriverSettings(driverId, {
            notificationsEnabled: true,
          });

          // Stale-cache Instance C delivers both notices once re-enabled.
          await runDispatchAndStatementJourney(
            optedOutPeer.audit,
            driverId,
            true,
          );

          // Fresh Instance D reads back the same name and enabled preference.
          const fresh = await spawn("D");
          expect((await fresh.client.getDriverProfile()).name).toBe("QA Updated");
          expect(
            (await fresh.client.getDriverSettings(driverId))
              .notificationsEnabled,
          ).toBe(true);
        } finally {
          if (instances[0]) {
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = $1",
              [driverId],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_settings WHERE driver_id = $1",
              [driverId],
            );
          }
          for (const instance of instances) {
            await instance.close();
          }
        }
      },
      60_000,
    );

    it(
      "merges only patched fields across stale screens and multiple instances without reverting newer saves",
      async () => {
        const driverId = `drv-c060-pg-${randomUUID()}`;
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (label: string) => {
          const instance = await createInstance(driverId, label);
          instances.push(instance);
          return instance;
        };
        try {
          const primary = await spawn("A");
          await primary.client.createDriverProfile({ name: "QA Start" });
          await primary.client.updateDriverSettings(driverId, {
            notificationsEnabled: true,
          });

          // Instance B opens an old form screen; Instance D boots with stale cache.
          const oldScreenPeer = await spawn("B");
          const staleDirectPeer = await spawn("D");
          const beforeSettings = settingsValuesFromRecord(
            (await oldScreenPeer.client.getDriverSettings(
              driverId,
            )) as DriverSettings,
          );
          const beforeProfile = profileValuesFromRecord(
            await oldScreenPeer.client.getDriverProfile(),
          );
          expect((await staleDirectPeer.client.getDriverProfile()).name).toBe(
            "QA Start",
          );

          // Instance A updates name and disables notifications.
          await primary.client.updateDriverProfile({ name: "QA Renamed" });
          await primary.client.updateDriverSettings(driverId, {
            notificationsEnabled: false,
          });

          // Direct partial PATCHes on stale Instance D preserve unrelated newer fields.
          const radiusAck = await staleDirectPeer.client.updateDriverSettings(
            driverId,
            { maxAcceptRadius: 17 },
          );
          expect(radiusAck.maxAcceptRadius).toBe(17);
          expect(radiusAck.notificationsEnabled).toBe(false);

          const surnameAck = await staleDirectPeer.client.updateDriverProfile({
            driverSurname: "Direct",
          });
          expect(surnameAck.driverSurname).toBe("Direct");
          expect(surnameAck.name).toBe("QA Renamed");

          // Old screen on Instance B changes only radius to 18.
          const radiusEdit = { ...beforeSettings, maxAcceptRadius: "18" };
          expect(validateSettingsValues(radiusEdit)).toEqual({});
          const radiusCmd = buildSettingsCommand(radiusEdit, beforeSettings);
          expect(radiusCmd).toEqual({ maxAcceptRadius: 18 });
          const formRadiusAck = await oldScreenPeer.client.updateDriverSettings(
            driverId,
            radiusCmd,
          );
          expect(formRadiusAck.maxAcceptRadius).toBe(18);
          expect(formRadiusAck.notificationsEnabled).toBe(false);
          expect((await oldScreenPeer.stored()).s.notificationsEnabled).toBe(
            false,
          );

          // Old screen on Instance B changes only surname to "FormQA".
          const surnameEdit = { ...beforeProfile, profileSurname: "FormQA" };
          expect(validateProfileValues(surnameEdit, beforeProfile)).toEqual({});
          const surnameCmd = buildProfileCommand(surnameEdit, beforeProfile);
          expect(surnameCmd).toEqual({ driverSurname: "FormQA" });
          const formSurnameAck = await oldScreenPeer.client.updateDriverProfile(
            surnameCmd,
          );
          expect(formSurnameAck.driverSurname).toBe("FormQA");
          expect(formSurnameAck.name).toBe("QA Renamed");
          expect((await oldScreenPeer.stored()).p.name).toBe("QA Renamed");

          // Instance A updates surname again; old screen edits only email.
          await primary.client.updateDriverProfile({
            driverSurname: "Current",
          });
          const unchangedSurname = {
            ...beforeProfile,
            profileSurname: "FormQA",
            profileName: "QA Renamed",
          };
          const emailCmd = buildProfileCommand(
            { ...unchangedSurname, profileEmail: "demo@example.invalid" },
            unchangedSurname,
          );
          expect(emailCmd).toEqual({ email: "demo@example.invalid" });
          const emailAck =
            await oldScreenPeer.client.updateDriverProfile(emailCmd);
          expect(emailAck).toMatchObject({
            name: "QA Renamed",
            driverSurname: "Current",
            email: "demo@example.invalid",
          });

          const fresh = await spawn("C");
          const reloaded = await fresh.client.getDriverProfile();
          const sqlAfterEmail = await fresh.stored();
          expect(reloaded).toMatchObject({
            name: "QA Renamed",
            driverSurname: "Current",
            email: "demo@example.invalid",
          });
          expect(sqlAfterEmail.p).toMatchObject({
            name: "QA Renamed",
            driverSurname: "Current",
            email: "demo@example.invalid",
          });

          // Explicit clear sends null and removes email without reverting name or surname.
          const clearedBaseline = profileValuesFromRecord(reloaded);
          const clearCmd = buildProfileCommand(
            { ...clearedBaseline, profileEmail: "" },
            clearedBaseline,
          );
          expect(clearCmd).toEqual({ email: null });
          const clearedAck =
            await fresh.client.updateDriverProfile(clearCmd);
          expect(clearedAck).toMatchObject({
            name: "QA Renamed",
            driverSurname: "Current",
            email: null,
          });
          expect((await fresh.stored()).p).toMatchObject({
            name: "QA Renamed",
            driverSurname: "Current",
            email: null,
          });
        } finally {
          if (instances[0]) {
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = $1",
              [driverId],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_settings WHERE driver_id = $1",
              [driverId],
            );
          }
          for (const instance of instances) {
            await instance.close();
          }
        }
      },
      60_000,
    );
  },
);
