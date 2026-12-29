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
import { JwtAuthService } from "../../../../apps/api/src/common/auth/jwt-auth.service";
import { DriverDeviceSessionRepository } from "../../../../apps/api/src/modules/auth/driver-device-session.repository";
import { DriverDeviceSessionService } from "../../../../apps/api/src/modules/auth/driver-device-session.service";
import { BillingSettlementRepository } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.repository";
import { BillingSettlementService } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { DriverProfileController } from "../../../../apps/api/src/modules/driver-profile/driver-profile.controller";
import { DriverProfileRepository } from "../../../../apps/api/src/modules/driver-profile/driver-profile.repository";
import { DriverProfileService } from "../../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { DriverSettingsController } from "../../../../apps/api/src/modules/driver-settings/driver-settings.controller";
import { DriverSettingsRepository } from "../../../../apps/api/src/modules/driver-settings/driver-settings.repository";
import { DriverSettingsService } from "../../../../apps/api/src/modules/driver-settings/driver-settings.service";
import { IdentityRepository } from "../../../../apps/api/src/modules/identity/identity.repository";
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

function expectDriverSettings(value: unknown): DriverSettings {
  expect(value).toBeTypeOf("object");
  expect(value).not.toBeNull();
  const record = value as Partial<DriverSettings>;
  expect(typeof record.driverId).toBe("string");
  expect(typeof record.notificationsEnabled).toBe("boolean");
  expect(
    record.maxAcceptRadius === null ||
      typeof record.maxAcceptRadius === "number",
  ).toBe(true);
  return record as DriverSettings;
}

async function createInstance(
  driverId: string,
  label: string,
  options: { maxPoolSize?: number; connectionTimeoutMillis?: number } = {},
) {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    statement_timeout: 10_000,
    max: options.maxPoolSize ?? 1,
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
    profileService,
    settingsService,
    profileController,
    settingsController,
    person,
    client,
    stored,
    close: async () => {
      await database.onModuleDestroy();
    },
  };
}

async function runDispatchAndStatementJourney(
  database: DatabaseService,
  audit: AuditNotificationService,
  driverId: string,
  expectedDelivered: boolean,
  periodMonth: "2026-09" | "2026-10" = "2026-09",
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

  const dayIso = periodMonth;
  vi.stubGlobal("fetch", async () => {
    throw new Error("Offline fixture cannot make external requests");
  });
  vi.useFakeTimers({
    toFake: ["Date"],
    now: new Date(`${dayIso}-15T01:00:00.000Z`),
  });

  try {
    const bus = new EventEmitter2();
    const events: Array<{ orderId: string }> = [];
    const billing = new BillingSettlementService(
      audit,
      new BillingSettlementRepository(database),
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
      version: `qa-15-${periodMonth}`,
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
        reservationWindowStart: `${dayIso}-15T03:00:00.000Z`,
        reservationWindowEnd: `${dayIso}-15T04:00:00.000Z`,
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
      acceptedAt: `${dayIso}-15T01:05:00.000Z`,
    });
    await mobility.departDriverTask(taskId, {
      departedAt: `${dayIso}-15T01:10:00.000Z`,
    });
    await mobility.arrivedPickup(taskId, {
      arrivedAt: `${dayIso}-15T01:20:00.000Z`,
    });
    await mobility.startDriverTask(taskId, {
      startedAt: `${dayIso}-15T01:25:00.000Z`,
    });
    await mobility.completeDriverTask(
      taskId,
      {
        completedAt: `${dayIso}-15T01:45:00.000Z`,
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

    vi.setSystemTime(
      new Date(
        periodMonth === "2026-09"
          ? "2026-10-01T12:00:00.000Z"
          : "2026-11-01T12:00:00.000Z",
      ),
    );
    const generate = () =>
      billing.generateDriverStatements({ periodMonth, driverId });
    const monthly = await generate();
    expect(monthly.items).toHaveLength(1);
    const firstStatement = monthly.items[0];
    expect(firstStatement).toBeDefined();
    if (!firstStatement) {
      throw new Error("Expected generated driver statement");
    }
    const statementId = firstStatement.statementId;
    const read = billing.getDriverStatement(statementId, driverId);
    expect(read.lines.map((line) => line.orderId)).toEqual([orderId]);
    expect(read).toMatchObject({
      driverId,
      periodMonth,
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
    const retryStatement = retry.items[0];
    expect(retryStatement).toBeDefined();
    if (!retryStatement) {
      throw new Error("Expected replayed driver statement");
    }
    expect(retryStatement.statementId).toBe(statementId);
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
            expectDriverSettings(await warmPeer.client.getDriverSettings(driverId))
              .notificationsEnabled,
          ).toBe(true);

          // Instance A renames and disables driver notifications.
          await primary.client.updateDriverProfile({ name: "QA Updated" });
          await primary.client.updateDriverSettings(driverId, {
            notificationsEnabled: false,
          });

          // Warm Instance B sees new name and suppresses both dispatch & statement driver_task notices.
          const peerProfile = await warmPeer.client.getDriverProfile();
          const peerSettings = expectDriverSettings(
            await warmPeer.client.getDriverSettings(driverId),
          );
          const dbAfterOff = await warmPeer.stored();
          expect(peerProfile.name).toBe("QA Updated");
          expect(dbAfterOff.p.name).toBe("QA Updated");
          expect(peerSettings.notificationsEnabled).toBe(false);
          expect(dbAfterOff.s.notificationsEnabled).toBe(false);

          await runDispatchAndStatementJourney(
            warmPeer.database,
            warmPeer.audit,
            driverId,
            false,
            "2026-09",
          );

          // Instance C boots while notificationsEnabled is false.
          const optedOutPeer = await spawn("C");
          expect(
            expectDriverSettings(
              await optedOutPeer.client.getDriverSettings(driverId),
            ).notificationsEnabled,
          ).toBe(false);

          // Instance A re-enables notifications.
          await primary.client.updateDriverSettings(driverId, {
            notificationsEnabled: true,
          });

          // Stale-cache Instance C delivers both notices once re-enabled.
          await runDispatchAndStatementJourney(
            optedOutPeer.database,
            optedOutPeer.audit,
            driverId,
            true,
            "2026-10",
          );

          // Fresh Instance D reads back the same name and enabled preference.
          const fresh = await spawn("D");
          expect((await fresh.client.getDriverProfile()).name).toBe("QA Updated");
          expect(
            expectDriverSettings(await fresh.client.getDriverSettings(driverId))
              .notificationsEnabled,
          ).toBe(true);
        } finally {
          if (instances[0]) {
            await instances[0].database.query(
              "DELETE FROM billing.phase1_driver_statements WHERE driver_id = $1",
              [driverId],
            );
            await instances[0].database.query(
              "DELETE FROM billing.phase1_reimbursement_batches WHERE driver_id = $1",
              [driverId],
            );
            await instances[0].database.query(
              "DELETE FROM billing.phase1_driver_fee_plans WHERE version LIKE 'qa-15%'",
            );
            await instances[0].database.query(
              `DELETE FROM ops.idempotency_records
               WHERE scope = 'billing:driver-statement:success-fanout'
                 AND idempotency_key IN (
                   SELECT idempotency_key FROM ops.idempotency_records
                   WHERE scope = 'billing:driver-statement:target-proposal'
                     AND response_body->'statement'->>'driverId' = $1
                 )`,
              [driverId],
            );
            await instances[0].database.query(
              `DELETE FROM ops.idempotency_records
               WHERE scope = 'billing:driver-statement:target-proposal'
                 AND response_body->'statement'->>'driverId' = $1`,
              [driverId],
            );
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
            expectDriverSettings(
              await oldScreenPeer.client.getDriverSettings(driverId),
            ),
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
          const radiusAck = expectDriverSettings(
            await staleDirectPeer.client.updateDriverSettings(driverId, {
              maxAcceptRadius: 17,
            }),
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
          const formRadiusAck = expectDriverSettings(
            await oldScreenPeer.client.updateDriverSettings(
              driverId,
              radiusCmd,
            ),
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

    it(
      "releases statement advisory lock before reading driver notification preferences under max=1 and concurrent max=6 pools",
      async () => {
        const feeVersion = `c060-f1-${randomUUID().slice(0, 8)}`;
        const poolOne = new Pool({
          connectionString: process.env.DATABASE_URL,
          connectionTimeoutMillis: 2_000,
          statement_timeout: 10_000,
          max: 1,
        });
        const poolSix = new Pool({
          connectionString: process.env.DATABASE_URL,
          connectionTimeoutMillis: 2_000,
          statement_timeout: 10_000,
          max: 6,
        });
        const dbOne = new DatabaseService(poolOne);
        const dbSix = new DatabaseService(poolSix);
        const concurrentDriverIds = Array.from(
          { length: 6 },
          (_, index) => `drv-c060-f1-${index}-${randomUUID().slice(0, 8)}`,
        );
        const touchedDrivers = ["drv-demo-001", ...concurrentDriverIds];

        try {
          // Part A: max=1 pool must not deadlock/time out and must deliver 1/1 for opt-in driver.
          const auditOne = new AuditNotificationService();
          const settingsOne = new DriverSettingsService(
            auditOne,
            new DriverSettingsRepository(dbOne),
          );
          await settingsOne.onModuleInit();
          await settingsOne.updateSettings("drv-demo-001", {
            notificationsEnabled: true,
          });
          const billingOne = new BillingSettlementService(
            auditOne,
            new BillingSettlementRepository(dbOne),
            undefined,
            undefined,
            new InMemoryDocumentArtifactStore(),
          );
          await billingOne.publishDriverFeePlan({
            planName: "C060 Finding 1 Fixture",
            version: feeVersion,
            serviceFeeBps: 1500,
            reimbursementMode: "platform_funded",
          });

          const firstRun = await billingOne.generateDriverStatements({
            periodMonth: "2026-03",
            driverId: "drv-demo-001",
          });
          expect(firstRun.items).toHaveLength(1);
          expect(
            auditOne
              .listNotifications()
              .filter(
                (item) =>
                  item.channel === "driver_task" &&
                  item.title === "Driver statement generated" &&
                  item.message.includes("drv-demo-001"),
              ),
          ).toHaveLength(1);

          const retryRun = await billingOne.generateDriverStatements({
            periodMonth: "2026-03",
            driverId: "drv-demo-001",
          });
          expect(retryRun.items).toHaveLength(1);
          expect(
            auditOne
              .listNotifications()
              .filter(
                (item) =>
                  item.channel === "driver_task" &&
                  item.title === "Driver statement generated" &&
                  item.message.includes("drv-demo-001"),
              ),
          ).toHaveLength(1);

          // Part B: max=6 pool settling 6 synthetic opt-in drivers concurrently must deliver 6/6 and retry 6/6.
          const auditSix = new AuditNotificationService();
          const settingsSix = new DriverSettingsService(
            auditSix,
            new DriverSettingsRepository(dbSix),
          );
          await settingsSix.onModuleInit();
          for (const driverId of concurrentDriverIds) {
            await settingsSix.updateSettings(driverId, {
              notificationsEnabled: true,
            });
          }
          const billingSix = new BillingSettlementService(
            auditSix,
            new BillingSettlementRepository(dbSix),
            undefined,
            undefined,
            new InMemoryDocumentArtifactStore(),
          );
          for (const driverId of concurrentDriverIds) {
            await billingSix.handleOwnedMobilityTripCompleted({
              orderId: `ord-${driverId}`,
              tenantId: TENANT,
              driverId,
              completedAt: "2026-09-15T01:45:00.000Z",
              grossEarning: { currency: "TWD", amountMinor: 50000 },
              subsidy: { currency: "TWD", amountMinor: 0 },
              platformFundedDiscount: { currency: "TWD", amountMinor: 0 },
              pricingVersionSnapshot: "qa-v1",
              orderSource: "portal",
              eligibleForTenantInvoice: true,
              eligibleForDriverStatement: true,
              serviceBucket: "business_dispatch",
              businessDispatchSubtype: "enterprise_dispatch",
              costCenterCode: null,
              riderId: null,
              partnerId: null,
              partnerProgramId: null,
              partnerEntrySlug: null,
              eligibilityVerificationId: null,
              issuerAuthorizationRef: null,
              benefitReference: null,
              serviceProduct: "enterprise_dispatch",
              tenantServiceProgramId: null,
              sourcePlatform: "portal",
            } as never);
          }

          const settled = await Promise.all(
            concurrentDriverIds.map((driverId) =>
              billingSix.generateDriverStatements({
                periodMonth: "2026-09",
                driverId,
              }),
            ),
          );
          expect(settled.every((res) => res.items.length === 1)).toBe(true);
          const countSixNotices = () =>
            auditSix
              .listNotifications()
              .filter(
                (item) =>
                  item.channel === "driver_task" &&
                  item.title === "Driver statement generated" &&
                  concurrentDriverIds.some((id) => item.message.includes(id)),
              );
          expect(countSixNotices()).toHaveLength(6);

          const retried = await Promise.all(
            concurrentDriverIds.map((driverId) =>
              billingSix.generateDriverStatements({
                periodMonth: "2026-09",
                driverId,
              }),
            ),
          );
          expect(retried.every((res) => res.items.length === 1)).toBe(true);
          expect(countSixNotices()).toHaveLength(6);
        } finally {
          await dbOne.query(
            "DELETE FROM billing.phase1_driver_statements WHERE driver_id = ANY($1::text[]) AND (period_month = '2026-03' OR period_month = '2026-09')",
            [touchedDrivers],
          );
          await dbOne.query(
            "DELETE FROM billing.phase1_reimbursement_batches WHERE driver_id = ANY($1::text[]) AND (period_month = '2026-03' OR period_month = '2026-09')",
            [touchedDrivers],
          );
          await dbOne.query(
            "DELETE FROM billing.phase1_driver_fee_plans WHERE version = $1",
            [feeVersion],
          );
          await dbOne.query(
            `DELETE FROM ops.idempotency_records
             WHERE scope = 'billing:driver-statement:success-fanout'
               AND idempotency_key IN (
                 SELECT idempotency_key FROM ops.idempotency_records
                 WHERE scope = 'billing:driver-statement:target-proposal'
                   AND response_body->'statement'->>'driverId' = ANY($1::text[])
               )`,
            [touchedDrivers],
          );
          await dbOne.query(
            `DELETE FROM ops.idempotency_records
             WHERE scope = 'billing:driver-statement:target-proposal'
               AND response_body->'statement'->>'driverId' = ANY($1::text[])`,
            [touchedDrivers],
          );
          await dbOne.query(
            "DELETE FROM ops.phase1_driver_settings WHERE driver_id = ANY($1::text[])",
            [touchedDrivers],
          );
          await dbSix.onModuleDestroy();
          await dbOne.onModuleDestroy();
        }
      },
      60_000,
    );

    it(
      "preserves concurrently confirmed profile name and phone during driver device re-login/rebinding",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const driverId = `drv-c060-f2-${randomUUID().slice(0, 8)}`;
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (label: string, maxPoolSize = 2) => {
          const instance = await createInstance(driverId, label, {
            maxPoolSize,
          });
          instances.push(instance);
          return instance;
        };
        const makeSessionService = (
          instance: Awaited<ReturnType<typeof createInstance>>,
        ) => {
          const jwt = new JwtAuthService(
            new IdentityRepository(instance.database),
          );
          return new DriverDeviceSessionService(
            jwt,
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
          );
        };
        try {
          const instanceA = await spawn("A", 2);
          await instanceA.client.createDriverProfile({
            name: "QA Before",
            phone: "test-01",
          });
          const sessionA = makeSessionService(instanceA);
          await sessionA.onModuleInit();
          const inviteA = await sessionA.issueRegistrationInvitation({
            driverId,
          });
          const registeredA = await sessionA.register({
            activationToken: inviteA.activationToken,
            deviceId: `dev-a-${driverId}`,
            deviceLabel: "Device A",
          });
          await instanceA.profileService.prepareProfileAuthority(driverId);

          // Instance B prepares to rebind the same driver on a second device.
          const instanceB = await spawn("B", 2);
          const sessionB = makeSessionService(instanceB);
          await sessionB.onModuleInit();
          const inviteB = await sessionB.issueRegistrationInvitation({
            driverId,
          });

          // Right after B reads profile authority (before revoking A), A confirms a real PATCH + GET.
          const originalPrepare =
            instanceB.profileService.prepareProfileAuthority.bind(
              instanceB.profileService,
            );
          let interleaved = false;
          instanceB.profileService.prepareProfileAuthority = async (
            targetDriverId: string,
          ) => {
            await originalPrepare(targetDriverId);
            if (!interleaved && targetDriverId === driverId) {
              interleaved = true;
              const patched = await instanceA.client.updateDriverProfile({
                name: "QA Confirmed",
                phone: "test-02",
              });
              expect(patched.name).toBe("QA Confirmed");
              expect(patched.phone).toBe("test-02");
              const readback = await instanceA.client.getDriverProfile();
              expect(readback.name).toBe("QA Confirmed");
              expect(readback.phone).toBe("test-02");
            }
          };

          const registeredB = await sessionB.register({
            activationToken: inviteB.activationToken,
            deviceId: `dev-b-${driverId}`,
            deviceLabel: "Device B",
          });
          expect(interleaved).toBe(true);
          // Flush B's queued asynchronous binding writes before readback.
          await originalPrepare(driverId);

          const instanceC = await spawn("C", 1);
          const reloaded = await instanceC.client.getDriverProfile();
          expect(reloaded.name).toBe("QA Confirmed");
          expect(reloaded.phone).toBe("test-02");
          const statusByBinding = new Map(
            reloaded.deviceBindings.map((b) => [b.bindingId, b.status]),
          );
          expect(statusByBinding.get(registeredB.bindingId)).toBe("active");
          expect(statusByBinding.get(registeredA.bindingId)).toBe("revoked");
        } finally {
          if (instances[0]) {
            await instances[0].database.query(
              "DELETE FROM iam.driver_refresh_families WHERE driver_id = $1",
              [driverId],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_invitations WHERE driver_id = $1",
              [driverId],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_bindings WHERE driver_id = $1",
              [driverId],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = $1",
              [driverId],
            );
          }
          for (const instance of instances) {
            await instance.close();
          }
          if (previousJwtSecret === undefined) {
            delete process.env.JWT_SECRET;
          } else {
            process.env.JWT_SECRET = previousJwtSecret;
          }
        }
      },
      60_000,
    );

    it(
      "merges emergencyContact subfields independently without reverting concurrent phone edits or resurrecting cleared contacts",
      async () => {
        const driverId = `drv-c060-f3-${randomUUID().slice(0, 8)}`;
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (label: string) => {
          const instance = await createInstance(driverId, label);
          instances.push(instance);
          return instance;
        };
        try {
          const instanceA = await spawn("A");
          await instanceA.client.createDriverProfile({
            name: "QA Start",
            emergencyContact: {
              name: "QA Contact",
              phone: "contact-1",
              relationship: "friend",
            },
          });

          const instanceB = await spawn("B");
          const beforeProfile = profileValuesFromRecord(
            await instanceB.client.getDriverProfile(),
          );
          expect(beforeProfile).toMatchObject({
            emergencyName: "QA Contact",
            emergencyPhone: "contact-1",
            emergencyRelationship: "friend",
          });

          // Instance A updates emergency phone to contact-2 and confirms via GET.
          const phoneAck = await instanceA.client.updateDriverProfile({
            emergencyContact: {
              name: "QA Contact",
              phone: "contact-2",
              relationship: "friend",
            },
          });
          expect(phoneAck.emergencyContact?.phone).toBe("contact-2");
          expect(
            (await instanceA.client.getDriverProfile()).emergencyContact?.phone,
          ).toBe("contact-2");

          // Stale form B edits only relationship to sibling.
          const relEdit = { ...beforeProfile, emergencyRelationship: "sibling" };
          expect(validateProfileValues(relEdit, beforeProfile)).toEqual({});
          const relCmd = buildProfileCommand(relEdit, beforeProfile);
          expect(relCmd).toEqual({
            emergencyContact: { relationship: "sibling" },
          });
          const relAck = await instanceB.client.updateDriverProfile(relCmd);
          expect(relAck.emergencyContact).toEqual({
            name: "QA Contact",
            phone: "contact-2",
            relationship: "sibling",
          });

          const instanceC = await spawn("C");
          expect(
            (await instanceC.client.getDriverProfile()).emergencyContact,
          ).toEqual({
            name: "QA Contact",
            phone: "contact-2",
            relationship: "sibling",
          });

          // Instance A clears emergencyContact; stale partial update must conflict instead of writing an incomplete contact.
          const clearedAck = await instanceA.client.updateDriverProfile({
            emergencyContact: null,
          });
          expect(clearedAck.emergencyContact).toBeNull();
          await expect(
            instanceB.profileController.updateProfile(
              instanceB.person,
              {
                emergencyContact: {
                  relationship: "cousin",
                } as never,
              },
              "c060-f3-conflict",
            ),
          ).rejects.toMatchObject({
            code: "DRIVER_PROFILE_EMERGENCY_CONTACT_CONFLICT",
          });
          expect(
            (await instanceC.client.getDriverProfile()).emergencyContact,
          ).toBeNull();

          // Explicit full clear via form helper still emits null cleanly.
          const recreated = await instanceA.client.updateDriverProfile({
            emergencyContact: {
              name: "QA Contact",
              phone: "contact-3",
              relationship: "friend",
            },
          });
          const recreatedValues = profileValuesFromRecord(recreated);
          const clearCmd = buildProfileCommand(
            {
              ...recreatedValues,
              emergencyName: "",
              emergencyPhone: "",
              emergencyRelationship: "",
            },
            recreatedValues,
          );
          expect(clearCmd).toEqual({ emergencyContact: null });
          const finalAck = await instanceA.client.updateDriverProfile(clearCmd);
          expect(finalAck.emergencyContact).toBeNull();
          expect(
            (await instanceC.client.getDriverProfile()).emergencyContact,
          ).toBeNull();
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
