import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { ApiClient } from "@drts/api-client";
import type {
  DriverProfileRecord,
  DriverSettings,
  IdentityContext,
  SupplyDocumentRecord,
} from "@drts/contracts";

import { ApiRequestError } from "../../../../apps/api/src/common/api-envelope";
import { DatabaseService } from "../../../../apps/api/src/common/db/database.service";
import { InMemoryDocumentArtifactStore } from "../../../../apps/api/src/common/document-artifacts";
import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditLogRepository } from "../../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { AuditController } from "../../../../apps/api/src/modules/audit-notification/audit.controller";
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
import { SupplyReviewService } from "../../../../apps/api/src/modules/fleet-partner/supply-review.service";
import { SupplySubmissionRepository } from "../../../../apps/api/src/modules/fleet-partner/supply-submission.repository";
import { SupplySubmissionService } from "../../../../apps/api/src/modules/fleet-partner/supply-submission.service";
import { OWNED_MOBILITY_TRIP_COMPLETED_EVENT } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-events";
import { OwnedMobilityTaskEventsService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { RegulatoryRegistryController } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.controller";
import { RegulatoryRegistryRepository } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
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
// verification explicitly opts in with C060_ALLOW_LOCAL_PG=true or
// C060_TEST_DATABASE_URL. Never write test data to the control database.
const baseDatabaseUrl =
  process.env.C060_TEST_DATABASE_URL ??
  ((process.env.GITHUB_ACTIONS === "true" ||
    process.env.C060_ALLOW_LOCAL_PG === "true") &&
  process.env.DATABASE_URL
    ? process.env.DATABASE_URL
    : undefined);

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

async function readPersistedAuditLog(client: ApiClient, auditId: string) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const items = await client.listAuditLogs({ auditId });
    if (items.length > 0) {
      expect(items).toHaveLength(1);
      const item = items[0];
      if (!item) {
        throw new Error(`Expected audit log ${auditId}`);
      }
      return item;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Timed out waiting for persisted audit log ${auditId}`);
}

async function createInstance(
  connectionString: string,
  driverId: string,
  label: string,
  options: {
    maxPoolSize?: number;
    connectionTimeoutMillis?: number;
    persistAudit?: boolean;
    enableRegistry?: boolean;
  } = {},
) {
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    statement_timeout: 10_000,
    max: options.maxPoolSize ?? 1,
  });
  const database = new DatabaseService(pool);
  const audit = options.persistAudit
    ? new AuditNotificationService(new AuditLogRepository(database))
    : new AuditNotificationService();
  if (options.persistAudit) {
    await audit.onModuleInit();
  }
  const auditController = options.persistAudit
    ? new AuditController(audit)
    : undefined;
  const platformAuditor: IdentityContext = {
    authMode: "bootstrap_headers",
    realm: "platform",
    actorType: "platform_admin",
    actorId: `platform-auditor-${label}`,
    tenantId: null,
    roleFamilies: ["platform"],
    roles: ["platform_admin"],
    scopes: ["audit:read"],
    supportedExecutionModes: [],
  };
  const profileRepository = new DriverProfileRepository(database);
  const profileService = new DriverProfileService(audit, profileRepository);
  const settingsService = new DriverSettingsService(
    audit,
    new DriverSettingsRepository(database),
  );
  await profileService.onModuleInit();
  await settingsService.onModuleInit();

  const registryRepository = options.enableRegistry
    ? new RegulatoryRegistryRepository(database)
    : undefined;
  const registryService = registryRepository
    ? new RegulatoryRegistryService(
        new OpsDispatchEventsService(new EventEmitter2() as never),
        audit,
        profileService,
        registryRepository,
      )
    : undefined;
  const registryController = registryService
    ? new RegulatoryRegistryController(registryService)
    : undefined;
  if (registryService) {
    await registryService.onModuleInit();
  }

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
      try {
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
          case "GET /api/audit":
            if (!auditController) {
              throw new Error(
                "Audit controller not enabled; pass persistAudit: true",
              );
            }
            output = await auditController.listAuditLogs(
              platformAuditor,
              requestId,
              parsed.searchParams.get("auditId") ?? undefined,
            );
            break;
          case "POST /api/regulatory-registry/drivers":
            if (!registryController) {
              throw new Error(
                "Registry controller not enabled; pass enableRegistry: true",
              );
            }
            output = await registryController.createDriver(body, requestId);
            break;
          case "GET /api/regulatory-registry/drivers":
            if (!registryController) {
              throw new Error(
                "Registry controller not enabled; pass enableRegistry: true",
              );
            }
            output = await registryController.listDrivers(
              requestId,
              parsed.searchParams.get("driverIds") ?? undefined,
            );
            break;
          case "POST /api/regulatory-registry/drivers/<driver>/lifecycle":
            if (!registryController) {
              throw new Error(
                "Registry controller not enabled; pass enableRegistry: true",
              );
            }
            output = await registryController.updateDriverLifecycle(
              driverId,
              body,
              requestId,
            );
            break;
          case "POST /api/regulatory-registry/drivers/<driver>/licenses":
            if (!registryController) {
              throw new Error(
                "Registry controller not enabled; pass enableRegistry: true",
              );
            }
            output = await registryController.updateDriverLicenses(
              driverId,
              body,
              requestId,
            );
            break;
          case "POST /api/regulatory-registry/drivers/<driver>/service-buckets":
            if (!registryController) {
              throw new Error(
                "Registry controller not enabled; pass enableRegistry: true",
              );
            }
            output = await registryController.updateDriverServiceBuckets(
              driverId,
              body,
              requestId,
            );
            break;
          case "POST /api/regulatory-registry/drivers/<driver>/work-state":
            if (!registryController) {
              throw new Error(
                "Registry controller not enabled; pass enableRegistry: true",
              );
            }
            output = await registryController.updateDriverWorkState(
              driverId,
              body,
              requestId,
            );
            break;
          default:
            throw new Error(`Unexpected SDK call: ${action}`);
        }
      } catch (error) {
        if (error instanceof ApiRequestError) {
          return new Response(JSON.stringify(error.getResponse()), {
            status: error.getStatus(),
            headers: { "Content-Type": "application/json" },
          });
        }
        throw error;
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
    profileRepository,
    profileService,
    settingsService,
    profileController,
    settingsController,
    registryRepository,
    registryService,
    registryController,
    person,
    client,
    stored,
    close: async () => {
      if (registryService) {
        await registryService.onModuleDestroy();
      }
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
): Promise<{ feeVersion: string }> {
  const feeVersion = `c060-fee-${periodMonth}-${randomUUID().slice(0, 8)}`;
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
      version: feeVersion,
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
    return { feeVersion };
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

describe.skipIf(!baseDatabaseUrl)(
  "C060 driver settings, profile readback, and notification delivery (PostgreSQL)",
  () => {
    let controlPool: InstanceType<typeof Pool> | undefined;
    let tempDbName: string | undefined;
    let isolatedDatabaseUrl: string | undefined;

    beforeAll(async () => {
      const local = new URL(baseDatabaseUrl!);
      expect(["localhost", "127.0.0.1"]).toContain(local.hostname);
      controlPool = new Pool({
        connectionString: local.href,
        connectionTimeoutMillis: 5_000,
        statement_timeout: 30_000,
        max: 1,
      });
      const name = `c060_${randomUUID().replaceAll("-", "")}`;
      await controlPool.query(`CREATE DATABASE "${name}"`);
      tempDbName = name;
      try {
        local.pathname = `/${name}`;
        isolatedDatabaseUrl = local.href;
        const migratePool = new Pool({
          connectionString: isolatedDatabaseUrl,
          connectionTimeoutMillis: 5_000,
          statement_timeout: 30_000,
          max: 1,
        });
        try {
          const migrations = (await readdir("infra/migrations"))
            .filter((file) => /^V\d+[A-Z]?__.*\.sql$/.test(file))
            .sort();
          for (const file of migrations) {
            await migratePool.query(
              await readFile(`infra/migrations/${file}`, "utf8"),
            );
          }
        } finally {
          await migratePool.end();
        }
      } catch (error) {
        isolatedDatabaseUrl = undefined;
        try {
          await controlPool.query(`DROP DATABASE "${name}"`);
        } finally {
          tempDbName = undefined;
          await controlPool.end();
          controlPool = undefined;
        }
        throw error;
      }
    }, 90_000);

    afterAll(async () => {
      try {
        if (tempDbName && controlPool) {
          await controlPool.query(`DROP DATABASE "${tempDbName}"`);
        }
      } finally {
        tempDbName = undefined;
        isolatedDatabaseUrl = undefined;
        await controlPool?.end();
        controlPool = undefined;
      }
    }, 30_000);

    it(
      "reads authoritative notificationsEnabled and profile name across instances for dispatch and statements",
      async () => {
        const driverId = `drv-c060-pg-${randomUUID()}`;
        const createdFeeVersions: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (label: string) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
          );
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

          const firstJourney = await runDispatchAndStatementJourney(
            warmPeer.database,
            warmPeer.audit,
            driverId,
            false,
            "2026-09",
          );
          createdFeeVersions.push(firstJourney.feeVersion);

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
          const secondJourney = await runDispatchAndStatementJourney(
            optedOutPeer.database,
            optedOutPeer.audit,
            driverId,
            true,
            "2026-10",
          );
          createdFeeVersions.push(secondJourney.feeVersion);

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
            if (createdFeeVersions.length > 0) {
              await instances[0].database.query(
                "DELETE FROM billing.phase1_driver_fee_plans WHERE version = ANY($1::text[])",
                [createdFeeVersions],
              );
            }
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
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
          );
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
          connectionString: isolatedDatabaseUrl!,
          connectionTimeoutMillis: 2_000,
          statement_timeout: 10_000,
          max: 1,
        });
        const poolSix = new Pool({
          connectionString: isolatedDatabaseUrl!,
          connectionTimeoutMillis: 2_000,
          statement_timeout: 10_000,
          max: 6,
        });
        const dbOne = new DatabaseService(poolOne);
        const dbSix = new DatabaseService(poolSix);
        const singleDriverId = `drv-c060-f1-single-${randomUUID().slice(0, 8)}`;
        const concurrentDriverIds = Array.from(
          { length: 6 },
          (_, index) => `drv-c060-f1-${index}-${randomUUID().slice(0, 8)}`,
        );
        const touchedDrivers = [singleDriverId, ...concurrentDriverIds];

        try {
          // Part A: max=1 pool must not deadlock/time out and must deliver 1/1 for opt-in driver.
          const auditOne = new AuditNotificationService();
          const settingsOne = new DriverSettingsService(
            auditOne,
            new DriverSettingsRepository(dbOne),
          );
          await settingsOne.onModuleInit();
          await settingsOne.updateSettings(singleDriverId, {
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
          await billingOne.handleOwnedMobilityTripCompleted({
            orderId: `ord-${singleDriverId}`,
            tenantId: TENANT,
            driverId: singleDriverId,
            completedAt: "2026-03-15T01:45:00.000Z",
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

          const firstRun = await billingOne.generateDriverStatements({
            periodMonth: "2026-03",
            driverId: singleDriverId,
          });
          expect(firstRun.items).toHaveLength(1);
          expect(
            auditOne
              .listNotifications()
              .filter(
                (item) =>
                  item.channel === "driver_task" &&
                  item.title === "Driver statement generated" &&
                  item.message.includes(singleDriverId),
              ),
          ).toHaveLength(1);

          const retryRun = await billingOne.generateDriverStatements({
            periodMonth: "2026-03",
            driverId: singleDriverId,
          });
          expect(retryRun.items).toHaveLength(1);
          expect(
            auditOne
              .listNotifications()
              .filter(
                (item) =>
                  item.channel === "driver_task" &&
                  item.title === "Driver statement generated" &&
                  item.message.includes(singleDriverId),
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
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            {
              maxPoolSize,
            },
          );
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
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
          );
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

    it(
      "does not resurrect deleted emergencyContact.relationship when warm or cold instances submit name and phone only",
      async () => {
        const driverId = `drv-c060-ec-rel-${randomUUID().slice(0, 8)}`;
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (label: string) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            { maxPoolSize: 1 },
          );
          instances.push(instance);
          return instance;
        };
        try {
          const instanceA = await spawn("A");
          await instanceA.client.createDriverProfile({
            name: "QA Driver",
            emergencyContact: {
              name: "QA Before",
              phone: "tel-1",
              relationship: "friend",
            },
          });

          const instanceB = await spawn("B");
          const before = profileValuesFromRecord(
            await instanceB.client.getDriverProfile(),
          );
          expect(before).toMatchObject({
            emergencyName: "QA Before",
            emergencyPhone: "tel-1",
            emergencyRelationship: "friend",
          });

          // A clears emergencyContact and confirms null.
          expect(
            (await instanceA.client.updateDriverProfile({ emergencyContact: null }))
              .emergencyContact,
          ).toBeNull();
          expect(
            (await instanceA.client.getDriverProfile()).emergencyContact,
          ).toBeNull();

          // Warm stale form B edits only name and phone; relationship stays untouched.
          const edited = {
            ...before,
            emergencyName: "QA New",
            emergencyPhone: "tel-2",
          };
          expect(validateProfileValues(edited, before)).toEqual({});
          const cmd = buildProfileCommand(edited, before);
          expect(cmd).toEqual({
            emergencyContact: { name: "QA New", phone: "tel-2" },
          });

          const warmAck = await instanceB.client.updateDriverProfile(cmd);
          expect(warmAck.emergencyContact).toEqual({
            name: "QA New",
            phone: "tel-2",
            relationship: null,
          });
          const instanceC = await spawn("C");
          expect(
            (await instanceC.client.getDriverProfile()).emergencyContact,
          ).toEqual({
            name: "QA New",
            phone: "tel-2",
            relationship: null,
          });

          // Clear again and verify cold instance matches warm instance identically.
          await instanceA.client.updateDriverProfile({ emergencyContact: null });
          const coldD = await spawn("D");
          const coldAck = await coldD.client.updateDriverProfile(cmd);
          expect(coldAck.emergencyContact).toEqual({
            name: "QA New",
            phone: "tel-2",
            relationship: null,
          });
          expect(
            (await instanceC.client.getDriverProfile()).emergencyContact,
          ).toEqual({
            name: "QA New",
            phone: "tel-2",
            relationship: null,
          });

          // Concurrent TOCTOU race: A clears between B's findByDriverId and upsert.
          await instanceA.client.updateDriverProfile({
            emergencyContact: {
              name: "QA Before",
              phone: "tel-1",
              relationship: "friend",
            },
          });
          await instanceB.client.getDriverProfile();
          const bRepo = (
            instanceB.profileService as unknown as {
              repository: DriverProfileRepository;
            }
          ).repository;
          const originalFind = bRepo.findByDriverId.bind(bRepo);
          let clearedDuringRace = false;
          const findSpy = vi
            .spyOn(bRepo, "findByDriverId")
            .mockImplementation(async (targetDriverId: string) => {
              const found = await originalFind(targetDriverId);
              if (!clearedDuringRace && targetDriverId === driverId) {
                clearedDuringRace = true;
                await instanceA.client.updateDriverProfile({
                  emergencyContact: null,
                });
              }
              return found;
            });
          try {
            const raceAck = await instanceB.client.updateDriverProfile({
              emergencyContact: {
                name: "QA Race",
                phone: "tel-race",
              } as never,
            });
            expect(clearedDuringRace).toBe(true);
            expect(raceAck.emergencyContact).toEqual({
              name: "QA Race",
              phone: "tel-race",
              relationship: null,
            });
          } finally {
            findSpy.mockRestore();
          }
          expect(
            (await instanceC.client.getDriverProfile()).emergencyContact,
          ).toEqual({
            name: "QA Race",
            phone: "tel-race",
            relationship: null,
          });

          // Existing relationship is preserved when NOT cleared (warm + cold).
          await instanceA.client.updateDriverProfile({
            emergencyContact: {
              name: "QA Before",
              phone: "tel-1",
              relationship: "friend",
            },
          });
          await instanceB.client.getDriverProfile();
          await instanceA.client.updateDriverProfile({
            emergencyContact: {
              name: "QA Before",
              phone: "tel-1",
              relationship: "sibling",
            },
          });
          const warmPreserved = await instanceB.client.updateDriverProfile({
            emergencyContact: {
              name: "QA Preserved",
              phone: "tel-2",
            } as never,
          });
          expect(warmPreserved.emergencyContact).toEqual({
            name: "QA Preserved",
            phone: "tel-2",
            relationship: "sibling",
          });
          const coldE = await spawn("E");
          const coldPreserved = await coldE.client.updateDriverProfile({
            emergencyContact: {
              name: "QA Preserved Cold",
              phone: "tel-3",
            } as never,
          });
          expect(coldPreserved.emergencyContact).toEqual({
            name: "QA Preserved Cold",
            phone: "tel-3",
            relationship: "sibling",
          });

          // Explicit relationship clear and full contact clear.
          const relCleared = await instanceB.client.updateDriverProfile({
            emergencyContact: { relationship: null } as never,
          });
          expect(relCleared.emergencyContact).toEqual({
            name: "QA Preserved Cold",
            phone: "tel-3",
            relationship: null,
          });
          await instanceA.client.updateDriverProfile({
            emergencyContact: {
              name: "QA Preserved Cold",
              phone: "tel-3",
              relationship: "sibling",
            },
          });
          const explicitNullRel = await instanceB.client.updateDriverProfile({
            emergencyContact: {
              name: "QA Explicit",
              phone: "tel-4",
              relationship: null,
            },
          });
          expect(explicitNullRel.emergencyContact).toEqual({
            name: "QA Explicit",
            phone: "tel-4",
            relationship: null,
          });
          expect(
            (await instanceA.client.updateDriverProfile({ emergencyContact: null }))
              .emergencyContact,
          ).toBeNull();

          // Conflict regression after clear: warm throws 409 conflict, cold throws 400 invalid.
          await expect(
            instanceB.profileController.updateProfile(
              instanceB.person,
              { emergencyContact: { relationship: "cousin" } as never },
              "c060-ec-rel-warm-conflict",
            ),
          ).rejects.toMatchObject({
            code: "DRIVER_PROFILE_EMERGENCY_CONTACT_CONFLICT",
          });
          const coldF = await spawn("F");
          await expect(
            coldF.profileController.updateProfile(
              coldF.person,
              { emergencyContact: { relationship: "cousin" } as never },
              "c060-ec-rel-cold-invalid",
            ),
          ).rejects.toMatchObject({
            code: "INVALID_DRIVER_PROFILE",
          });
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

    it(
      "rejects duplicate POST /api/driver/profile atomically across stale and concurrent instances in PostgreSQL",
      async () => {
        const driverId = `drv-c060-create-${randomUUID().slice(0, 8)}`;
        const raceDriverId = `drv-c060-create-race-${randomUUID().slice(0, 8)}`;
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (targetDriverId: string, label: string) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            targetDriverId,
            label,
            { maxPoolSize: 1 },
          );
          instances.push(instance);
          return instance;
        };
        const countCreateAudits = (
          instance: Awaited<ReturnType<typeof createInstance>>,
        ) =>
          instance.audit
            .listAuditLogs()
            .filter((entry) => entry.actionName === "create_driver_profile")
            .length;
        try {
          // Sequential stale-instance duplicate create repro.
          const instanceA = await spawn(driverId, "create-A");
          const instanceB = await spawn(driverId, "create-B");
          expect((await instanceB.client.getDriverProfile()).name).toBe("");

          await instanceA.client.createDriverProfile({ name: "QA Initial" });
          await instanceA.client.updateDriverProfile({
            name: "QA Confirmed",
            driverSurname: "QA",
            phone: "test-02",
            emergencyContact: {
              name: "QA Contact",
              phone: "tel-2",
              relationship: "friend",
            },
          });
          const expectedProfile = {
            name: "QA Confirmed",
            driverSurname: "QA",
            phone: "test-02",
            emergencyContact: {
              name: "QA Contact",
              phone: "tel-2",
              relationship: "friend",
            },
          };
          expect(await instanceA.client.getDriverProfile()).toMatchObject(
            expectedProfile,
          );

          await expect(
            instanceA.client.createDriverProfile({ name: "QA Initial" }),
          ).rejects.toMatchObject({
            statusCode: 409,
            code: "DRIVER_PROFILE_EXISTS",
          });

          const bCreateAuditsBefore = countCreateAudits(instanceB);
          expect(bCreateAuditsBefore).toBe(0);

          await expect(
            instanceB.client.createDriverProfile({ name: "QA Initial" }),
          ).rejects.toMatchObject({
            statusCode: 409,
            code: "DRIVER_PROFILE_EXISTS",
          });
          expect(countCreateAudits(instanceB)).toBe(0);
          expect(
            instanceB.profileService.findProfileForDriver(driverId),
          ).toBeNull();

          const instanceC = await spawn(driverId, "create-C");
          expect(await instanceC.client.getDriverProfile()).toMatchObject(
            expectedProfile,
          );
          await expect(
            instanceC.client.createDriverProfile({ name: "QA Initial" }),
          ).rejects.toMatchObject({
            statusCode: 409,
            code: "DRIVER_PROFILE_EXISTS",
          });
          expect(await instanceB.client.getDriverProfile()).toMatchObject(
            expectedProfile,
          );

          // Concurrent cross-instance create race: exactly one succeeds, one gets 409.
          const raceA = await spawn(raceDriverId, "race-A");
          const raceB = await spawn(raceDriverId, "race-B");
          const [resA, resB] = await Promise.allSettled([
            raceA.client.createDriverProfile({ name: "QA Race A" }),
            raceB.client.createDriverProfile({ name: "QA Race B" }),
          ]);
          const outcomes = [
            { label: "A", instance: raceA, result: resA, name: "QA Race A" },
            { label: "B", instance: raceB, result: resB, name: "QA Race B" },
          ];
          const winners = outcomes.filter(
            (item) => item.result.status === "fulfilled",
          );
          const losers = outcomes.filter(
            (item) => item.result.status === "rejected",
          );
          expect(winners).toHaveLength(1);
          expect(losers).toHaveLength(1);
          const winner = winners[0];
          const loser = losers[0];
          if (!winner || !loser || loser.result.status !== "rejected") {
            throw new Error("Expected exactly one winner and one 409 loser");
          }
          expect(loser.result.reason).toMatchObject({
            statusCode: 409,
            code: "DRIVER_PROFILE_EXISTS",
          });
          expect(countCreateAudits(winner.instance)).toBe(1);
          expect(countCreateAudits(loser.instance)).toBe(0);

          const raceC = await spawn(raceDriverId, "race-C");
          expect((await raceC.client.getDriverProfile()).name).toBe(
            winner.name,
          );

          // Admin upsert remains allowed on existing rows.
          await raceC.profileService.upsertAdminProfile(raceDriverId, {
            name: "QA Admin Updated",
          });
          expect((await raceC.client.getDriverProfile()).name).toBe(
            "QA Admin Updated",
          );
        } finally {
          if (instances[0]) {
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
              [[driverId, raceDriverId]],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_settings WHERE driver_id = ANY($1::text[])",
              [[driverId, raceDriverId]],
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
      "preserves newly saved emergencyContact.relationship when stale form started empty and leaves relationship blank",
      async () => {
        const driverId = `drv-c060-ec-init-${randomUUID().slice(0, 8)}`;
        const soloDriverId = `drv-c060-ec-solo-${randomUUID().slice(0, 8)}`;
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (targetDriverId: string, label: string) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            targetDriverId,
            label,
            { maxPoolSize: 1 },
          );
          instances.push(instance);
          return instance;
        };
        try {
          const instanceA = await spawn(driverId, "ec-init-A");
          const instanceB = await spawn(driverId, "ec-init-B");
          await instanceA.client.createDriverProfile({ name: "QA Driver" });

          const initialB = profileValuesFromRecord(
            await instanceB.client.getDriverProfile(),
          );
          expect(initialB).toMatchObject({
            emergencyName: "",
            emergencyPhone: "",
            emergencyRelationship: "",
          });
          const initialA = profileValuesFromRecord(
            await instanceA.client.getDriverProfile(),
          );

          // A saves emergency contact with relationship "sibling" first.
          const editA = {
            ...initialA,
            emergencyName: "QA Contact",
            emergencyPhone: "tel-2",
            emergencyRelationship: "sibling",
          };
          expect(validateProfileValues(editA, initialA)).toEqual({});
          const cmdA = buildProfileCommand(editA, initialA);
          expect(cmdA).toEqual({
            emergencyContact: {
              name: "QA Contact",
              phone: "tel-2",
              relationship: "sibling",
            },
          });
          await instanceA.client.updateDriverProfile(cmdA);
          expect(
            (await instanceA.client.getDriverProfile()).emergencyContact,
          ).toEqual({
            name: "QA Contact",
            phone: "tel-2",
            relationship: "sibling",
          });

          // B started with empty contact, fills same name/phone, leaves relationship blank.
          const editB = {
            ...initialB,
            emergencyName: "QA Contact",
            emergencyPhone: "tel-2",
            emergencyRelationship: "",
          };
          expect(validateProfileValues(editB, initialB)).toEqual({});
          const cmdB = buildProfileCommand(editB, initialB);
          expect(cmdB).toEqual({
            emergencyContact: {
              name: "QA Contact",
              phone: "tel-2",
            },
          });
          if (!cmdB.emergencyContact) {
            throw new Error("Expected emergencyContact in cmdB");
          }
          expect(Object.hasOwn(cmdB.emergencyContact, "relationship")).toBe(
            false,
          );

          const patchB = await instanceB.client.updateDriverProfile(cmdB);
          expect(patchB.emergencyContact).toEqual({
            name: "QA Contact",
            phone: "tel-2",
            relationship: "sibling",
          });

          const instanceC = await spawn(driverId, "ec-init-C");
          expect(
            (await instanceC.client.getDriverProfile()).emergencyContact,
          ).toEqual({
            name: "QA Contact",
            phone: "tel-2",
            relationship: "sibling",
          });

          // Explicit clear of relationship from populated baseline writes null.
          const populated = profileValuesFromRecord(
            await instanceC.client.getDriverProfile(),
          );
          const clearRelCmd = buildProfileCommand(
            { ...populated, emergencyRelationship: "" },
            populated,
          );
          expect(clearRelCmd).toEqual({
            emergencyContact: { relationship: null },
          });
          expect(
            (await instanceC.client.updateDriverProfile(clearRelCmd))
              .emergencyContact,
          ).toEqual({
            name: "QA Contact",
            phone: "tel-2",
            relationship: null,
          });
          expect(
            (await instanceA.client.getDriverProfile()).emergencyContact,
          ).toEqual({
            name: "QA Contact",
            phone: "tel-2",
            relationship: null,
          });

          // Explicit full clear writes emergencyContact: null.
          const afterRelClear = profileValuesFromRecord(
            await instanceC.client.getDriverProfile(),
          );
          const clearAllCmd = buildProfileCommand(
            {
              ...afterRelClear,
              emergencyName: "",
              emergencyPhone: "",
              emergencyRelationship: "",
            },
            afterRelClear,
          );
          expect(clearAllCmd).toEqual({ emergencyContact: null });
          expect(
            (await instanceC.client.updateDriverProfile(clearAllCmd))
              .emergencyContact,
          ).toBeNull();
          expect(
            (await instanceA.client.getDriverProfile()).emergencyContact,
          ).toBeNull();

          // First-time contact save without relationship from empty initial stores null.
          const soloA = await spawn(soloDriverId, "ec-solo-A");
          await soloA.client.createDriverProfile({ name: "QA Solo Driver" });
          const soloInitial = profileValuesFromRecord(
            await soloA.client.getDriverProfile(),
          );
          const soloCmd = buildProfileCommand(
            {
              ...soloInitial,
              emergencyName: "QA Solo",
              emergencyPhone: "tel-solo",
              emergencyRelationship: "",
            },
            soloInitial,
          );
          expect(soloCmd).toEqual({
            emergencyContact: { name: "QA Solo", phone: "tel-solo" },
          });
          const soloAck = await soloA.client.updateDriverProfile(soloCmd);
          expect(soloAck.emergencyContact).toEqual({
            name: "QA Solo",
            phone: "tel-solo",
            relationship: null,
          });
          const soloC = await spawn(soloDriverId, "ec-solo-C");
          expect(
            (await soloC.client.getDriverProfile()).emergencyContact,
          ).toEqual({
            name: "QA Solo",
            phone: "tel-solo",
            relationship: null,
          });
        } finally {
          if (instances[0]) {
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
              [[driverId, soloDriverId]],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_settings WHERE driver_id = ANY($1::text[])",
              [[driverId, soloDriverId]],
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
      "preserves persisted driverSurname and deviceBindings across instances during upsertAdminProfile and records accurate admin audit",
      async () => {
        const driverId = `drv-c060-admin-upsert-${randomUUID().slice(0, 8)}`;
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (label: string) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            { maxPoolSize: 1, persistAudit: true },
          );
          instances.push(instance);
          return instance;
        };
        try {
          const instanceA = await spawn("admin-A");
          const instanceB = await spawn("admin-B");

          await instanceA.client.createDriverProfile({
            name: "QA Driver",
            driverSurname: "Old",
          });
          instanceA.profileService.recordDeviceBinding(
            driverId,
            {
              bindingId: "bind-c060-1",
              deviceId: "dev-c060-1",
              deviceLabel: "Synthetic Device",
              status: "active",
              issuedAt: "2026-12-29T00:00:00.000Z",
              refreshedAt: "2026-12-29T00:00:00.000Z",
              revokedAt: null,
            },
            "c060-admin-bind-1",
          );
          await instanceA.profileService.prepareProfileAuthority(driverId);

          // B reads and caches stale surname "Old".
          expect((await instanceB.client.getDriverProfile()).driverSurname).toBe(
            "Old",
          );

          // A confirms surname "Confirmed".
          await instanceA.client.updateDriverProfile({
            driverSurname: "Confirmed",
          });
          expect((await instanceA.client.getDriverProfile()).driverSurname).toBe(
            "Confirmed",
          );

          // B calls admin upsert omitting driverSurname -> must keep "Confirmed" and binding.
          const omittedAck = await instanceB.profileService.upsertAdminProfile(
            driverId,
            { name: "QA Driver Admin" },
            "c060-admin-omit-surname",
          );
          expect(omittedAck.name).toBe("QA Driver Admin");
          expect(omittedAck.driverSurname).toBe("Confirmed");
          expect(omittedAck.deviceBindings.map((b) => b.bindingId)).toEqual([
            "bind-c060-1",
          ]);

          const instanceC = await spawn("admin-C");
          const reloaded = await instanceC.client.getDriverProfile();
          expect(reloaded.name).toBe("QA Driver Admin");
          expect(reloaded.driverSurname).toBe("Confirmed");
          expect(reloaded.deviceBindings.map((b) => b.bindingId)).toEqual([
            "bind-c060-1",
          ]);

          const adminAudit = instanceB.audit
            .getAuditLogsSnapshot()
            .find((entry) => entry.requestId === "c060-admin-omit-surname");
          if (!adminAudit) {
            throw new Error("Expected admin upsert audit entry on instance B");
          }
          const persistedAdminAudit = await readPersistedAuditLog(
            instanceC.client,
            adminAudit.auditId,
          );
          expect(persistedAdminAudit.actionName).toBe(
            "update_driver_profile_admin",
          );
          expect(persistedAdminAudit.oldValuesSummary).toMatchObject({
            driverSurnameConfigured: true,
          });
          expect(persistedAdminAudit.newValuesSummary).toMatchObject({
            driverSurnameConfigured: true,
          });
          expect(
            (persistedAdminAudit.oldValuesSummary?.deviceBindings as unknown[])
              ?.length,
          ).toBe(1);

          // Explicit surname update still overwrites and keeps deviceBindings.
          const explicitAck = await instanceB.profileService.upsertAdminProfile(
            driverId,
            {
              name: "QA Driver Explicit",
              driverSurname: "ExplicitAdmin",
            },
            "c060-admin-explicit-surname",
          );
          expect(explicitAck.driverSurname).toBe("ExplicitAdmin");
          const reloadedExplicit = await instanceC.client.getDriverProfile();
          expect(reloadedExplicit.name).toBe("QA Driver Explicit");
          expect(reloadedExplicit.driverSurname).toBe("ExplicitAdmin");
          expect(
            reloadedExplicit.deviceBindings.map((b) => b.bindingId),
          ).toEqual(["bind-c060-1"]);
        } finally {
          try {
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
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
          }
        }
      },
      60_000,
    );

    it(
      "records exact pre-write and post-write masked values in persisted audit logs across interleaved and concurrent PATCHes",
      async () => {
        const driverId = `drv-c060-audit-${randomUUID().slice(0, 8)}`;
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (label: string) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            { maxPoolSize: 1, persistAudit: true },
          );
          instances.push(instance);
          return instance;
        };
        try {
          const instanceA = await spawn("audit-A");
          const instanceB = await spawn("audit-B");

          await instanceA.client.createDriverProfile({
            name: "Alpha",
            phone: "1111111111",
            emergencyContact: {
              name: "Contact One",
              phone: "0911111111",
              relationship: "friend",
            },
          });

          const initialB = profileValuesFromRecord(
            await instanceB.client.getDriverProfile(),
          );

          const patchA = await instanceA.client.updateDriverProfile({
            name: "Bravo",
            phone: "2222222222",
            emergencyContact: {
              name: "Contact Two",
              phone: "0922222222",
              relationship: "sibling",
            },
          });
          const auditIdA = patchA.actionReceipt?.auditId;
          if (!auditIdA) {
            throw new Error("Expected actionReceipt.auditId on patchA");
          }
          await instanceA.client.getDriverProfile();

          const surnameCmd = buildProfileCommand(
            { ...initialB, profileSurname: "QA" },
            initialB,
          );
          expect(surnameCmd).toEqual({ driverSurname: "QA" });
          const patchB = await instanceB.client.updateDriverProfile(surnameCmd);
          const auditIdB = patchB.actionReceipt?.auditId;
          if (!auditIdB) {
            throw new Error("Expected actionReceipt.auditId on patchB");
          }
          expect(patchB).toMatchObject({
            name: "Bravo",
            driverSurname: "QA",
            phone: "2222222222",
            emergencyContact: {
              name: "Contact Two",
              phone: "0922222222",
              relationship: "sibling",
            },
          });

          const instanceC = await spawn("audit-C");
          const logA = await readPersistedAuditLog(instanceC.client, auditIdA);
          const logB = await readPersistedAuditLog(instanceC.client, auditIdB);
          expect(logA.newValuesSummary).toMatchObject({
            name: "B***o",
            phone: "******2222",
            emergencyContact: {
              name: "C*********o",
              phone: "******2222",
              relationship: "sibling",
            },
          });
          expect(
            Object.hasOwn(
              logA.newValuesSummary ?? {},
              "driverSurnameConfigured",
            ),
          ).toBe(false);
          expect(logB.oldValuesSummary).toEqual(logA.newValuesSummary);
          expect(logB.newValuesSummary).toMatchObject({
            name: "B***o",
            phone: "******2222",
            driverSurnameConfigured: true,
            emergencyContact: {
              relationship: "sibling",
            },
          });
          const serializedLogB = JSON.stringify(logB);
          expect(serializedLogB).not.toContain("Bravo");
          expect(serializedLogB).not.toContain("2222222222");
          expect(serializedLogB).not.toContain("QA");

          // Reverse direction: stale A patches only email -> oldValuesSummary must include driverSurnameConfigured: true.
          const patchA2 = await instanceA.client.updateDriverProfile({
            email: "qa.audit@example.invalid",
          });
          const auditIdA2 = patchA2.actionReceipt?.auditId;
          if (!auditIdA2) {
            throw new Error("Expected actionReceipt.auditId on patchA2");
          }
          const logA2 = await readPersistedAuditLog(
            instanceC.client,
            auditIdA2,
          );
          expect(logA2.oldValuesSummary).toEqual(logB.newValuesSummary);
          expect(logA2.oldValuesSummary).toMatchObject({
            driverSurnameConfigured: true,
            email: null,
          });
          expect(logA2.newValuesSummary).toMatchObject({
            driverSurnameConfigured: true,
            email: "q***@example.invalid",
          });
          expect(JSON.stringify(logA2)).not.toContain(
            "qa.audit@example.invalid",
          );

          // Failed PATCH must leave no success audit log.
          const clearPatch = await instanceA.client.updateDriverProfile({
            emergencyContact: null,
          });
          const auditIdClear = clearPatch.actionReceipt?.auditId;
          if (!auditIdClear) {
            throw new Error("Expected actionReceipt.auditId on clearPatch");
          }
          const logClear = await readPersistedAuditLog(
            instanceC.client,
            auditIdClear,
          );
          const bAuditsBeforeFail =
            instanceB.audit.getAuditLogsSnapshot().length;
          await expect(
            instanceB.profileController.updateProfile(
              instanceB.person,
              { emergencyContact: { relationship: "cousin" } as never },
              "c060-audit-fail-req",
            ),
          ).rejects.toMatchObject({
            code: "DRIVER_PROFILE_EMERGENCY_CONTACT_CONFLICT",
          });
          expect(instanceB.audit.getAuditLogsSnapshot().length).toBe(
            bAuditsBeforeFail,
          );
          const { rows: failAuditRows } = await instanceC.database.query(
            "SELECT audit_id FROM admin.audit_logs WHERE request_id = $1",
            ["c060-audit-fail-req"],
          );
          expect(failAuditRows).toHaveLength(0);

          // Concurrent PATCHes across A and B form a strict unbroken audit chain.
          const [concA, concB] = await Promise.all([
            instanceA.client.updateDriverProfile({ phone: "3333333333" }),
            instanceB.client.updateDriverProfile({
              photoUrl: "https://example.invalid/avatar.png",
            }),
          ]);
          const auditIdConcA = concA.actionReceipt?.auditId;
          const auditIdConcB = concB.actionReceipt?.auditId;
          if (!auditIdConcA || !auditIdConcB) {
            throw new Error("Expected actionReceipt.auditId on concurrent PATCHes");
          }
          const [logConcA, logConcB] = await Promise.all([
            readPersistedAuditLog(instanceC.client, auditIdConcA),
            readPersistedAuditLog(instanceC.client, auditIdConcB),
          ]);
          const chainStartsWithA =
            logConcA.oldValuesSummary?.updatedAt ===
            logClear.newValuesSummary?.updatedAt;
          const first = chainStartsWithA ? logConcA : logConcB;
          const second = chainStartsWithA ? logConcB : logConcA;
          expect(first.oldValuesSummary).toEqual(logClear.newValuesSummary);
          expect(second.oldValuesSummary).toEqual(first.newValuesSummary);
          expect(second.newValuesSummary).toMatchObject({
            phone: "******3333",
            photoConfigured: true,
          });
        } finally {
          try {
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
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
          }
        }
      },
      60_000,
    );

    it(
      "keeps exact committed updatedAt in response and continuous persisted audit chain during concurrent same-instance GET and PATCH under max=1 and max=2",
      async () => {
        const suffix = randomUUID().slice(0, 8);
        const scenarios = [
          { driverId: `drv-c060-conc-rw-m1-${suffix}`, maxPoolSize: 1 },
          { driverId: `drv-c060-conc-rw-m2-${suffix}`, maxPoolSize: 2 },
        ];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (
          driverId: string,
          label: string,
          maxPoolSize = 1,
        ) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            { maxPoolSize, persistAudit: true },
          );
          instances.push(instance);
          return instance;
        };
        try {
          for (const { driverId, maxPoolSize } of scenarios) {
            const instanceA = await spawn(
              driverId,
              `conc-rw-m${maxPoolSize}-A`,
              maxPoolSize,
            );
            const instanceB = await spawn(
              driverId,
              `conc-rw-m${maxPoolSize}-B`,
              1,
            );
            const instanceC = await spawn(
              driverId,
              `conc-rw-m${maxPoolSize}-C`,
              1,
            );

            await instanceA.client.createDriverProfile({
              name: "Alpha",
              phone: "1111111111",
            });
            await instanceA.client.getDriverProfile();

            const [getConcurrent, patchBravo] = await Promise.all([
              instanceA.client.getDriverProfile(),
              instanceA.client.updateDriverProfile({ name: "Bravo" }),
            ]);
            expect(["Alpha", "Bravo"]).toContain(getConcurrent.name);
            expect(patchBravo.name).toBe("Bravo");

            const bGet = await instanceB.client.getDriverProfile();
            const patchSurname = await instanceB.client.updateDriverProfile({
              driverSurname: "QA",
            });

            const auditIdBravo = patchBravo.actionReceipt?.auditId;
            const auditIdSurname = patchSurname.actionReceipt?.auditId;
            if (!auditIdBravo || !auditIdSurname) {
              throw new Error(
                `Expected actionReceipt.auditId for max=${maxPoolSize}`,
              );
            }

            const [logBravo, logSurname] = await Promise.all([
              readPersistedAuditLog(instanceC.client, auditIdBravo),
              readPersistedAuditLog(instanceC.client, auditIdSurname),
            ]);

            expect(patchBravo.updatedAt).toBe(bGet.updatedAt);
            expect(logBravo.newValuesSummary?.updatedAt).toBe(
              patchBravo.updatedAt,
            );
            expect(logSurname.oldValuesSummary).toEqual(
              logBravo.newValuesSummary,
            );
            expect(logSurname.newValuesSummary?.updatedAt).toBe(
              patchSurname.updatedAt,
            );

            let prevAuditSummary = logSurname.newValuesSummary;
            for (let round = 1; round <= 5; round += 1) {
              const nextName = `Bravo-${round}`;
              const [, patchRound] = await Promise.all([
                instanceA.client.getDriverProfile(),
                instanceA.client.updateDriverProfile({ name: nextName }),
              ]);
              const persisted = await instanceC.client.getDriverProfile();
              expect(patchRound.name).toBe(nextName);
              expect(patchRound.updatedAt).toBe(persisted.updatedAt);

              const roundAuditId = patchRound.actionReceipt?.auditId;
              if (!roundAuditId) {
                throw new Error(
                  `Expected actionReceipt.auditId for max=${maxPoolSize} round=${round}`,
                );
              }
              const logRound = await readPersistedAuditLog(
                instanceC.client,
                roundAuditId,
              );
              expect(logRound.newValuesSummary?.updatedAt).toBe(
                persisted.updatedAt,
              );
              expect(logRound.oldValuesSummary).toEqual(prevAuditSummary);
              prevAuditSummary = logRound.newValuesSummary;
            }
          }
        } finally {
          try {
            if (instances[0]) {
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
                [scenarios.map((s) => s.driverId)],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_settings WHERE driver_id = ANY($1::text[])",
                [scenarios.map((s) => s.driverId)],
              );
            }
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
          }
        }
      },
      60_000,
    );

    it(
      "enforces persistent duplicate 409, single-winner concurrency, first-time surname/binding preservation, and atomic rollback on POST /api/regulatory-registry/drivers under max=1",
      async () => {
        const suffix = randomUUID().slice(0, 8);
        const retryDriverId = `drv-c060-retry-${suffix}`;
        const firstDriverId = `drv-c060-first-${suffix}`;
        const raceDriverId = `drv-c060-race-master-${suffix}`;
        const failExistingId = `drv-c060-fail-exist-${suffix}`;
        const failNewId = `drv-c060-fail-new-${suffix}`;
        const allDriverIds = [
          retryDriverId,
          firstDriverId,
          raceDriverId,
          failExistingId,
          failNewId,
        ];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (driverId: string, label: string) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            {
              maxPoolSize: 1,
              connectionTimeoutMillis: 3_000,
              persistAudit: true,
              enableRegistry: true,
            },
          );
          instances.push(instance);
          return instance;
        };

        try {
          // 11A: Stale-instance retry -> 409 DRIVER_ALREADY_EXISTS before profile side effects
          const retryA = await spawn(retryDriverId, "retry-A");
          const retryB = await spawn(retryDriverId, "retry-B");

          const createdRetry = await retryA.client.createDriverMaster({
            driverId: retryDriverId,
            name: "QA First",
          });
          expect(createdRetry.driverId).toBe(retryDriverId);
          expect(createdRetry.name).toBe("QA First");

          await retryA.client.updateDriverProfile({
            name: "QA Updated",
            driverSurname: "Updated",
            phone: "QA-02",
            emergencyContact: {
              name: "QA Contact",
              phone: "QA-03",
              relationship: "family",
            },
          });
          expect(await retryA.client.getDriverProfile()).toMatchObject({
            name: "QA Updated",
            driverSurname: "Updated",
            phone: "QA-02",
            emergencyContact: {
              name: "QA Contact",
              phone: "QA-03",
              relationship: "family",
            },
          });

          await expect(
            retryA.client.createDriverMaster({
              driverId: retryDriverId,
              name: "QA First",
            }),
          ).rejects.toMatchObject({
            statusCode: 409,
            code: "DRIVER_ALREADY_EXISTS",
          });

          const retryBAuditsBefore = retryB.audit.getAuditLogsSnapshot().length;
          await expect(
            retryB.client.createDriverMaster({
              driverId: retryDriverId,
              name: "QA First",
            }),
          ).rejects.toMatchObject({
            statusCode: 409,
            code: "DRIVER_ALREADY_EXISTS",
          });
          expect(retryB.audit.getAuditLogsSnapshot().length).toBe(
            retryBAuditsBefore,
          );
          expect(retryB.profileService.findProfileForDriver(retryDriverId)).toBeNull();
          expect(
            retryB.registryService
              ?.listDrivers()
              .some((d) => d.driverId === retryDriverId),
          ).toBe(false);

          const retryC = await spawn(retryDriverId, "retry-C");
          expect(await retryC.client.getDriverProfile()).toMatchObject({
            name: "QA Updated",
            driverSurname: "Updated",
            phone: "QA-02",
            emergencyContact: {
              name: "QA Contact",
              phone: "QA-03",
              relationship: "family",
            },
          });
          await expect(
            retryC.client.createDriverMaster({
              driverId: retryDriverId,
              name: "QA First",
            }),
          ).rejects.toMatchObject({
            statusCode: 409,
            code: "DRIVER_ALREADY_EXISTS",
          });
          const { rows: retryPersistedAudits } = await retryC.database.query(
            `SELECT action_name, request_id
               FROM admin.audit_logs
              WHERE resource_id = $1
                AND action_name IN ('create_driver_profile_admin', 'update_driver_profile_admin', 'create_driver_master')`,
            [retryDriverId],
          );
          expect(
            retryPersistedAudits.filter((row) =>
              String(row.request_id ?? "").startsWith("c060-retry-B-"),
            ),
          ).toHaveLength(0);

          // 11B: First-time createDriverMaster on stale instance preserves persisted surname and deviceBindings
          const firstA = await spawn(firstDriverId, "first-A");
          const firstB = await spawn(firstDriverId, "first-B");

          await firstA.client.createDriverProfile({
            name: "QA Driver",
            driverSurname: "Old",
          });
          firstA.profileService.recordDeviceBinding(
            firstDriverId,
            {
              bindingId: "bind-c060-first",
              deviceId: "dev-c060-first",
              deviceLabel: "Synthetic First Device",
              status: "active",
              issuedAt: "2026-12-29T00:00:00.000Z",
              refreshedAt: "2026-12-29T00:00:00.000Z",
              revokedAt: null,
            },
            "c060-first-bind-1",
          );
          await firstA.profileService.prepareProfileAuthority(firstDriverId);

          expect((await firstB.client.getDriverProfile()).driverSurname).toBe(
            "Old",
          );

          await firstA.client.updateDriverProfile({
            driverSurname: "Confirmed",
          });
          expect((await firstA.client.getDriverProfile()).driverSurname).toBe(
            "Confirmed",
          );

          const firstMaster = await firstB.client.createDriverMaster({
            driverId: firstDriverId,
            name: "QA Driver",
          });
          expect(firstMaster.profileUpdatedAt).toBeTruthy();
          expect(firstMaster.deviceBindings.map((b) => b.bindingId)).toEqual([
            "bind-c060-first",
          ]);

          const firstC = await spawn(firstDriverId, "first-C");
          expect(await firstC.client.getDriverProfile()).toMatchObject({
            name: "QA Driver",
            driverSurname: "Confirmed",
          });
          expect(
            (await firstC.client.getDriverProfile()).deviceBindings.map(
              (b) => b.bindingId,
            ),
          ).toEqual(["bind-c060-first"]);

          // 11C: Concurrent createDriverMaster across two max=1 instances -> exact 1 winner, 1 409, no deadlock
          const raceA = await spawn(raceDriverId, "race-master-A");
          const raceB = await spawn(raceDriverId, "race-master-B");
          const outcomes = await Promise.allSettled([
            raceA.client.createDriverMaster({
              driverId: raceDriverId,
              name: "Race Master A",
            }),
            raceB.client.createDriverMaster({
              driverId: raceDriverId,
              name: "Race Master B",
            }),
          ]);
          const fulfilled = outcomes.filter(
            (item): item is PromiseFulfilledResult<Awaited<ReturnType<typeof raceA.client.createDriverMaster>>> =>
              item.status === "fulfilled",
          );
          const rejected = outcomes.filter(
            (item): item is PromiseRejectedResult => item.status === "rejected",
          );
          expect(fulfilled).toHaveLength(1);
          expect(rejected).toHaveLength(1);
          expect(rejected[0]!.reason).toMatchObject({
            statusCode: 409,
            code: "DRIVER_ALREADY_EXISTS",
          });

          const winner = fulfilled[0]!.value;
          const winnerIsA = winner.name === "Race Master A";
          const winnerInstance = winnerIsA ? raceA : raceB;
          const loserInstance = winnerIsA ? raceB : raceA;

          const raceC = await spawn(raceDriverId, "race-master-C");
          expect((await raceC.client.getDriverProfile()).name).toBe(winner.name);
          const { rows: raceMasterRows } = await raceC.database.query(
            "SELECT full_name FROM reg.phase1_registry_drivers WHERE driver_id = $1",
            [raceDriverId],
          );
          expect(raceMasterRows).toHaveLength(1);
          expect(raceMasterRows[0]?.full_name).toBe(winner.name);

          expect(
            loserInstance.profileService.findProfileForDriver(raceDriverId),
          ).toBeNull();
          expect(
            loserInstance.registryService
              ?.listDrivers()
              .some((d) => d.driverId === raceDriverId),
          ).toBe(false);
          expect(
            loserInstance.audit
              .getAuditLogsSnapshot()
              .filter(
                (entry) =>
                  entry.resourceId === raceDriverId &&
                  (entry.actionName === "create_driver_profile_admin" ||
                    entry.actionName === "update_driver_profile_admin" ||
                    entry.actionName === "create_driver_master"),
              ),
          ).toHaveLength(0);
          expect(
            winnerInstance.audit
              .getAuditLogsSnapshot()
              .filter(
                (entry) =>
                  entry.resourceId === raceDriverId &&
                  entry.actionName === "create_driver_profile_admin",
              ),
          ).toHaveLength(1);
          expect(
            winnerInstance.audit
              .getAuditLogsSnapshot()
              .filter(
                (entry) =>
                  entry.resourceId === raceDriverId &&
                  entry.actionName === "create_driver_master",
              ),
          ).toHaveLength(1);

          // 11D: Injected master insert failure -> full atomic rollback of profile + master, 0 cache/audit leakage, retry succeeds
          const failA = await spawn(failExistingId, "fail-A");
          const failB = await spawn(failExistingId, "fail-B");
          const failNewB = await spawn(failNewId, "fail-new-B");

          await failA.client.createDriverProfile({
            name: "Before Fail",
            driverSurname: "KeepMe",
            phone: "0900111222",
          });

          const spyExist = vi
            .spyOn(failB.registryRepository!, "insertDriverMasterWithExecutor")
            .mockRejectedValueOnce(new Error("Injected master insert failure"));
          const spyNew = vi
            .spyOn(
              failNewB.registryRepository!,
              "insertDriverMasterWithExecutor",
            )
            .mockRejectedValueOnce(new Error("Injected master insert failure"));

          await expect(
            failB.client.createDriverMaster({
              driverId: failExistingId,
              name: "Should Rollback",
              phone: "0999999999",
            }),
          ).rejects.toThrow("Injected master insert failure");
          await expect(
            failNewB.client.createDriverMaster({
              driverId: failNewId,
              name: "Should Not Exist",
            }),
          ).rejects.toThrow("Injected master insert failure");

          spyExist.mockRestore();
          spyNew.mockRestore();

          const failC = await spawn(failExistingId, "fail-C");
          const failNewC = await spawn(failNewId, "fail-new-C");
          expect(await failC.client.getDriverProfile()).toMatchObject({
            name: "Before Fail",
            driverSurname: "KeepMe",
            phone: "0900111222",
          });
          const { rows: failExistMasterRows } = await failC.database.query(
            "SELECT driver_id FROM reg.phase1_registry_drivers WHERE driver_id = $1",
            [failExistingId],
          );
          expect(failExistMasterRows).toHaveLength(0);

          const { rows: failNewProfileRows } = await failNewC.database.query(
            "SELECT driver_id FROM ops.phase1_driver_profiles WHERE driver_id = $1",
            [failNewId],
          );
          expect(failNewProfileRows).toHaveLength(0);
          const { rows: failNewMasterRows } = await failNewC.database.query(
            "SELECT driver_id FROM reg.phase1_registry_drivers WHERE driver_id = $1",
            [failNewId],
          );
          expect(failNewMasterRows).toHaveLength(0);

          expect(
            failB.profileService.findProfileForDriver(failExistingId),
          ).toBeNull();
          expect(
            failNewB.profileService.findProfileForDriver(failNewId),
          ).toBeNull();
          expect(
            failB.registryService
              ?.listDrivers()
              .some((d) => d.driverId === failExistingId),
          ).toBe(false);
          expect(
            failNewB.registryService
              ?.listDrivers()
              .some((d) => d.driverId === failNewId),
          ).toBe(false);

          for (const [inst, id] of [
            [failB, failExistingId],
            [failNewB, failNewId],
          ] as const) {
            expect(
              inst.audit
                .getAuditLogsSnapshot()
                .filter(
                  (entry) =>
                    entry.resourceId === id &&
                    (entry.actionName === "create_driver_profile_admin" ||
                      entry.actionName === "update_driver_profile_admin" ||
                      entry.actionName === "create_driver_master"),
                ),
            ).toHaveLength(0);
          }
          const { rows: failAuditRows } = await failC.database.query(
            `SELECT resource_id, action_name
               FROM admin.audit_logs
              WHERE resource_id = ANY($1::text[])
                AND action_name IN ('create_driver_profile_admin', 'update_driver_profile_admin', 'create_driver_master')`,
            [[failExistingId, failNewId]],
          );
          expect(failAuditRows).toHaveLength(0);

          // Retry after rollback succeeds cleanly.
          const recovered = await failNewB.client.createDriverMaster({
            driverId: failNewId,
            name: "Recovered After Rollback",
          });
          expect(recovered.driverId).toBe(failNewId);
          expect(recovered.name).toBe("Recovered After Rollback");
          expect((await failNewC.client.getDriverProfile()).name).toBe(
            "Recovered After Rollback",
          );
        } finally {
          try {
            if (instances[0]) {
              await instances[0].database.query(
                "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
                [allDriverIds],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
                [allDriverIds],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_settings WHERE driver_id = ANY($1::text[])",
                [allDriverIds],
              );
            }
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
          }
        }
      },
      60_000,
    );

    it(
      "preserves omitted optional profile fields on first-time createDriverMaster while honoring explicit clears, updates, new-profile defaults, and masked audit",
      async () => {
        const suffix = randomUUID().slice(0, 8);
        const crossDriverId = `drv-c060-first-fields-${suffix}`;
        const sameDriverId = `drv-c060-same-fields-${suffix}`;
        const clearDriverId = `drv-c060-clear-fields-${suffix}`;
        const updDriverId = `drv-c060-upd-fields-${suffix}`;
        const brandNewDriverId = `drv-c060-brand-new-${suffix}`;
        const blankNameDriverId = `drv-c060-blank-name-${suffix}`;
        const allDriverIds = [
          crossDriverId,
          sameDriverId,
          clearDriverId,
          updDriverId,
          brandNewDriverId,
          blankNameDriverId,
        ];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (
          driverId: string,
          label: string,
          enableRegistry: boolean,
        ) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            {
              maxPoolSize: 1,
              connectionTimeoutMillis: 3_000,
              persistAudit: true,
              enableRegistry,
            },
          );
          instances.push(instance);
          return instance;
        };
        const fullProfileUpdate = {
          driverSurname: "Confirmed",
          phone: "QA-02",
          email: "qa@example.invalid",
          photoUrl: "https://example.invalid/qa",
          emergencyContact: {
            name: "QA Contact",
            phone: "QA-03",
            relationship: "family",
          },
          bankAccount: {
            bankName: "QA Bank",
            accountName: "QA Driver",
            accountNumberMasked: "****0001",
          },
        };

        try {
          // 1. Cross-instance stale first-time createDriverMaster omitting all 5 optional fields.
          const crossA = await spawn(crossDriverId, "first-fields-A", false);
          const crossB = await spawn(crossDriverId, "first-fields-B", true);

          await crossA.client.createDriverProfile({
            name: "QA Driver",
            driverSurname: "Old",
          });
          crossA.profileService.recordDeviceBinding(
            crossDriverId,
            {
              bindingId: "bind-c060-first-fields",
              deviceId: "dev-c060-first-fields",
              deviceLabel: "Synthetic First Fields Device",
              status: "active",
              issuedAt: "2026-12-29T00:00:00.000Z",
              refreshedAt: "2026-12-29T00:00:00.000Z",
              revokedAt: null,
            },
            "c060-first-fields-bind",
          );
          await crossA.profileService.prepareProfileAuthority(crossDriverId);

          // B caches stale surname "Old" and null optional fields.
          expect((await crossB.client.getDriverProfile()).driverSurname).toBe(
            "Old",
          );

          await crossA.client.updateDriverProfile(fullProfileUpdate);
          expect(await crossA.client.getDriverProfile()).toMatchObject({
            name: "QA Driver",
            ...fullProfileUpdate,
          });

          const crossMaster = await crossB.client.createDriverMaster({
            driverId: crossDriverId,
            name: "QA Driver",
          });
          expect(crossMaster.driverId).toBe(crossDriverId);
          expect(crossMaster.deviceBindings.map((b) => b.bindingId)).toEqual([
            "bind-c060-first-fields",
          ]);

          const crossC = await spawn(crossDriverId, "first-fields-C", false);
          const crossReloaded = await crossC.client.getDriverProfile();
          expect(crossReloaded).toMatchObject({
            name: "QA Driver",
            ...fullProfileUpdate,
          });
          expect(crossReloaded.deviceBindings.map((b) => b.bindingId)).toEqual([
            "bind-c060-first-fields",
          ]);

          const crossAuditLocal = crossB.audit
            .getAuditLogsSnapshot()
            .find(
              (entry) =>
                entry.resourceId === crossDriverId &&
                entry.actionName === "update_driver_profile_admin",
            );
          if (!crossAuditLocal) {
            throw new Error(
              "Expected update_driver_profile_admin audit entry on crossB",
            );
          }
          const crossAudit = await readPersistedAuditLog(
            crossC.client,
            crossAuditLocal.auditId,
          );
          expect(crossAudit.actionName).toBe("update_driver_profile_admin");
          for (const summary of [
            crossAudit.oldValuesSummary,
            crossAudit.newValuesSummary,
          ]) {
            expect(summary).toMatchObject({
              driverSurnameConfigured: true,
              phone: "**",
              email: "q***@example.invalid",
              photoConfigured: true,
              emergencyContact: {
                name: "Q********t",
                phone: "**",
                relationship: "family",
              },
              bankAccount: {
                bankName: "QA Bank",
                accountName: "Q*******r",
                accountNumberMasked: "****0001",
              },
            });
            expect(
              (summary?.deviceBindings as unknown[] | undefined)?.length,
            ).toBe(1);
          }
          const serializedCrossAudit = JSON.stringify(crossAudit);
          for (const secret of [
            "QA-02",
            "qa@example.invalid",
            "QA Contact",
            "QA-03",
            "Confirmed",
          ]) {
            expect(serializedCrossAudit).not.toContain(secret);
          }

          // 2. Same-instance first-time createDriverMaster omitting all 5 optional fields.
          const sameA = await spawn(sameDriverId, "same-fields-A", true);
          await sameA.client.createDriverProfile({
            name: "QA Driver",
            driverSurname: "Old",
          });
          await sameA.client.updateDriverProfile(fullProfileUpdate);
          expect(await sameA.client.getDriverProfile()).toMatchObject({
            name: "QA Driver",
            ...fullProfileUpdate,
          });
          await sameA.client.createDriverMaster({
            driverId: sameDriverId,
            name: "QA Driver Same",
          });
          const sameC = await spawn(sameDriverId, "same-fields-C", false);
          expect(await sameC.client.getDriverProfile()).toMatchObject({
            name: "QA Driver Same",
            ...fullProfileUpdate,
          });

          // 3. Explicit clear (null) on existing profile clears only the 5 fields, keeps surname and bindings.
          const clearA = await spawn(clearDriverId, "clear-fields-A", false);
          const clearB = await spawn(clearDriverId, "clear-fields-B", true);
          await clearA.client.createDriverProfile({
            name: "QA Driver",
            ...fullProfileUpdate,
            driverSurname: "KeepSurname",
          });
          clearA.profileService.recordDeviceBinding(
            clearDriverId,
            {
              bindingId: "bind-c060-clear-fields",
              deviceId: "dev-c060-clear-fields",
              deviceLabel: "Synthetic Clear Fields Device",
              status: "active",
              issuedAt: "2026-12-29T00:00:00.000Z",
              refreshedAt: "2026-12-29T00:00:00.000Z",
              revokedAt: null,
            },
            "c060-clear-fields-bind",
          );
          await clearA.profileService.prepareProfileAuthority(clearDriverId);
          await clearB.client.createDriverMaster({
            driverId: clearDriverId,
            name: "QA Cleared",
            phone: null,
            email: null,
            photoUrl: null,
            emergencyContact: null,
            bankAccount: null,
          });
          const clearC = await spawn(clearDriverId, "clear-fields-C", false);
          const clearedReloaded = await clearC.client.getDriverProfile();
          expect(clearedReloaded).toMatchObject({
            name: "QA Cleared",
            driverSurname: "KeepSurname",
            phone: null,
            email: null,
            photoUrl: null,
            emergencyContact: null,
            bankAccount: null,
          });
          expect(
            clearedReloaded.deviceBindings.map((b) => b.bindingId),
          ).toEqual(["bind-c060-clear-fields"]);
          const clearAuditLocal = clearB.audit
            .getAuditLogsSnapshot()
            .find(
              (entry) =>
                entry.resourceId === clearDriverId &&
                entry.actionName === "update_driver_profile_admin",
            );
          if (!clearAuditLocal) {
            throw new Error(
              "Expected update_driver_profile_admin audit entry on clearB",
            );
          }
          const clearAudit = await readPersistedAuditLog(
            clearC.client,
            clearAuditLocal.auditId,
          );
          expect(clearAudit.oldValuesSummary).toMatchObject({
            driverSurnameConfigured: true,
            phone: "**",
            email: "q***@example.invalid",
            photoConfigured: true,
            emergencyContact: {
              name: "Q********t",
              phone: "**",
              relationship: "family",
            },
            bankAccount: {
              bankName: "QA Bank",
              accountName: "Q*******r",
              accountNumberMasked: "****0001",
            },
          });
          expect(clearAudit.newValuesSummary).toMatchObject({
            driverSurnameConfigured: true,
            phone: null,
            email: null,
            photoConfigured: false,
            emergencyContact: null,
            bankAccount: null,
          });

          // 4. Explicit partial update on existing profile updates only sent fields, preserves omitted ones.
          const updA = await spawn(updDriverId, "upd-fields-A", false);
          const updB = await spawn(updDriverId, "upd-fields-B", true);
          await updA.client.createDriverProfile({
            name: "QA Driver",
            ...fullProfileUpdate,
            driverSurname: "KeepSurname",
          });
          await updB.client.createDriverMaster({
            driverId: updDriverId,
            name: "QA Updated Master",
            phone: "QA-99",
            email: "new@example.invalid",
          });
          const updC = await spawn(updDriverId, "upd-fields-C", false);
          expect(await updC.client.getDriverProfile()).toMatchObject({
            name: "QA Updated Master",
            driverSurname: "KeepSurname",
            phone: "QA-99",
            email: "new@example.invalid",
            photoUrl: fullProfileUpdate.photoUrl,
            emergencyContact: fullProfileUpdate.emergencyContact,
            bankAccount: fullProfileUpdate.bankAccount,
          });

          // 5. Truly new driver first-time createDriverMaster keeps null defaults and rejects blank name.
          const newB = await spawn(brandNewDriverId, "brand-new-B", true);
          await newB.client.createDriverMaster({
            driverId: brandNewDriverId,
            name: "QA Brand New",
          });
          const newC = await spawn(brandNewDriverId, "brand-new-C", false);
          const brandNewProfile = await newC.client.getDriverProfile();
          expect(brandNewProfile).toMatchObject({
            name: "QA Brand New",
            phone: null,
            email: null,
            photoUrl: null,
            emergencyContact: null,
            bankAccount: null,
            deviceBindings: [],
          });
          expect(Object.hasOwn(brandNewProfile, "driverSurname")).toBe(false);
          const brandNewAuditLocal = newB.audit
            .getAuditLogsSnapshot()
            .find(
              (entry) =>
                entry.resourceId === brandNewDriverId &&
                entry.actionName === "create_driver_profile_admin",
            );
          if (!brandNewAuditLocal) {
            throw new Error(
              "Expected create_driver_profile_admin audit entry on newB",
            );
          }
          const brandNewAudit = await readPersistedAuditLog(
            newC.client,
            brandNewAuditLocal.auditId,
          );
          expect(brandNewAudit.actionName).toBe("create_driver_profile_admin");

          await expect(
            newB.client.createDriverMaster({
              driverId: blankNameDriverId,
              name: "   ",
            }),
          ).rejects.toMatchObject({ statusCode: 400 });
        } finally {
          try {
            if (instances[0]) {
              await instances[0].database.query(
                "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
                [allDriverIds],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
                [allDriverIds],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_settings WHERE driver_id = ANY($1::text[])",
                [allDriverIds],
              );
            }
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
          }
        }
      },
      60_000,
    );

    it(
      "keeps device binding persistence inside valid PG connection lifecycle so immediate next-driver PATCH succeeds",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const makeDriverClient = (
          instance: Awaited<ReturnType<typeof createInstance>>,
          driverId: string,
          label: string,
        ) => {
          const identity = {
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
          return new ApiClient({
            baseUrl: "https://example.test",
            fetch: async (url, init) => {
              const parsed = new URL(String(url));
              const action = `${init?.method ?? "GET"} ${parsed.pathname}`;
              const body = init?.body ? JSON.parse(String(init.body)) : undefined;
              const requestId = `c060-dev-lc-${label}-${++seq}`;
              try {
                let output: unknown;
                switch (action) {
                  case "GET /api/driver/profile":
                    output = await instance.profileController.getProfile(
                      identity,
                      requestId,
                    );
                    break;
                  case "POST /api/driver/profile":
                    output = await instance.profileController.createProfile(
                      identity,
                      body,
                      requestId,
                    );
                    break;
                  case "PATCH /api/driver/profile":
                    output = await instance.profileController.updateProfile(
                      identity,
                      body,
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
              } catch (error) {
                if (error instanceof ApiRequestError) {
                  return new Response(JSON.stringify(error.getResponse()), {
                    status: error.getStatus(),
                    headers: { "Content-Type": "application/json" },
                  });
                }
                throw error;
              }
            },
          });
        };
        try {
          for (const maxPoolSize of [1, 2, 10]) {
            const driverX = `drv-c060-devlc-x-p${maxPoolSize}-${suffix}`;
            const driverY = `drv-c060-devlc-y-p${maxPoolSize}-${suffix}`;
            touchedDrivers.push(driverX, driverY);

            const shared = await createInstance(
              isolatedDatabaseUrl!,
              driverX,
              `devlc-p${maxPoolSize}`,
              { maxPoolSize },
            );
            instances.push(shared);
            const failureSpy = vi.spyOn(
              shared.profileRepository,
              "reportPersistenceFailure",
            );
            const clientX = makeDriverClient(
              shared,
              driverX,
              `x-p${maxPoolSize}`,
            );
            const clientY = makeDriverClient(
              shared,
              driverY,
              `y-p${maxPoolSize}`,
            );

            await clientX.createDriverProfile({ name: "One" });
            await clientY.createDriverProfile({ name: "Other" });

            const sessionService = new DriverDeviceSessionService(
              new JwtAuthService(new IdentityRepository(shared.database)),
              shared.profileService,
              new DriverDeviceSessionRepository(shared.database),
            );
            await sessionService.onModuleInit();

            const inviteX1 = await sessionService.issueRegistrationInvitation({
              driverId: driverX,
            });
            const registeredX1 = await sessionService.register({
              activationToken: inviteX1.activationToken,
              deviceId: `dev-x1-p${maxPoolSize}-${suffix}`,
              deviceLabel: "Device X1",
            });

            // Immediately PATCH another driver on the same shared instance with
            // NO prepareProfileAuthority, NO delay, and NO retry.
            const patchedY = await clientY.updateDriverProfile({
              name: "Second",
            });
            expect(patchedY.name).toBe("Second");

            const verify1 = await createInstance(
              isolatedDatabaseUrl!,
              driverY,
              `devlc-v1-p${maxPoolSize}`,
              { maxPoolSize: 1 },
            );
            instances.push(verify1);
            expect((await verify1.client.getDriverProfile()).name).toBe(
              "Second",
            );
            const verify1X = makeDriverClient(
              verify1,
              driverX,
              `vx1-p${maxPoolSize}`,
            );
            const persistedX1 = await verify1X.getDriverProfile();
            expect(persistedX1.name).toBe("One");
            expect(
              persistedX1.deviceBindings.find(
                (b) => b.bindingId === registeredX1.bindingId,
              )?.status,
            ).toBe("active");

            // Also verify rebinding (which runs revocation + binding) immediately
            // followed by next-driver PATCH on the same instance.
            const inviteX2 = await sessionService.issueRegistrationInvitation({
              driverId: driverX,
            });
            const registeredX2 = await sessionService.register({
              activationToken: inviteX2.activationToken,
              deviceId: `dev-x2-p${maxPoolSize}-${suffix}`,
              deviceLabel: "Device X2",
            });

            const patchedY2 = await clientY.updateDriverProfile({
              name: "Third",
            });
            expect(patchedY2.name).toBe("Third");

            const verify2 = await createInstance(
              isolatedDatabaseUrl!,
              driverY,
              `devlc-v2-p${maxPoolSize}`,
              { maxPoolSize: 1 },
            );
            instances.push(verify2);
            expect((await verify2.client.getDriverProfile()).name).toBe(
              "Third",
            );
            const verify2X = makeDriverClient(
              verify2,
              driverX,
              `vx2-p${maxPoolSize}`,
            );
            const persistedX2 = await verify2X.getDriverProfile();
            const statusById = new Map(
              persistedX2.deviceBindings.map((b) => [b.bindingId, b.status]),
            );
            expect(statusById.get(registeredX2.bindingId)).toBe("active");
            expect(statusById.get(registeredX1.bindingId)).toBe("revoked");
            expect(failureSpy).not.toHaveBeenCalled();
          }
        } finally {
          try {
            if (instances[0] && touchedDrivers.length > 0) {
              await instances[0].database.query(
                "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
            }
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
            if (previousJwtSecret === undefined) {
              delete process.env.JWT_SECRET;
            } else {
              process.env.JWT_SECRET = previousJwtSecret;
            }
          }
        }
      },
      60_000,
    );

    it(
      "returns confirmed persisted profile on cross-instance GET even during concurrent device binding refresh or revocation",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (
          driverId: string,
          label: string,
          maxPoolSize: number,
        ) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            { maxPoolSize },
          );
          instances.push(instance);
          return instance;
        };
        try {
          // Part A: 5/5 cross-instance GET + synchronous recordDeviceBindingRefresh
          // with zero mocks and zero query interception.
          for (let i = 1; i <= 5; i += 1) {
            const driverId = `drv-c060-getref-${i}-${suffix}`;
            const bindingId = `bind-c060-getref-${i}-${suffix}`;
            touchedDrivers.push(driverId);

            const instanceA = await spawn(driverId, `getref-A-${i}`, 1);
            await instanceA.client.createDriverProfile({
              name: "QA Before",
              phone: "test-01",
            });
            instanceA.profileService.recordDeviceBinding(
              driverId,
              {
                bindingId,
                deviceId: `dev-c060-getref-${i}-${suffix}`,
                deviceLabel: "Synthetic Refresh Device",
                status: "active",
                issuedAt: "2026-12-29T00:00:00.000Z",
                refreshedAt: "2026-12-29T00:00:00.000Z",
                revokedAt: null,
              },
              `c060-getref-bind-${i}`,
            );
            await instanceA.profileService.prepareProfileAuthority(driverId);

            const instanceB = await spawn(driverId, `getref-B-${i}`, 2);
            await instanceB.profileService.prepareProfileAuthority(driverId);

            await instanceA.client.updateDriverProfile({
              name: "QA Confirmed",
              phone: "test-02",
            });
            expect(await instanceA.client.getDriverProfile()).toMatchObject({
              name: "QA Confirmed",
              phone: "test-02",
            });

            const read = instanceB.client.getDriverProfile();
            await new Promise((resolvePromise) => setImmediate(resolvePromise));
            instanceB.profileService.recordDeviceBindingRefresh(
              driverId,
              bindingId,
              new Date().toISOString(),
            );
            const profile = await read;
            expect(profile.name).toBe("QA Confirmed");
            expect(profile.phone).toBe("test-02");

            // Control without concurrent refresh also returns confirmed values.
            const control = await instanceB.client.getDriverProfile();
            expect(control.name).toBe("QA Confirmed");
            expect(control.phone).toBe("test-02");
          }

          // Part B: Formal register() rebinding revocation race (Promise timing
          // gate only, real PG reads/writes).
          const rebindDriverId = `drv-c060-getrev-${suffix}`;
          touchedDrivers.push(rebindDriverId);
          const instanceA = await spawn(rebindDriverId, "getrev-A", 1);
          const instanceB = await spawn(rebindDriverId, "getrev-B", 2);
          const failureSpyB = vi.spyOn(
            instanceB.profileRepository,
            "reportPersistenceFailure",
          );
          await instanceA.client.createDriverProfile({
            name: "QA Before",
            phone: "test-01",
          });
          const sessionA = new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instanceA.database)),
            instanceA.profileService,
            new DriverDeviceSessionRepository(instanceA.database),
          );
          await sessionA.onModuleInit();
          const inviteA = await sessionA.issueRegistrationInvitation({
            driverId: rebindDriverId,
          });
          const registeredA = await sessionA.register({
            activationToken: inviteA.activationToken,
            deviceId: `dev-rev-a-${suffix}`,
            deviceLabel: "Device A",
          });
          await instanceA.profileService.prepareProfileAuthority(rebindDriverId);

          await instanceB.profileService.prepareProfileAuthority(rebindDriverId);
          const sessionB = new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instanceB.database)),
            instanceB.profileService,
            new DriverDeviceSessionRepository(instanceB.database),
          );
          await sessionB.onModuleInit();
          const inviteB = await sessionB.issueRegistrationInvitation({
            driverId: rebindDriverId,
          });

          await instanceA.client.updateDriverProfile({
            name: "QA Confirmed",
            phone: "test-02",
          });
          expect(await instanceA.client.getDriverProfile()).toMatchObject({
            name: "QA Confirmed",
            phone: "test-02",
          });

          const originalFindByDriverId =
            instanceB.profileRepository.findByDriverId.bind(
              instanceB.profileRepository,
            );
          const originalRevoke =
            instanceB.profileService.recordDeviceBindingRevocation.bind(
              instanceB.profileService,
            );
          let gatedFirstRead = false;
          let resolveReadReturnedConfirmed!: () => void;
          const readReturnedConfirmed = new Promise<void>((resolvePromise) => {
            resolveReadReturnedConfirmed = resolvePromise;
          });
          let resolveRevocationRan!: () => void;
          const revocationRan = new Promise<void>((resolvePromise) => {
            resolveRevocationRan = resolvePromise;
          });

          instanceB.profileRepository.findByDriverId = async (
            targetDriverId: string,
          ) => {
            const loaded = await originalFindByDriverId(targetDriverId);
            if (!gatedFirstRead && targetDriverId === rebindDriverId) {
              gatedFirstRead = true;
              expect(loaded?.name).toBe("QA Confirmed");
              expect(loaded?.phone).toBe("test-02");
              resolveReadReturnedConfirmed();
              await revocationRan;
            }
            return loaded;
          };
          instanceB.profileService.recordDeviceBindingRevocation = (
            targetDriverId,
            targetBindingId,
            revokedAt,
            actor,
            requestId,
          ) => {
            const result = originalRevoke(
              targetDriverId,
              targetBindingId,
              revokedAt,
              actor,
              requestId,
            );
            if (targetDriverId === rebindDriverId) {
              resolveRevocationRan();
            }
            return result;
          };

          const readPromise = instanceB.client.getDriverProfile();
          await readReturnedConfirmed;
          const registerPromise = sessionB.register({
            activationToken: inviteB.activationToken,
            deviceId: `dev-rev-b-${suffix}`,
            deviceLabel: "Device B",
          });
          const [readResult, registeredB] = await Promise.all([
            readPromise,
            registerPromise,
          ]);
          expect(readResult.name).toBe("QA Confirmed");
          expect(readResult.phone).toBe("test-02");
          expect(failureSpyB).not.toHaveBeenCalled();

          await instanceB.profileService.prepareProfileAuthority(rebindDriverId);
          const instanceC = await spawn(rebindDriverId, "getrev-C", 1);
          const fresh = await instanceC.client.getDriverProfile();
          expect(fresh.name).toBe("QA Confirmed");
          expect(fresh.phone).toBe("test-02");
          const statusByBinding = new Map(
            fresh.deviceBindings.map((b) => [b.bindingId, b.status]),
          );
          expect(statusByBinding.get(registeredB.bindingId)).toBe("active");
          expect(statusByBinding.get(registeredA.bindingId)).toBe("revoked");
        } finally {
          try {
            if (instances[0] && touchedDrivers.length > 0) {
              await instances[0].database.query(
                "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
            }
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
            if (previousJwtSecret === undefined) {
              delete process.env.JWT_SECRET;
            } else {
              process.env.JWT_SECRET = previousJwtSecret;
            }
          }
        }
      },
      60_000,
    );

    it(
      "completes concurrent same-driver re-login register and profile PATCH on a single-connection pool without deadlocking",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (
          driverId: string,
          label: string,
          options: {
            maxPoolSize?: number;
            connectionTimeoutMillis?: number;
            persistAudit?: boolean;
            enableRegistry?: boolean;
          } = {},
        ) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            options,
          );
          instances.push(instance);
          return instance;
        };
        const makeSessionService = (
          instance: Awaited<ReturnType<typeof createInstance>>,
        ) =>
          new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instance.database)),
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
            instance.registryService,
          );
        try {
          // Part A: 2 rounds without RegulatoryRegistryService, max=1, timeout=3000ms.
          for (let round = 1; round <= 2; round += 1) {
            const driverId = `drv-c060-r8-deadlock-a${round}-${suffix}`;
            touchedDrivers.push(driverId);
            const instanceB = await spawn(driverId, `r8-dl-a${round}-B`, {
              maxPoolSize: 1,
              connectionTimeoutMillis: 3_000,
              persistAudit: true,
            });
            const failureSpy = vi.spyOn(
              instanceB.profileRepository,
              "reportPersistenceFailure",
            );
            await instanceB.client.createDriverProfile({ name: "Alpha" });

            const sessionB = makeSessionService(instanceB);
            await sessionB.onModuleInit();
            const invite0 = await sessionB.issueRegistrationInvitation({
              driverId,
            });
            const registered0 = await sessionB.register({
              activationToken: invite0.activationToken,
              deviceId: `dev-r8-a${round}-0-${suffix}`,
              deviceLabel: "Device 0",
            });
            const invite1 = await sessionB.issueRegistrationInvitation({
              driverId,
            });

            const [regResult, patchResult] = await Promise.allSettled([
              sessionB.register({
                activationToken: invite1.activationToken,
                deviceId: `dev-r8-a${round}-1-${suffix}`,
                deviceLabel: "Device 1",
              }),
              instanceB.client.updateDriverProfile({ name: "Bravo1" }),
            ]);
            expect(regResult.status).toBe("fulfilled");
            expect(patchResult.status).toBe("fulfilled");
            if (
              regResult.status !== "fulfilled" ||
              patchResult.status !== "fulfilled"
            ) {
              throw new Error(
                `Expected both register and PATCH to succeed in round ${round}: reg=${regResult.status}, patch=${patchResult.status}`,
              );
            }
            expect(failureSpy).not.toHaveBeenCalled();

            const instanceC = await spawn(driverId, `r8-dl-a${round}-C`, {
              maxPoolSize: 1,
              persistAudit: true,
            });
            const reloaded = await instanceC.client.getDriverProfile();
            expect(reloaded.name).toBe("Bravo1");
            const statusByBinding = new Map(
              reloaded.deviceBindings.map((b) => [b.bindingId, b.status]),
            );
            expect(statusByBinding.get(regResult.value.bindingId)).toBe(
              "active",
            );
            expect(statusByBinding.get(registered0.bindingId)).toBe("revoked");

            const auditId = patchResult.value.actionReceipt?.auditId;
            if (!auditId) {
              throw new Error(
                `Expected actionReceipt.auditId on round ${round} PATCH`,
              );
            }
            const audit = await readPersistedAuditLog(instanceC.client, auditId);
            expect(audit.oldValuesSummary?.name).toBe("A***a");
            expect(audit.newValuesSummary?.name).toBe("B****1");
            expect(audit.oldValuesSummary?.deviceBindings).toEqual(
              audit.newValuesSummary?.deviceBindings,
            );
            expect(audit.newValuesSummary?.updatedAt).toBe(
              patchResult.value.updatedAt,
            );

            // Part B: Concurrent register + PATCH + GET on the same max=1 pool.
            if (round === 1) {
              const invite2 = await sessionB.issueRegistrationInvitation({
                driverId,
              });
              const [reg2, patch2, get2] = await Promise.allSettled([
                sessionB.register({
                  activationToken: invite2.activationToken,
                  deviceId: `dev-r8-a${round}-2-${suffix}`,
                  deviceLabel: "Device 2",
                }),
                instanceB.client.updateDriverProfile({ name: "Bravo2" }),
                instanceB.client.getDriverProfile(),
              ]);
              expect(reg2.status).toBe("fulfilled");
              expect(patch2.status).toBe("fulfilled");
              expect(get2.status).toBe("fulfilled");
              if (reg2.status !== "fulfilled") {
                throw new Error("Expected concurrent D2 register to succeed");
              }
              expect(failureSpy).not.toHaveBeenCalled();
              const reloaded2 = await instanceC.client.getDriverProfile();
              expect(reloaded2.name).toBe("Bravo2");
              const statusByBinding2 = new Map(
                reloaded2.deviceBindings.map((b) => [b.bindingId, b.status]),
              );
              expect(statusByBinding2.get(reg2.value.bindingId)).toBe("active");
              expect(statusByBinding2.get(regResult.value.bindingId)).toBe(
                "revoked",
              );
              expect(statusByBinding2.get(registered0.bindingId)).toBe(
                "revoked",
              );
            }
          }

          // Part C: With formal RegulatoryRegistryService (active + valid license),
          // across maxPoolSize = [1, 2, 10].
          for (const maxPoolSize of [1, 2, 10]) {
            const driverId = `drv-c060-r8-dl-reg-p${maxPoolSize}-${suffix}`;
            touchedDrivers.push(driverId);
            const instanceB = await spawn(driverId, `r8-dl-reg-p${maxPoolSize}`, {
              maxPoolSize,
              connectionTimeoutMillis: 3_000,
              persistAudit: true,
              enableRegistry: true,
            });
            const failureSpy = vi.spyOn(
              instanceB.profileRepository,
              "reportPersistenceFailure",
            );
            await instanceB.client.createDriverMaster({
              driverId,
              name: "Alpha",
              lifecycleStatus: "active",
              licensesValid: true,
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            });
            const sessionB = makeSessionService(instanceB);
            await sessionB.onModuleInit();
            const invite0 = await sessionB.issueRegistrationInvitation({
              driverId,
            });
            const registered0 = await sessionB.register({
              activationToken: invite0.activationToken,
              deviceId: `dev-r8-reg-p${maxPoolSize}-0-${suffix}`,
              deviceLabel: "Device 0",
            });
            const invite1 = await sessionB.issueRegistrationInvitation({
              driverId,
            });

            const [regResult, patchResult] = await Promise.allSettled([
              sessionB.register({
                activationToken: invite1.activationToken,
                deviceId: `dev-r8-reg-p${maxPoolSize}-1-${suffix}`,
                deviceLabel: "Device 1",
              }),
              instanceB.client.updateDriverProfile({ name: "BravoReg" }),
            ]);
            expect(regResult.status).toBe("fulfilled");
            expect(patchResult.status).toBe("fulfilled");
            if (
              regResult.status !== "fulfilled" ||
              patchResult.status !== "fulfilled"
            ) {
              throw new Error(
                `Expected both register and PATCH to succeed for maxPoolSize=${maxPoolSize}`,
              );
            }
            expect(failureSpy).not.toHaveBeenCalled();

            const instanceC = await spawn(
              driverId,
              `r8-dl-reg-p${maxPoolSize}-C`,
              { maxPoolSize: 1, persistAudit: true },
            );
            const reloaded = await instanceC.client.getDriverProfile();
            expect(reloaded.name).toBe("BravoReg");
            const statusByBinding = new Map(
              reloaded.deviceBindings.map((b) => [b.bindingId, b.status]),
            );
            expect(statusByBinding.get(regResult.value.bindingId)).toBe(
              "active",
            );
            expect(statusByBinding.get(registered0.bindingId)).toBe("revoked");
          }
        } finally {
          try {
            if (instances[0] && touchedDrivers.length > 0) {
              await instances[0].database.query(
                "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
            }
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
            if (previousJwtSecret === undefined) {
              delete process.env.JWT_SECRET;
            } else {
              process.env.JWT_SECRET = previousJwtSecret;
            }
          }
        }
      },
      60_000,
    );

    it(
      "keeps persistent audit pre/post deviceBindings and timestamps consistent across cross-instance rebind, first-insert race, and name-only PATCH",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (
          driverId: string,
          label: string,
          options: {
            maxPoolSize?: number;
            persistAudit?: boolean;
            enableRegistry?: boolean;
          } = {},
        ) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            options,
          );
          instances.push(instance);
          return instance;
        };
        const makeSessionService = (
          instance: Awaited<ReturnType<typeof createInstance>>,
        ) =>
          new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instance.database)),
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
            instance.registryService,
          );
        try {
          // Part A: 5 consecutive cross-instance rebinds with signal on B revocation
          // (no pause on B), A/B/C all maxPoolSize=1, persistAudit=true.
          const sigDriverId = `drv-c060-r8-audsig-${suffix}`;
          touchedDrivers.push(sigDriverId);
          const sigA = await spawn(sigDriverId, "r8-audsig-A", {
            maxPoolSize: 1,
            persistAudit: true,
          });
          const sigB = await spawn(sigDriverId, "r8-audsig-B", {
            maxPoolSize: 1,
            persistAudit: true,
          });
          const sigC = await spawn(sigDriverId, "r8-audsig-C", {
            maxPoolSize: 1,
            persistAudit: true,
          });
          await sigA.client.createDriverProfile({ name: "Alpha" });
          const sigSessionB = makeSessionService(sigB);
          await sigSessionB.onModuleInit();
          const sigInv0 = await sigSessionB.issueRegistrationInvitation({
            driverId: sigDriverId,
          });
          const sigReg0 = await sigSessionB.register({
            activationToken: sigInv0.activationToken,
            deviceId: `dev-r8-sig-0-${suffix}`,
            deviceLabel: "Device 0",
          });
          await sigB.profileService.prepareProfileAuthority(sigDriverId);

          const sigBindingIds = [sigReg0.bindingId];
          const originalRevoke =
            sigB.profileService.recordDeviceBindingRevocation.bind(
              sigB.profileService,
            );
          for (let round = 1; round <= 5; round += 1) {
            const invite = await sigSessionB.issueRegistrationInvitation({
              driverId: sigDriverId,
            });
            let resolveRevoked!: () => void;
            const revokedSignal = new Promise<void>((resolvePromise) => {
              resolveRevoked = resolvePromise;
            });
            sigB.profileService.recordDeviceBindingRevocation = (
              targetDriverId,
              targetBindingId,
              revokedAt,
              actor,
              requestId,
            ) => {
              const result = originalRevoke(
                targetDriverId,
                targetBindingId,
                revokedAt,
                actor,
                requestId,
              );
              if (targetDriverId === sigDriverId) {
                resolveRevoked();
              }
              return result;
            };

            const regPromise = sigSessionB.register({
              activationToken: invite.activationToken,
              deviceId: `dev-r8-sig-${round}-${suffix}`,
              deviceLabel: `Device ${round}`,
            });
            const patchPromise = revokedSignal.then(() =>
              sigA.client.updateDriverProfile({ name: `A Driver ${round}` }),
            );
            const [regResult, patched] = await Promise.all([
              regPromise,
              patchPromise,
            ]);
            sigBindingIds.push(regResult.bindingId);

            const auditId = patched.actionReceipt?.auditId;
            if (!auditId) {
              throw new Error(
                `Expected actionReceipt.auditId on round ${round} PATCH`,
              );
            }
            const audit = await readPersistedAuditLog(sigC.client, auditId);
            expect(audit.oldValuesSummary?.deviceBindings).toEqual(
              audit.newValuesSummary?.deviceBindings,
            );
            expect(audit.newValuesSummary?.updatedAt).toBe(patched.updatedAt);
            expect(audit.newValuesSummary?.name).toBe(`A********${round}`);
            expect(JSON.stringify(audit)).not.toContain(`A Driver ${round}`);
            await sigB.profileService.prepareProfileAuthority(sigDriverId);
          }

          // Sequential control PATCH matches final bindings exactly.
          const controlPatched = await sigA.client.updateDriverProfile({
            name: "A Driver Control",
          });
          const controlAuditId = controlPatched.actionReceipt?.auditId;
          if (!controlAuditId) {
            throw new Error("Expected actionReceipt.auditId on control PATCH");
          }
          const controlAudit = await readPersistedAuditLog(
            sigC.client,
            controlAuditId,
          );
          const finalProfile = await sigC.client.getDriverProfile();
          expect(finalProfile.name).toBe("A Driver Control");
          expect(controlAudit.oldValuesSummary?.deviceBindings).toEqual(
            controlAudit.newValuesSummary?.deviceBindings,
          );
          expect(controlAudit.newValuesSummary?.deviceBindings).toEqual(
            finalProfile.deviceBindings.map((b) => ({
              bindingId: b.bindingId,
              deviceId: b.deviceId,
              deviceLabel: b.deviceLabel,
              status: b.status,
              issuedAt: b.issuedAt,
              refreshedAt: b.refreshedAt,
              revokedAt: b.revokedAt,
            })),
          );
          const finalStatuses = new Map(
            finalProfile.deviceBindings.map((b) => [b.bindingId, b.status]),
          );
          for (let i = 0; i < sigBindingIds.length - 1; i += 1) {
            expect(finalStatuses.get(sigBindingIds[i]!)).toBe("revoked");
          }
          expect(
            finalStatuses.get(sigBindingIds[sigBindingIds.length - 1]!),
          ).toBe("active");

          // Part B: Zero-interception concurrent storm with formal
          // RegulatoryRegistryService across maxPoolSize = [1, 2, 10].
          for (const maxPoolSize of [1, 2, 10]) {
            const stormDriverId = `drv-c060-r8-storm-p${maxPoolSize}-${suffix}`;
            touchedDrivers.push(stormDriverId);
            const stormA = await spawn(stormDriverId, `r8-storm-p${maxPoolSize}-A`, {
              maxPoolSize,
              persistAudit: true,
            });
            const stormB = await spawn(stormDriverId, `r8-storm-p${maxPoolSize}-B`, {
              maxPoolSize,
              persistAudit: true,
              enableRegistry: true,
            });
            const stormC = await spawn(stormDriverId, `r8-storm-p${maxPoolSize}-C`, {
              maxPoolSize: 1,
              persistAudit: true,
            });
            await stormB.client.createDriverMaster({
              driverId: stormDriverId,
              name: "Storm Alpha",
              lifecycleStatus: "active",
              licensesValid: true,
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            });
            const stormSessionB = makeSessionService(stormB);
            await stormSessionB.onModuleInit();
            const stormInv0 = await stormSessionB.issueRegistrationInvitation({
              driverId: stormDriverId,
            });
            const stormReg0 = await stormSessionB.register({
              activationToken: stormInv0.activationToken,
              deviceId: `dev-r8-storm-p${maxPoolSize}-0-${suffix}`,
              deviceLabel: "Storm Device 0",
            });
            const stormBindingIds = [stormReg0.bindingId];
            for (let r = 1; r <= 3; r += 1) {
              const nextInvite = await stormSessionB.issueRegistrationInvitation({
                driverId: stormDriverId,
              });
              const [nextReg, patchResults] = await Promise.all([
                stormSessionB.register({
                  activationToken: nextInvite.activationToken,
                  deviceId: `dev-r8-storm-p${maxPoolSize}-${r}-${suffix}`,
                  deviceLabel: `Storm Device ${r}`,
                }),
                Promise.all(
                  Array.from({ length: 8 }, (_, j) =>
                    stormA.client.updateDriverProfile({
                      name: `A Storm ${r}-${j}`,
                    }),
                  ),
                ),
              ]);
              stormBindingIds.push(nextReg.bindingId);
              for (const patched of patchResults) {
                const auditId = patched.actionReceipt?.auditId;
                if (!auditId) {
                  throw new Error("Expected actionReceipt.auditId in storm");
                }
                const audit = await readPersistedAuditLog(
                  stormC.client,
                  auditId,
                );
                expect(audit.oldValuesSummary?.deviceBindings).toEqual(
                  audit.newValuesSummary?.deviceBindings,
                );
                expect(audit.newValuesSummary?.updatedAt).toBe(
                  patched.updatedAt,
                );
              }
            }
            const stormFinal = await stormC.client.getDriverProfile();
            const stormStatuses = new Map(
              stormFinal.deviceBindings.map((b) => [b.bindingId, b.status]),
            );
            for (let i = 0; i < stormBindingIds.length - 1; i += 1) {
              expect(stormStatuses.get(stormBindingIds[i]!)).toBe("revoked");
            }
            expect(
              stormStatuses.get(stormBindingIds[stormBindingIds.length - 1]!),
            ).toBe("active");
          }

          // Part C: First-insert race between upsertDeviceBindings and
          // upsertWithPrevious on a brand-new driver with no existing row.
          const firstRaceDriverId = `drv-c060-r8-firstrace-${suffix}`;
          const unRacedNewDriverId = `drv-c060-r8-newclean-${suffix}`;
          touchedDrivers.push(firstRaceDriverId, unRacedNewDriverId);
          const raceA = await spawn(firstRaceDriverId, "r8-first-A", {
            maxPoolSize: 1,
            persistAudit: true,
          });
          const raceB = await spawn(firstRaceDriverId, "r8-first-B", {
            maxPoolSize: 1,
          });
          const raceC = await spawn(firstRaceDriverId, "r8-first-C", {
            maxPoolSize: 1,
            persistAudit: true,
          });
          const syntheticBinding = {
            bindingId: `bind-r8-first-${suffix}`,
            deviceId: `dev-r8-first-${suffix}`,
            deviceLabel: "First Race Device",
            status: "active" as const,
            issuedAt: "2026-12-29T00:00:00.000Z",
            refreshedAt: "2026-12-29T00:00:00.000Z",
            revokedAt: null,
          };
          const originalWithTx = raceA.database.withTransaction.bind(
            raceA.database,
          );
          let injectedFirstInsert = false;
          raceA.database.withTransaction = async (callback) =>
            originalWithTx(async (client) => {
              const originalClientQuery = client.query.bind(client);
              const wrappedClient = Object.create(client) as typeof client;
              wrappedClient.query = (async (
                textOrConfig: string | { text: string },
                values?: readonly unknown[],
              ) => {
                const res = await originalClientQuery(
                  textOrConfig as string,
                  values as unknown[],
                );
                const sql =
                  typeof textOrConfig === "string"
                    ? textOrConfig
                    : textOrConfig.text;
                if (
                  !injectedFirstInsert &&
                  sql.includes(
                    "SELECT record FROM ops.phase1_driver_profiles WHERE driver_id = $1",
                  ) &&
                  res.rows.length === 0
                ) {
                  injectedFirstInsert = true;
                  raceB.profileService.recordDeviceBinding(
                    firstRaceDriverId,
                    syntheticBinding,
                    `r8-first-bind-${suffix}`,
                  );
                  await raceB.profileService.prepareProfileAuthority(
                    firstRaceDriverId,
                  );
                }
                return res;
              }) as typeof client.query;
              return callback(wrappedClient);
            });

          const racePatched = await raceA.client.updateDriverProfile({
            name: "First Insert Winner",
          });
          expect(injectedFirstInsert).toBe(true);
          const raceAuditId = racePatched.actionReceipt?.auditId;
          if (!raceAuditId) {
            throw new Error(
              "Expected actionReceipt.auditId on first-insert race PATCH",
            );
          }
          const raceAudit = await readPersistedAuditLog(
            raceC.client,
            raceAuditId,
          );
          expect(raceAudit.oldValuesSummary?.deviceBindings).toEqual([
            syntheticBinding,
          ]);
          expect(raceAudit.newValuesSummary?.deviceBindings).toEqual([
            syntheticBinding,
          ]);
          expect(raceAudit.newValuesSummary?.updatedAt).toBe(
            racePatched.updatedAt,
          );
          const raceReloaded = await raceC.client.getDriverProfile();
          expect(raceReloaded.name).toBe("First Insert Winner");
          expect(raceReloaded.deviceBindings).toEqual([syntheticBinding]);

          // Truly un-raced brand-new driver PATCH still succeeds cleanly.
          const cleanA = await spawn(unRacedNewDriverId, "r8-clean-A", {
            maxPoolSize: 1,
            persistAudit: true,
          });
          const cleanC = await spawn(unRacedNewDriverId, "r8-clean-C", {
            maxPoolSize: 1,
            persistAudit: true,
          });
          const cleanPatched = await cleanA.client.updateDriverProfile({
            name: "Clean New Driver",
          });
          const cleanAuditId = cleanPatched.actionReceipt?.auditId;
          if (!cleanAuditId) {
            throw new Error("Expected actionReceipt.auditId on clean PATCH");
          }
          const cleanAudit = await readPersistedAuditLog(
            cleanC.client,
            cleanAuditId,
          );
          expect(cleanAudit.oldValuesSummary?.deviceBindings).toEqual([]);
          expect(cleanAudit.newValuesSummary?.deviceBindings).toEqual([]);
          expect(cleanAudit.newValuesSummary?.updatedAt).toBe(
            cleanPatched.updatedAt,
          );
          const cleanReloaded = await cleanC.client.getDriverProfile();
          expect(cleanReloaded.name).toBe("Clean New Driver");
          expect(cleanReloaded.deviceBindings).toEqual([]);
        } finally {
          try {
            if (instances[0] && touchedDrivers.length > 0) {
              await instances[0].database.query(
                "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
            }
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
            if (previousJwtSecret === undefined) {
              delete process.env.JWT_SECRET;
            } else {
              process.env.JWT_SECRET = previousJwtSecret;
            }
          }
        }
      },
      60_000,
    );

    it(
      "keeps revoked device bindings revoked when out-of-transaction GET runs during same-instance register",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (
          driverId: string,
          label: string,
          options: {
            maxPoolSize?: number;
            connectionTimeoutMillis?: number;
            persistAudit?: boolean;
            enableRegistry?: boolean;
          } = {},
        ) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            options,
          );
          instances.push(instance);
          return instance;
        };
        const makeSessionService = (
          instance: Awaited<ReturnType<typeof createInstance>>,
        ) =>
          new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instance.database)),
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
            instance.registryService,
          );
        const assertBindingsMatch = async (
          instanceC: Awaited<ReturnType<typeof createInstance>>,
          driverId: string,
          bindingIds: string[],
          expectedName: string,
          expectedPhone: string,
        ) => {
          const sessionRepoC = new DriverDeviceSessionRepository(
            instanceC.database,
          );
          const sessionBindings =
            await sessionRepoC.findBindingsForDriver(driverId);
          const sessionStatuses = new Map(
            sessionBindings.map((b) => [b.bindingId, b.status]),
          );
          for (let i = 0; i < bindingIds.length - 1; i += 1) {
            expect(sessionStatuses.get(bindingIds[i]!)).toBe("revoked");
          }
          expect(
            sessionStatuses.get(bindingIds[bindingIds.length - 1]!),
          ).toBe("active");

          const persisted =
            await instanceC.profileRepository.findByDriverId(driverId);
          expect(persisted).not.toBeNull();
          expect(persisted?.name).toBe(expectedName);
          expect(persisted?.phone).toBe(expectedPhone);
          const persistedStatuses = new Map(
            (persisted?.deviceBindings ?? []).map((b) => [
              b.bindingId,
              b.status,
            ]),
          );
          for (let i = 0; i < bindingIds.length - 1; i += 1) {
            expect(persistedStatuses.get(bindingIds[i]!)).toBe("revoked");
          }
          expect(
            persistedStatuses.get(bindingIds[bindingIds.length - 1]!),
          ).toBe("active");

          const readViaApi = await instanceC.client.getDriverProfile();
          expect(readViaApi.name).toBe(expectedName);
          expect(readViaApi.phone).toBe(expectedPhone);
          const apiStatuses = new Map(
            readViaApi.deviceBindings.map((b) => [b.bindingId, b.status]),
          );
          for (let i = 0; i < bindingIds.length - 1; i += 1) {
            expect(apiStatuses.get(bindingIds[i]!)).toBe("revoked");
          }
          expect(apiStatuses.get(bindingIds[bindingIds.length - 1]!)).toBe(
            "active",
          );
        };

        try {
          // Part A: Deterministic signal immediately after B.profileRepository.upsert
          // returns [D0 revoked] (no pause on registration), triggering one GET outside tx.
          const partACases: Array<{
            label: string;
            maxPoolSize: number;
            crossInstanceGet: boolean;
          }> = [
            { label: "p2-same", maxPoolSize: 2, crossInstanceGet: false },
            { label: "p10-same", maxPoolSize: 10, crossInstanceGet: false },
            { label: "p1-same", maxPoolSize: 1, crossInstanceGet: false },
            { label: "p2-peer", maxPoolSize: 2, crossInstanceGet: true },
          ];
          for (const testCase of partACases) {
            const driverId = `drv-c060-r9-sig-${testCase.label}-${suffix}`;
            touchedDrivers.push(driverId);
            const instanceB = await spawn(driverId, `r9-sig-${testCase.label}-B`, {
              maxPoolSize: testCase.maxPoolSize,
              connectionTimeoutMillis: 3_000,
              persistAudit: true,
              enableRegistry: true,
            });
            const getCaller = testCase.crossInstanceGet
              ? await spawn(driverId, `r9-sig-${testCase.label}-peer`, {
                  maxPoolSize: 2,
                  connectionTimeoutMillis: 3_000,
                  persistAudit: true,
                })
              : instanceB;
            const failureSpy = vi.spyOn(
              instanceB.profileRepository,
              "reportPersistenceFailure",
            );

            await instanceB.client.createDriverMaster({
              driverId,
              name: "QA Initial",
              lifecycleStatus: "active",
              licensesValid: true,
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            });
            const sessionB = makeSessionService(instanceB);
            await sessionB.onModuleInit();
            const invite0 = await sessionB.issueRegistrationInvitation({
              driverId,
            });
            const reg0 = await sessionB.register({
              activationToken: invite0.activationToken,
              deviceId: `dev-r9-sig-${testCase.label}-0-${suffix}`,
              deviceLabel: "Device 0",
            });
            await instanceB.client.updateDriverProfile({
              name: "QA Confirmed",
              phone: "test-02",
            });
            await Promise.all([
              instanceB.client.getDriverProfile(),
              instanceB.client.getDriverProfile(),
            ]);
            const invite1 = await sessionB.issueRegistrationInvitation({
              driverId,
            });

            const originalUpsert = instanceB.profileRepository.upsert.bind(
              instanceB.profileRepository,
            );
            let signalResolved = false;
            let resolveRevokedPersisted!: () => void;
            const revokedPersisted = new Promise<void>((resolvePromise) => {
              resolveRevokedPersisted = resolvePromise;
            });
            instanceB.profileRepository.upsert = async (profile, patch) => {
              const result = await originalUpsert(profile, patch);
              if (
                !signalResolved &&
                result?.deviceBindings.some(
                  (b) => b.bindingId === reg0.bindingId && b.status === "revoked",
                )
              ) {
                signalResolved = true;
                resolveRevokedPersisted();
              }
              return result;
            };

            const getAfterRevokePromise = revokedPersisted.then(() =>
              getCaller.client.getDriverProfile(),
            );
            const registerPromise = sessionB.register({
              activationToken: invite1.activationToken,
              deviceId: `dev-r9-sig-${testCase.label}-1-${suffix}`,
              deviceLabel: "Device 1",
            });
            const [reg1, getDuringRebind] = await Promise.all([
              registerPromise,
              getAfterRevokePromise,
            ]);
            expect(signalResolved).toBe(true);
            expect(getDuringRebind.name).toBe("QA Confirmed");
            expect(getDuringRebind.phone).toBe("test-02");
            expect(failureSpy).not.toHaveBeenCalled();

            const instanceC = await spawn(driverId, `r9-sig-${testCase.label}-C`, {
              maxPoolSize: 1,
              persistAudit: true,
            });
            await assertBindingsMatch(
              instanceC,
              driverId,
              [reg0.bindingId, reg1.bindingId],
              "QA Confirmed",
              "test-02",
            );

            const patched = await instanceC.client.updateDriverProfile({
              name: "QA After Rebind",
            });
            expect(patched.name).toBe("QA After Rebind");
            expect(patched.phone).toBe("test-02");
            const patchedStatuses = new Map(
              patched.deviceBindings.map((b) => [b.bindingId, b.status]),
            );
            expect(patchedStatuses.get(reg0.bindingId)).toBe("revoked");
            expect(patchedStatuses.get(reg1.bindingId)).toBe("active");
            const auditId = patched.actionReceipt?.auditId;
            if (!auditId) {
              throw new Error(
                `Expected actionReceipt.auditId on post-rebind PATCH (${testCase.label})`,
              );
            }
            const audit = await readPersistedAuditLog(instanceC.client, auditId);
            expect(audit.oldValuesSummary?.deviceBindings).toEqual(
              audit.newValuesSummary?.deviceBindings,
            );
            const auditBindings = audit.newValuesSummary?.deviceBindings;
            if (!Array.isArray(auditBindings)) {
              throw new Error(
                `Expected array audit deviceBindings (${testCase.label})`,
              );
            }
            const auditStatuses = new Map(
              auditBindings.map((b) => {
                const entry = b as { bindingId?: string; status?: string };
                return [entry.bindingId, entry.status] as const;
              }),
            );
            expect(auditStatuses.get(reg0.bindingId)).toBe("revoked");
            expect(auditStatuses.get(reg1.bindingId)).toBe("active");
          }

          // Part B: Zero-interception continuous GET loop across 3 consecutive rebinds.
          const partBCases: Array<{
            label: string;
            maxPoolSize: number;
            concurrentGet: boolean;
          }> = [
            { label: "p2-get", maxPoolSize: 2, concurrentGet: true },
            { label: "p10-get", maxPoolSize: 10, concurrentGet: true },
            { label: "p1-get", maxPoolSize: 1, concurrentGet: true },
            { label: "p2-noget", maxPoolSize: 2, concurrentGet: false },
          ];
          for (const testCase of partBCases) {
            const driverId = `drv-c060-r9-storm-${testCase.label}-${suffix}`;
            touchedDrivers.push(driverId);
            const instanceB = await spawn(
              driverId,
              `r9-storm-${testCase.label}-B`,
              {
                maxPoolSize: testCase.maxPoolSize,
                connectionTimeoutMillis: 3_000,
                persistAudit: true,
                enableRegistry: true,
              },
            );
            const failureSpy = vi.spyOn(
              instanceB.profileRepository,
              "reportPersistenceFailure",
            );
            await instanceB.client.createDriverMaster({
              driverId,
              name: "QA Initial",
              lifecycleStatus: "active",
              licensesValid: true,
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            });
            const sessionB = makeSessionService(instanceB);
            await sessionB.onModuleInit();
            const invite0 = await sessionB.issueRegistrationInvitation({
              driverId,
            });
            const reg0 = await sessionB.register({
              activationToken: invite0.activationToken,
              deviceId: `dev-r9-storm-${testCase.label}-0-${suffix}`,
              deviceLabel: "Storm Device 0",
            });
            await instanceB.client.updateDriverProfile({
              name: "QA Confirmed",
              phone: "test-02",
            });
            await Promise.all([
              instanceB.client.getDriverProfile(),
              instanceB.client.getDriverProfile(),
            ]);

            const bindingIds = [reg0.bindingId];
            for (let round = 1; round <= 3; round += 1) {
              const inviteN = await sessionB.issueRegistrationInvitation({
                driverId,
              });
              let regDone = false;
              const regPromise = sessionB
                .register({
                  activationToken: inviteN.activationToken,
                  deviceId: `dev-r9-storm-${testCase.label}-${round}-${suffix}`,
                  deviceLabel: `Storm Device ${round}`,
                })
                .finally(() => {
                  regDone = true;
                });
              const getLoopPromise = testCase.concurrentGet
                ? (async () => {
                    let reads = 0;
                    while (!regDone && reads < 55) {
                      const profile = await instanceB.client.getDriverProfile();
                      expect(profile.name).toBe("QA Confirmed");
                      expect(profile.phone).toBe("test-02");
                      reads += 1;
                    }
                  })()
                : Promise.resolve();
              const [regN] = await Promise.all([regPromise, getLoopPromise]);
              bindingIds.push(regN.bindingId);
              expect(failureSpy).not.toHaveBeenCalled();

              const instanceC = await spawn(
                driverId,
                `r9-storm-${testCase.label}-C-${round}`,
                {
                  maxPoolSize: 1,
                  persistAudit: true,
                },
              );
              await assertBindingsMatch(
                instanceC,
                driverId,
                bindingIds,
                "QA Confirmed",
                "test-02",
              );
            }

            const finalC = await spawn(
              driverId,
              `r9-storm-${testCase.label}-final`,
              {
                maxPoolSize: 1,
                persistAudit: true,
              },
            );
            const finalPatched = await finalC.client.updateDriverProfile({
              name: "QA Storm Final",
            });
            expect(finalPatched.name).toBe("QA Storm Final");
            expect(finalPatched.phone).toBe("test-02");
            const finalStatuses = new Map(
              finalPatched.deviceBindings.map((b) => [b.bindingId, b.status]),
            );
            for (let i = 0; i < bindingIds.length - 1; i += 1) {
              expect(finalStatuses.get(bindingIds[i]!)).toBe("revoked");
            }
            expect(
              finalStatuses.get(bindingIds[bindingIds.length - 1]!),
            ).toBe("active");
          }
        } finally {
          try {
            if (instances[0] && touchedDrivers.length > 0) {
              await instances[0].database.query(
                "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
            }
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
            if (previousJwtSecret === undefined) {
              delete process.env.JWT_SECRET;
            } else {
              process.env.JWT_SECRET = previousJwtSecret;
            }
          }
        }
      },
      60_000,
    );

    it(
      "reads committed device bindings and profileUpdatedAt on sequential post-commit registry reads and master writes",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const spawn = async (
          driverId: string,
          label: string,
          options: {
            maxPoolSize?: number;
            connectionTimeoutMillis?: number;
            persistAudit?: boolean;
            enableRegistry?: boolean;
          } = {},
        ) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            options,
          );
          instances.push(instance);
          return instance;
        };
        const makeSessionService = (
          instance: Awaited<ReturnType<typeof createInstance>>,
        ) =>
          new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instance.database)),
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
            instance.registryService,
          );
        const expectBindingStatuses = (
          bindings: ReadonlyArray<{ bindingId: string; status: string }>,
          expected: ReadonlyArray<{ bindingId: string; status: string }>,
          label: string,
        ) => {
          expect(bindings, label).toHaveLength(expected.length);
          const actualMap = new Map(
            bindings.map((b) => [b.bindingId, b.status] as const),
          );
          for (const item of expected) {
            expect(actualMap.get(item.bindingId), `${label}:${item.bindingId}`).toBe(
              item.status,
            );
          }
        };
        const findAuditByRequestAndAction = async (
          instanceC: Awaited<ReturnType<typeof createInstance>>,
          requestId: string,
          actionName: string,
        ) => {
          const recentAudits = await new AuditLogRepository(
            instanceC.database,
          ).loadRecent(200);
          const entry = recentAudits.find(
            (row) =>
              row.requestId === requestId && row.actionName === actionName,
          );
          expect(
            entry,
            `Expected persisted audit ${actionName} for ${requestId}`,
          ).toBeDefined();
          if (!entry) {
            throw new Error(
              `Missing persisted audit ${actionName} for ${requestId}`,
            );
          }
          return entry;
        };

        try {
          const poolSizes = [1, 2, 10] as const;

          // Part A: Sequential rebind -> immediate updateDriverLicenses (no prior profile GET)
          // and listDrivers({ driverIds }) across max=1, 2, 10.
          for (const maxPoolSize of poolSizes) {
            const driverId = `drv-c060-r10-lic-p${maxPoolSize}-${suffix}`;
            touchedDrivers.push(driverId);
            const instanceB = await spawn(
              driverId,
              `r10-lic-p${maxPoolSize}-B`,
              {
                maxPoolSize,
                connectionTimeoutMillis: 3_000,
                persistAudit: true,
                enableRegistry: true,
              },
            );
            const failureSpy = vi.spyOn(
              instanceB.profileRepository,
              "reportPersistenceFailure",
            );
            await instanceB.client.createDriverMaster({
              driverId,
              name: "QA Initial",
              lifecycleStatus: "active",
              licensesValid: true,
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            });
            const sessionB = makeSessionService(instanceB);
            await sessionB.onModuleInit();

            const invite0 = await sessionB.issueRegistrationInvitation({
              driverId,
            });
            const reg0 = await sessionB.register({
              activationToken: invite0.activationToken,
              deviceId: `dev-r10-lic-p${maxPoolSize}-0-${suffix}`,
              deviceLabel: "Device 0",
            });
            await instanceB.client.updateDriverProfile({
              name: "QA Confirmed",
              phone: "test-02",
            });
            const invite1 = await sessionB.issueRegistrationInvitation({
              driverId,
            });
            const reg1 = await sessionB.register({
              activationToken: invite1.activationToken,
              deviceId: `dev-r10-lic-p${maxPoolSize}-1-${suffix}`,
              deviceLabel: "Device 1",
            });

            // Do NOT call GET /api/driver/profile before license renewal.
            const licenseReqId = `r10-lic-req-p${maxPoolSize}-${suffix}`;
            if (!instanceB.registryController) {
              throw new Error("Expected instanceB.registryController");
            }
            const renewed =
              await instanceB.registryController.updateDriverLicenses(
                driverId,
                { licenseExpiry: "2031-12-31T00:00:00.000Z" },
                licenseReqId,
              );

            const instanceC = await spawn(
              driverId,
              `r10-lic-p${maxPoolSize}-C`,
              {
                maxPoolSize: 1,
                connectionTimeoutMillis: 3_000,
                persistAudit: true,
                enableRegistry: true,
              },
            );
            const expectedBindings = [
              { bindingId: reg0.bindingId, status: "revoked" },
              { bindingId: reg1.bindingId, status: "active" },
            ];
            const sessionBindingsC = await new DriverDeviceSessionRepository(
              instanceC.database,
            ).findBindingsForDriver(driverId);
            expectBindingStatuses(
              sessionBindingsC,
              expectedBindings,
              `partA-p${maxPoolSize}-sessionBindingsC`,
            );
            const profileC = await instanceC.client.getDriverProfile();
            expect(profileC.name).toBe("QA Confirmed");
            expect(profileC.phone).toBe("test-02");
            expectBindingStatuses(
              profileC.deviceBindings,
              expectedBindings,
              `partA-p${maxPoolSize}-profileC`,
            );

            expectBindingStatuses(
              renewed.data.deviceBindings,
              expectedBindings,
              `partA-p${maxPoolSize}-renewedResponse`,
            );
            expect(renewed.data.profileUpdatedAt).toBe(profileC.updatedAt);

            if (!instanceC.registryRepository) {
              throw new Error("Expected instanceC.registryRepository");
            }
            const lockedC =
              await instanceC.registryRepository.lockDriver(driverId);
            expect(lockedC).not.toBeNull();
            if (!lockedC) {
              throw new Error("Expected lockedC driver master row");
            }
            expect(lockedC.licenseExpiry).toBe("2031-12-31T00:00:00.000Z");
            expect(lockedC.profileUpdatedAt).toBe(profileC.updatedAt);
            expectBindingStatuses(
              lockedC.deviceBindings,
              expectedBindings,
              `partA-p${maxPoolSize}-lockedC`,
            );

            const licenseAudit = await findAuditByRequestAndAction(
              instanceC,
              licenseReqId,
              "update_driver_licenses",
            );
            expect(licenseAudit.oldValuesSummary?.deviceBindingCount).toBe(2);
            expect(licenseAudit.newValuesSummary?.deviceBindingCount).toBe(2);

            const listB = await instanceB.client.listDrivers({
              driverIds: [driverId],
            });
            const rowB = listB.find((row) => row.driverId === driverId);
            expect(rowB).toBeDefined();
            if (!rowB) {
              throw new Error(`Missing driver ${driverId} in listB`);
            }
            expectBindingStatuses(
              rowB.deviceBindings,
              expectedBindings,
              `partA-p${maxPoolSize}-listB`,
            );
            expect(rowB.profileUpdatedAt).toBe(profileC.updatedAt);

            const listC = await instanceC.client.listDrivers({
              driverIds: [driverId],
            });
            const rowC = listC.find((row) => row.driverId === driverId);
            expect(rowC).toBeDefined();
            if (!rowC) {
              throw new Error(`Missing driver ${driverId} in listC`);
            }
            expectBindingStatuses(
              rowC.deviceBindings,
              expectedBindings,
              `partA-p${maxPoolSize}-listC`,
            );
            expect(rowC.profileUpdatedAt).toBe(profileC.updatedAt);
            expect(failureSpy).not.toHaveBeenCalled();
          }

          // Part B: First-time D0 -> immediate listDrivers() & listDrivers({ driverIds })
          // -> PATCH/GET -> rebind D1 -> immediate listDrivers() & listDrivers({ driverIds })
          // -> immediate updateDriverLifecycle({ lifecycleStatus: "active" })
          // + rolled-back transaction isolation control.
          for (const maxPoolSize of poolSizes) {
            const driverId = `drv-c060-r10-list-p${maxPoolSize}-${suffix}`;
            touchedDrivers.push(driverId);
            const instanceB = await spawn(
              driverId,
              `r10-list-p${maxPoolSize}-B`,
              {
                maxPoolSize,
                connectionTimeoutMillis: 3_000,
                persistAudit: true,
                enableRegistry: true,
              },
            );
            const failureSpy = vi.spyOn(
              instanceB.profileRepository,
              "reportPersistenceFailure",
            );
            await instanceB.client.createDriverMaster({
              driverId,
              name: "QA Initial",
              lifecycleStatus: "active",
              licensesValid: true,
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            });
            const sessionB = makeSessionService(instanceB);
            await sessionB.onModuleInit();

            const invite0 = await sessionB.issueRegistrationInvitation({
              driverId,
            });
            const reg0 = await sessionB.register({
              activationToken: invite0.activationToken,
              deviceId: `dev-r10-list-p${maxPoolSize}-0-${suffix}`,
              deviceLabel: "Device 0",
            });

            // Immediately after first-time D0 registration (no profile GET/PATCH).
            const persistedAfterD0 =
              await instanceB.profileRepository.findByDriverId(driverId);
            expect(persistedAfterD0).not.toBeNull();
            if (!persistedAfterD0) {
              throw new Error("Expected persisted profile after D0");
            }
            const d0Expected = [
              { bindingId: reg0.bindingId, status: "active" },
            ];
            const allAfterD0 = await instanceB.client.listDrivers();
            const allRowD0 = allAfterD0.find(
              (row) => row.driverId === driverId,
            );
            expect(allRowD0).toBeDefined();
            if (!allRowD0) {
              throw new Error(`Missing ${driverId} in allAfterD0`);
            }
            expectBindingStatuses(
              allRowD0.deviceBindings,
              d0Expected,
              `partB-p${maxPoolSize}-allAfterD0`,
            );
            expect(allRowD0.profileUpdatedAt).toBe(persistedAfterD0.updatedAt);

            const scopedAfterD0 = await instanceB.client.listDrivers({
              driverIds: [driverId],
            });
            const scopedRowD0 = scopedAfterD0.find(
              (row) => row.driverId === driverId,
            );
            expect(scopedRowD0).toBeDefined();
            if (!scopedRowD0) {
              throw new Error(`Missing ${driverId} in scopedAfterD0`);
            }
            expectBindingStatuses(
              scopedRowD0.deviceBindings,
              d0Expected,
              `partB-p${maxPoolSize}-scopedAfterD0`,
            );
            expect(scopedRowD0.profileUpdatedAt).toBe(
              persistedAfterD0.updatedAt,
            );

            await instanceB.client.updateDriverProfile({
              name: "QA Confirmed",
              phone: "test-02",
            });
            const profileBeforeRebind =
              await instanceB.client.getDriverProfile();
            const beforeRebindUpdatedAt = profileBeforeRebind.updatedAt;

            const invite1 = await sessionB.issueRegistrationInvitation({
              driverId,
            });
            const reg1 = await sessionB.register({
              activationToken: invite1.activationToken,
              deviceId: `dev-r10-list-p${maxPoolSize}-1-${suffix}`,
              deviceLabel: "Device 1",
            });

            // Immediately after D1 rebind (no profile GET).
            const persistedAfterD1 =
              await instanceB.profileRepository.findByDriverId(driverId);
            expect(persistedAfterD1).not.toBeNull();
            if (!persistedAfterD1) {
              throw new Error("Expected persisted profile after D1");
            }
            const d1Expected = [
              { bindingId: reg0.bindingId, status: "revoked" },
              { bindingId: reg1.bindingId, status: "active" },
            ];
            expect(persistedAfterD1.updatedAt).not.toBe(beforeRebindUpdatedAt);

            const allAfterD1 = await instanceB.client.listDrivers();
            const allRowD1 = allAfterD1.find(
              (row) => row.driverId === driverId,
            );
            expect(allRowD1).toBeDefined();
            if (!allRowD1) {
              throw new Error(`Missing ${driverId} in allAfterD1`);
            }
            expectBindingStatuses(
              allRowD1.deviceBindings,
              d1Expected,
              `partB-p${maxPoolSize}-allAfterD1`,
            );
            expect(allRowD1.profileUpdatedAt).toBe(persistedAfterD1.updatedAt);

            const scopedAfterD1 = await instanceB.client.listDrivers({
              driverIds: [driverId],
            });
            const scopedRowD1 = scopedAfterD1.find(
              (row) => row.driverId === driverId,
            );
            expect(scopedRowD1).toBeDefined();
            if (!scopedRowD1) {
              throw new Error(`Missing ${driverId} in scopedAfterD1`);
            }
            expectBindingStatuses(
              scopedRowD1.deviceBindings,
              d1Expected,
              `partB-p${maxPoolSize}-scopedAfterD1`,
            );
            expect(scopedRowD1.profileUpdatedAt).toBe(
              persistedAfterD1.updatedAt,
            );

            const lifecycleReqId = `r10-lc-req-p${maxPoolSize}-${suffix}`;
            if (!instanceB.registryController) {
              throw new Error("Expected instanceB.registryController");
            }
            const lifecycleResult =
              await instanceB.registryController.updateDriverLifecycle(
                driverId,
                { lifecycleStatus: "active" },
                lifecycleReqId,
              );
            expectBindingStatuses(
              lifecycleResult.data.deviceBindings,
              d1Expected,
              `partB-p${maxPoolSize}-lifecycleResult`,
            );
            expect(lifecycleResult.data.profileUpdatedAt).toBe(
              persistedAfterD1.updatedAt,
            );

            const instanceC = await spawn(
              driverId,
              `r10-list-p${maxPoolSize}-C`,
              {
                maxPoolSize: 1,
                connectionTimeoutMillis: 3_000,
                persistAudit: true,
                enableRegistry: true,
              },
            );
            if (!instanceC.registryRepository) {
              throw new Error("Expected instanceC.registryRepository");
            }
            const lockedC =
              await instanceC.registryRepository.lockDriver(driverId);
            expect(lockedC).not.toBeNull();
            if (!lockedC) {
              throw new Error("Expected lockedC row after lifecycle update");
            }
            expectBindingStatuses(
              lockedC.deviceBindings,
              d1Expected,
              `partB-p${maxPoolSize}-lockedC`,
            );
            expect(lockedC.profileUpdatedAt).toBe(persistedAfterD1.updatedAt);

            const lifecycleAudit = await findAuditByRequestAndAction(
              instanceC,
              lifecycleReqId,
              "update_driver_master_lifecycle",
            );
            expect(lifecycleAudit.oldValuesSummary?.deviceBindingCount).toBe(2);
            expect(lifecycleAudit.newValuesSummary?.deviceBindingCount).toBe(2);

            if (maxPoolSize === 2) {
              const rolledBackBindingId = `drvbind_r10_rollback_${suffix}`;
              await expect(
                instanceB.database.withTransaction(async () => {
                  await instanceB.profileService.prepareProfileAuthority(
                    driverId,
                  );
                  instanceB.profileService.recordDeviceBinding(driverId, {
                    bindingId: rolledBackBindingId,
                    deviceId: `dev-r10-rollback-${suffix}`,
                    deviceLabel: "Rolled Back Device",
                    status: "active",
                    issuedAt: "2026-12-29T12:00:00.000Z",
                    refreshedAt: "2026-12-29T12:00:00.000Z",
                    revokedAt: null,
                  });
                  await instanceB.database.query("SELECT 1");
                  throw new Error("synthetic rollback control");
                }),
              ).rejects.toThrow("synthetic rollback control");

              const allAfterRollback = await instanceB.client.listDrivers();
              const allRowRb = allAfterRollback.find(
                (row) => row.driverId === driverId,
              );
              expect(allRowRb).toBeDefined();
              if (!allRowRb) {
                throw new Error(`Missing ${driverId} in allAfterRollback`);
              }
              expectBindingStatuses(
                allRowRb.deviceBindings,
                d1Expected,
                "partB-rollback-allB",
              );

              const scopedAfterRollback = await instanceB.client.listDrivers({
                driverIds: [driverId],
              });
              const scopedRowRb = scopedAfterRollback.find(
                (row) => row.driverId === driverId,
              );
              expect(scopedRowRb).toBeDefined();
              if (!scopedRowRb) {
                throw new Error(`Missing ${driverId} in scopedAfterRollback`);
              }
              expectBindingStatuses(
                scopedRowRb.deviceBindings,
                d1Expected,
                "partB-rollback-scopedB",
              );

              const profileAfterRollbackB =
                await instanceB.client.getDriverProfile();
              expectBindingStatuses(
                profileAfterRollbackB.deviceBindings,
                d1Expected,
                "partB-rollback-profileB",
              );
              const profileAfterRollbackC =
                await instanceC.client.getDriverProfile();
              expectBindingStatuses(
                profileAfterRollbackC.deviceBindings,
                d1Expected,
                "partB-rollback-profileC",
              );
            }

            expect(failureSpy).not.toHaveBeenCalled();
          }
        } finally {
          try {
            if (instances[0] && touchedDrivers.length > 0) {
              await instances[0].database.query(
                "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
              await instances[0].database.query(
                "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
                [touchedDrivers],
              );
            }
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
            if (previousJwtSecret === undefined) {
              delete process.env.JWT_SECRET;
            } else {
              process.env.JWT_SECRET = previousJwtSecret;
            }
          }
        }
      },
      60_000,
    );

    it(
      "returns 409 DRIVER_ALREADY_EXISTS without unhandledRejection when createDriver races updateDriverLicenses or a held row lock",
      async () => {
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const pools: Array<{ end: () => Promise<void> }> = [];
        const unhandled: unknown[] = [];
        const handled: unknown[] = [];
        const onUnhandled = (reason: unknown) => {
          unhandled.push(reason);
        };
        const onHandled = (promise: Promise<unknown>) => {
          handled.push(promise);
        };

        const spawnRegistry = async (maxPoolSize: number) => {
          const pool = new Pool({
            connectionString: isolatedDatabaseUrl!,
            connectionTimeoutMillis: 5_000,
            statement_timeout: 10_000,
            max: maxPoolSize,
          });
          pools.push(pool);
          const database = new DatabaseService(pool);
          const audit = new AuditNotificationService();
          const profileRepository = new DriverProfileRepository(database);
          const profileService = new DriverProfileService(
            audit,
            profileRepository,
          );
          const registryRepository = new RegulatoryRegistryRepository(database);
          const failureSpy = vi.spyOn(
            registryRepository,
            "reportPersistenceFailure",
          );
          const registryService = new RegulatoryRegistryService(
            new OpsDispatchEventsService(new EventEmitter2() as never),
            audit,
            profileService,
            registryRepository,
          );
          await profileService.onModuleInit();
          await registryService.onModuleInit();
          const controller = new RegulatoryRegistryController(registryService);
          return {
            pool,
            database,
            audit,
            profileRepository,
            profileService,
            registryRepository,
            registryService,
            controller,
            failureSpy,
          };
        };

        process.on("unhandledRejection", onUnhandled);
        process.on("rejectionHandled", onHandled);
        try {
          // Part A: Concurrent updateDriverLicenses + duplicate createDriver across max=1, 2, 10
          // plus sequential control.
          for (const maxPoolSize of [1, 2, 10] as const) {
            const ctx = await spawnRegistry(maxPoolSize);
            const driverId = `drv-c060-r11-conc-p${maxPoolSize}-${suffix}`;
            touchedDrivers.push(driverId);
            const cmd = {
              driverId,
              name: "QA Initial",
              lifecycleStatus: "active" as const,
              licensesValid: true,
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            };
            await ctx.controller.createDriver(cmd, `r11-init-${driverId}`);
            await ctx.profileService.updateProfile(driverId, {
              name: "QA Confirmed",
            });

            const reqFirst = `r11-first-p${maxPoolSize}-${suffix}`;
            const reqDup = `r11-dup-p${maxPoolSize}-${suffix}`;
            const [renewalResult, duplicateResult] = await Promise.allSettled([
              ctx.controller.updateDriverLicenses(
                driverId,
                { licenseExpiry: "2031-12-31T00:00:00.000Z" },
                reqFirst,
              ),
              ctx.controller.createDriver(cmd, reqDup),
            ]);
            await new Promise((resolvePromise) =>
              setTimeout(resolvePromise, 20),
            );

            expect(unhandled, `partA-unhandled-p${maxPoolSize}`).toEqual([]);
            expect(handled, `partA-handled-p${maxPoolSize}`).toEqual([]);
            expect(renewalResult.status).toBe("fulfilled");
            if (renewalResult.status === "fulfilled") {
              expect(renewalResult.value.data.licenseExpiry).toBe(
                "2031-12-31T00:00:00.000Z",
              );
            }
            expect(duplicateResult.status).toBe("rejected");
            if (duplicateResult.status === "rejected") {
              expect(duplicateResult.reason).toBeInstanceOf(ApiRequestError);
              const error = duplicateResult.reason as ApiRequestError;
              expect(error.getStatus()).toBe(409);
              expect(error.code).toBe("DRIVER_ALREADY_EXISTS");
            }

            const persistedProfile =
              await ctx.profileRepository.findByDriverId(driverId);
            expect(persistedProfile?.name).toBe("QA Confirmed");
            expect(
              (await ctx.profileService.readProfile(driverId)).name,
            ).toBe("QA Confirmed");
            const persistedDriver =
              await ctx.registryRepository.lockDriver(driverId);
            expect(persistedDriver?.licenseExpiry).toBe(
              "2031-12-31T00:00:00.000Z",
            );
            expect(persistedDriver?.profileUpdatedAt).toBe(
              persistedProfile?.updatedAt,
            );

            const auditLogs = ctx.audit.getAuditLogsSnapshot();
            expect(
              auditLogs.filter(
                (entry) =>
                  entry.resourceId === driverId &&
                  entry.actionName === "create_driver_master",
              ),
            ).toHaveLength(1);
            expect(
              auditLogs.filter(
                (entry) =>
                  entry.resourceId === driverId &&
                  entry.actionName === "update_driver_licenses",
              ),
            ).toHaveLength(1);
            expect(
              auditLogs.filter((entry) => entry.requestId === reqDup),
            ).toHaveLength(0);
            expect(ctx.failureSpy).not.toHaveBeenCalled();

            // Sequential control
            const seqDupReq = `r11-seq-dup-p${maxPoolSize}-${suffix}`;
            await ctx.controller.updateDriverLicenses(
              driverId,
              { licenseExpiry: "2032-12-31T00:00:00.000Z" },
              `r11-seq-renew-p${maxPoolSize}-${suffix}`,
            );
            let seqErr: unknown;
            try {
              await ctx.controller.createDriver(cmd, seqDupReq);
            } catch (error) {
              seqErr = error;
            }
            await new Promise((resolvePromise) =>
              setTimeout(resolvePromise, 20),
            );
            expect(seqErr).toBeInstanceOf(ApiRequestError);
            expect((seqErr as ApiRequestError).getStatus()).toBe(409);
            expect((seqErr as ApiRequestError).code).toBe(
              "DRIVER_ALREADY_EXISTS",
            );
            expect(unhandled, `partA-seq-unhandled-p${maxPoolSize}`).toEqual(
              [],
            );
            expect(handled, `partA-seq-handled-p${maxPoolSize}`).toEqual([]);
          }

          // Part B: External SELECT ... FOR UPDATE lock hold (150ms) across max=2, 10.
          for (const maxPoolSize of [2, 10] as const) {
            const ctx = await spawnRegistry(maxPoolSize);
            const lockPool = new Pool({
              connectionString: isolatedDatabaseUrl!,
              connectionTimeoutMillis: 5_000,
              statement_timeout: 10_000,
              max: 1,
            });
            pools.push(lockPool);
            const lockClient = await lockPool.connect();
            const driverId = `drv-c060-r11-lock-p${maxPoolSize}-${suffix}`;
            touchedDrivers.push(driverId);
            const cmd = {
              driverId,
              name: "QA Initial",
              lifecycleStatus: "active" as const,
              licensesValid: true,
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            };
            await ctx.controller.createDriver(cmd, `r11-lock-init-${driverId}`);
            await ctx.profileService.updateProfile(driverId, {
              name: "QA Confirmed",
            });

            const reqDup = `r11-lock-dup-p${maxPoolSize}-${suffix}`;
            try {
              await lockClient.query("BEGIN");
              await lockClient.query(
                "SELECT record FROM reg.phase1_registry_drivers WHERE driver_id = $1 FOR UPDATE",
                [driverId],
              );
              const renewPromise = ctx.controller.updateDriverLicenses(
                driverId,
                { licenseExpiry: "2031-12-31T00:00:00.000Z" },
                `r11-lock-first-p${maxPoolSize}-${suffix}`,
              );
              await new Promise((resolvePromise) =>
                setTimeout(resolvePromise, 50),
              );
              const dupPromise = ctx.controller.createDriver(cmd, reqDup);
              const settledPromise = Promise.allSettled([
                renewPromise,
                dupPromise,
              ]);
              await new Promise((resolvePromise) =>
                setTimeout(resolvePromise, 150),
              );
              await lockClient.query("COMMIT");

              const [renewalResult, duplicateResult] = await settledPromise;
              await new Promise((resolvePromise) =>
                setTimeout(resolvePromise, 20),
              );

              expect(unhandled, `partB-unhandled-p${maxPoolSize}`).toEqual([]);
              expect(handled, `partB-handled-p${maxPoolSize}`).toEqual([]);
              expect(renewalResult.status).toBe("fulfilled");
              if (renewalResult.status === "fulfilled") {
                expect(renewalResult.value.data.licenseExpiry).toBe(
                  "2031-12-31T00:00:00.000Z",
                );
              }
              expect(duplicateResult.status).toBe("rejected");
              if (duplicateResult.status === "rejected") {
                expect(duplicateResult.reason).toBeInstanceOf(ApiRequestError);
                const error = duplicateResult.reason as ApiRequestError;
                expect(error.getStatus()).toBe(409);
                expect(error.code).toBe("DRIVER_ALREADY_EXISTS");
              }

              const persistedProfile =
                await ctx.profileRepository.findByDriverId(driverId);
              expect(persistedProfile?.name).toBe("QA Confirmed");
              expect(
                (await ctx.profileService.readProfile(driverId)).name,
              ).toBe("QA Confirmed");
              expect(
                ctx.audit
                  .getAuditLogsSnapshot()
                  .filter((entry) => entry.requestId === reqDup),
              ).toHaveLength(0);
              expect(ctx.failureSpy).not.toHaveBeenCalled();
            } finally {
              try {
                await lockClient.query("ROLLBACK");
              } catch {
                // Ignore if already committed.
              }
              lockClient.release();
            }
          }

          // Part C: Concurrent brand-new duplicate createDriver race on max=1, 2 (single winner, atomic rollback).
          for (const maxPoolSize of [1, 2] as const) {
            const ctx = await spawnRegistry(maxPoolSize);
            const driverId = `drv-c060-r11-race-p${maxPoolSize}-${suffix}`;
            touchedDrivers.push(driverId);
            const cmd = {
              driverId,
              name: "QA Race Initial",
              lifecycleStatus: "active" as const,
              licensesValid: true,
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            };
            const results = await Promise.allSettled([
              ctx.controller.createDriver(
                cmd,
                `r11-race-a-p${maxPoolSize}-${suffix}`,
              ),
              ctx.controller.createDriver(
                cmd,
                `r11-race-b-p${maxPoolSize}-${suffix}`,
              ),
            ]);
            await new Promise((resolvePromise) =>
              setTimeout(resolvePromise, 20),
            );

            expect(unhandled, `partC-unhandled-p${maxPoolSize}`).toEqual([]);
            expect(handled, `partC-handled-p${maxPoolSize}`).toEqual([]);

            const winners = results.filter((r) => r.status === "fulfilled");
            const losers = results.filter((r) => r.status === "rejected");
            expect(winners).toHaveLength(1);
            expect(losers).toHaveLength(1);
            const loser = losers[0];
            expect(loser).toBeDefined();
            if (!loser) {
              throw new Error("Expected one rejected duplicate createDriver");
            }
            expect(loser.reason).toBeInstanceOf(ApiRequestError);
            expect((loser.reason as ApiRequestError).getStatus()).toBe(409);
            expect((loser.reason as ApiRequestError).code).toBe(
              "DRIVER_ALREADY_EXISTS",
            );

            const masterCount = await ctx.database.query<{ cnt: string }>(
              "SELECT COUNT(*)::text AS cnt FROM reg.phase1_registry_drivers WHERE driver_id = $1",
              [driverId],
            );
            const profileCount = await ctx.database.query<{ cnt: string }>(
              "SELECT COUNT(*)::text AS cnt FROM ops.phase1_driver_profiles WHERE driver_id = $1",
              [driverId],
            );
            expect(masterCount.rows[0]?.cnt).toBe("1");
            expect(profileCount.rows[0]?.cnt).toBe("1");

            const auditLogs = ctx.audit.getAuditLogsSnapshot();
            expect(
              auditLogs.filter(
                (entry) =>
                  entry.resourceId === driverId &&
                  entry.actionName === "create_driver_master",
              ),
            ).toHaveLength(1);
            expect(
              auditLogs.filter(
                (entry) =>
                  entry.resourceId === driverId &&
                  entry.actionName === "create_driver_profile_admin",
              ),
            ).toHaveLength(1);
            expect(ctx.failureSpy).not.toHaveBeenCalled();
          }
        } finally {
          process.off("unhandledRejection", onUnhandled);
          process.off("rejectionHandled", onHandled);
          if (touchedDrivers.length > 0 && pools[0]) {
            const cleanupDb = new DatabaseService(pools[0] as never);
            await cleanupDb.query(
              "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await cleanupDb.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
          }
          for (const pool of pools) {
            await pool.end();
          }
        }
      },
      60_000,
    );

    it(
      "completes concurrent device rebinding and driver master writes without single-pool deadlock while preserving in-tx DB checks and rollback isolation",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];
        const extraClosers: Array<() => Promise<void>> = [];
        const unhandled: unknown[] = [];
        const handled: unknown[] = [];
        const onUnhandled = (reason: unknown) => {
          unhandled.push(reason);
        };
        const onHandled = (promise: Promise<unknown>) => {
          handled.push(promise);
        };

        const spawn = async (
          driverId: string,
          label: string,
          options: {
            maxPoolSize?: number;
            connectionTimeoutMillis?: number;
            persistAudit?: boolean;
            enableRegistry?: boolean;
          } = {},
        ) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            driverId,
            label,
            options,
          );
          instances.push(instance);
          return instance;
        };

        const makeSessionService = (
          database: DatabaseService,
          profileService: DriverProfileService,
          registryService: RegulatoryRegistryService,
        ) =>
          new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(database)),
            profileService,
            new DriverDeviceSessionRepository(database),
            registryService,
          );

        const makeCmd = (driverId: string) => ({
          driverId,
          name: "QA Initial",
          lifecycleStatus: "active" as const,
          licensesValid: true,
          licenseExpiry: "2030-12-31T00:00:00.000Z",
          professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
          taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
        });

        const expectBindingStatuses = (
          bindings: ReadonlyArray<{ bindingId: string; status: string }>,
          expected: ReadonlyArray<{ bindingId: string; status: string }>,
          label: string,
        ) => {
          expect(bindings, label).toHaveLength(expected.length);
          const actualMap = new Map(
            bindings.map((b) => [b.bindingId, b.status] as const),
          );
          for (const item of expected) {
            expect(
              actualMap.get(item.bindingId),
              `${label}:${item.bindingId}`,
            ).toBe(item.status);
          }
        };

        const runMasterWrite = (
          ctrl: RegulatoryRegistryController,
          kind: "createDup" | "licenses" | "lifecycle" | "buckets",
          cmd: ReturnType<typeof makeCmd>,
          dupReqId: string,
        ) => {
          if (kind === "createDup") {
            return ctrl.createDriver(cmd, dupReqId);
          }
          if (kind === "licenses") {
            return ctrl.updateDriverLicenses(cmd.driverId, {
              licenseExpiry: "2031-12-31T00:00:00.000Z",
            });
          }
          if (kind === "lifecycle") {
            return ctrl.updateDriverLifecycle(cmd.driverId, {
              lifecycleStatus: "active",
            });
          }
          return ctrl.updateDriverServiceBuckets(cmd.driverId, {
            supportedServiceBuckets: ["standard_taxi"],
          });
        };

        const seedRebindableDriver = async (
          driverId: string,
          label: string,
          opts: { maxPoolSize: number; connectionTimeoutMillis: number },
        ) => {
          touchedDrivers.push(driverId);
          const instance = await spawn(driverId, label, {
            maxPoolSize: opts.maxPoolSize,
            connectionTimeoutMillis: opts.connectionTimeoutMillis,
            persistAudit: true,
            enableRegistry: true,
          });
          if (!instance.registryController || !instance.registryService || !instance.registryRepository) {
            throw new Error(`Expected registry enabled for ${label}`);
          }
          const failureSpy = vi.spyOn(
            instance.profileRepository,
            "reportPersistenceFailure",
          );
          const cmd = makeCmd(driverId);
          await instance.registryController.createDriver(cmd, `init-${driverId}`);
          const session = makeSessionService(
            instance.database,
            instance.profileService,
            instance.registryService,
          );
          await session.onModuleInit();
          const invite0 = await session.issueRegistrationInvitation({ driverId });
          const reg0 = await session.register({
            activationToken: invite0.activationToken,
            deviceId: `dev0-${driverId}`,
            deviceLabel: "Device 0",
          });
          await instance.profileService.updateProfile(driverId, {
            name: "QA Confirmed",
            phone: "test-02",
          });
          const invite1 = await session.issueRegistrationInvitation({ driverId });
          return { instance, session, cmd, reg0, invite1, failureSpy };
        };

        const writeKinds = [
          "createDup",
          "licenses",
          "lifecycle",
          "buckets",
        ] as const;

        process.on("unhandledRejection", onUnhandled);
        process.on("rejectionHandled", onHandled);
        try {
          // Part A & C: Forward [register, write] and Reverse [write, register]
          // across max=1 (2000ms connect timeout) and max=2.
          for (const order of ["forward", "reverse"] as const) {
            for (const maxPoolSize of [1, 2] as const) {
              for (const kind of writeKinds) {
                const tag = `${order}-${kind}-p${maxPoolSize}`;
                const driverId = `drv-c060-r12-${tag}-${suffix}`;
                const seeded = await seedRebindableDriver(driverId, tag, {
                  maxPoolSize,
                  connectionTimeoutMillis: 2_000,
                });
                const ctrl = seeded.instance.registryController!;
                const dupReqId = `r12-dup-${tag}-${suffix}`;
                const regFn = () =>
                  seeded.session.register({
                    activationToken: seeded.invite1.activationToken,
                    deviceId: `dev1-${driverId}`,
                    deviceLabel: "Device 1",
                  });
                const writeFn = () =>
                  runMasterWrite(ctrl, kind, seeded.cmd, dupReqId);

                const settled =
                  order === "forward"
                    ? await Promise.allSettled([regFn(), writeFn()])
                    : await Promise.allSettled([writeFn(), regFn()]);
                const regResult = order === "forward" ? settled[0] : settled[1];
                const writeResult =
                  order === "forward" ? settled[1] : settled[0];

                expect(regResult.status, `${tag}:regStatus`).toBe("fulfilled");
                if (regResult.status !== "fulfilled") {
                  throw new Error(`${tag} register failed`);
                }
                const reg1 = regResult.value as Awaited<
                  ReturnType<DriverDeviceSessionService["register"]>
                >;

                if (kind === "createDup") {
                  expect(writeResult.status, `${tag}:dupStatus`).toBe(
                    "rejected",
                  );
                  if (writeResult.status === "rejected") {
                    expect(writeResult.reason).toBeInstanceOf(ApiRequestError);
                    const error = writeResult.reason as ApiRequestError;
                    expect(error.getStatus()).toBe(409);
                    expect(error.code).toBe("DRIVER_ALREADY_EXISTS");
                  }
                  const dupAudits = seeded.instance.audit
                    .getAuditLogsSnapshot()
                    .filter((entry) => entry.requestId === dupReqId);
                  expect(dupAudits, `${tag}:dupAudits`).toHaveLength(0);
                } else {
                  expect(writeResult.status, `${tag}:writeStatus`).toBe(
                    "fulfilled",
                  );
                }

                const expectedBindings = [
                  { bindingId: seeded.reg0.bindingId, status: "revoked" },
                  { bindingId: reg1.bindingId, status: "active" },
                ];
                const persistedProfile =
                  await seeded.instance.profileRepository.findByDriverId(
                    driverId,
                  );
                expect(persistedProfile?.name, `${tag}:name`).toBe(
                  "QA Confirmed",
                );
                expect(persistedProfile?.phone, `${tag}:phone`).toBe("test-02");
                if (!persistedProfile) {
                  throw new Error(`${tag}: expected persisted profile`);
                }
                expectBindingStatuses(
                  persistedProfile.deviceBindings,
                  expectedBindings,
                  `${tag}:profileBindings`,
                );
                const iamBindings = await new DriverDeviceSessionRepository(
                  seeded.instance.database,
                ).findBindingsForDriver(driverId);
                expectBindingStatuses(
                  iamBindings,
                  expectedBindings,
                  `${tag}:iamBindings`,
                );

                // Immediate post-rebind direct registry read & master write without prior profile GET.
                const listed = await seeded.instance.client.listDrivers({
                  driverIds: [driverId],
                });
                const listedRow = listed.find(
                  (row) => row.driverId === driverId,
                );
                expect(listedRow, `${tag}:listedRow`).toBeDefined();
                if (listedRow) {
                  expectBindingStatuses(
                    listedRow.deviceBindings,
                    expectedBindings,
                    `${tag}:listedBindings`,
                  );
                  expect(listedRow.profileUpdatedAt).toBe(
                    persistedProfile.updatedAt,
                  );
                }

                if (kind === "licenses") {
                  const locked =
                    await seeded.instance.registryRepository!.lockDriver(
                      driverId,
                    );
                  expect(locked?.licenseExpiry, `${tag}:licenseExpiry`).toBe(
                    "2031-12-31T00:00:00.000Z",
                  );
                } else if (kind === "lifecycle") {
                  const locked =
                    await seeded.instance.registryRepository!.lockDriver(
                      driverId,
                    );
                  expect(
                    locked?.lifecycleStatus,
                    `${tag}:lifecycleStatus`,
                  ).toBe("active");
                } else if (kind === "buckets") {
                  const locked =
                    await seeded.instance.registryRepository!.lockDriver(
                      driverId,
                    );
                  expect(
                    locked?.supportedServiceBuckets,
                    `${tag}:buckets`,
                  ).toEqual(["standard_taxi"]);
                }

                const directWrite =
                  kind === "buckets"
                    ? await ctrl.updateDriverLicenses(driverId, {
                        licenseExpiry: "2032-12-31T00:00:00.000Z",
                      })
                    : await ctrl.updateDriverServiceBuckets(driverId, {
                        supportedServiceBuckets: ["standard_taxi"],
                      });
                expectBindingStatuses(
                  directWrite.data.deviceBindings,
                  expectedBindings,
                  `${tag}:directWriteBindings`,
                );
                expect(directWrite.data.profileUpdatedAt).toBe(
                  persistedProfile.updatedAt,
                );
                expect(seeded.failureSpy).not.toHaveBeenCalled();
              }
            }
          }

          // Part B: Direct new DatabaseService() with DATABASE_POOL_MAX=1 and no connectionTimeoutMillis.
          const directDriverId = `drv-c060-r12-direct-env-${suffix}`;
          touchedDrivers.push(directDriverId);
          const prevDbUrl = process.env.DATABASE_URL;
          const prevPoolMax = process.env.DATABASE_POOL_MAX;
          let directDb: DatabaseService;
          try {
            process.env.DATABASE_URL = isolatedDatabaseUrl!;
            process.env.DATABASE_POOL_MAX = "1";
            directDb = new DatabaseService();
          } finally {
            if (prevDbUrl === undefined) {
              delete process.env.DATABASE_URL;
            } else {
              process.env.DATABASE_URL = prevDbUrl;
            }
            if (prevPoolMax === undefined) {
              delete process.env.DATABASE_POOL_MAX;
            } else {
              process.env.DATABASE_POOL_MAX = prevPoolMax;
            }
          }
          extraClosers.push(() => directDb.onModuleDestroy());
          const directAudit = new AuditNotificationService(
            new AuditLogRepository(directDb),
          );
          await directAudit.onModuleInit();
          const directProfileRepo = new DriverProfileRepository(directDb);
          const directProfileSvc = new DriverProfileService(
            directAudit,
            directProfileRepo,
          );
          await directProfileSvc.onModuleInit();
          const directRegistryRepo = new RegulatoryRegistryRepository(directDb);
          const directRegistrySvc = new RegulatoryRegistryService(
            new OpsDispatchEventsService(new EventEmitter2() as never),
            directAudit,
            directProfileSvc,
            directRegistryRepo,
          );
          await directRegistrySvc.onModuleInit();
          const directCtrl = new RegulatoryRegistryController(
            directRegistrySvc,
          );
          const directSession = makeSessionService(
            directDb,
            directProfileSvc,
            directRegistrySvc,
          );
          await directSession.onModuleInit();
          const directCmd = makeCmd(directDriverId);
          await directCtrl.createDriver(directCmd, `init-${directDriverId}`);
          const dInv0 = await directSession.issueRegistrationInvitation({
            driverId: directDriverId,
          });
          const dReg0 = await directSession.register({
            activationToken: dInv0.activationToken,
            deviceId: `dev0-${directDriverId}`,
            deviceLabel: "D0",
          });
          await directProfileSvc.updateProfile(directDriverId, {
            name: "QA Confirmed",
            phone: "test-02",
          });
          const dInv1 = await directSession.issueRegistrationInvitation({
            driverId: directDriverId,
          });
          const directPair = Promise.allSettled([
            directSession.register({
              activationToken: dInv1.activationToken,
              deviceId: `dev1-${directDriverId}`,
              deviceLabel: "D1",
            }),
            directCtrl.createDriver(directCmd, `dup-${directDriverId}`),
          ]);
          const directOutcome = await Promise.race([
            directPair,
            new Promise<"timeout">((resolveTimeout) => {
              setTimeout(() => resolveTimeout("timeout"), 5_000);
            }),
          ]);
          expect(directOutcome).not.toBe("timeout");
          if (directOutcome === "timeout") {
            throw new Error("direct new DatabaseService() deadlocked");
          }
          const [directReg, directDup] = directOutcome;
          expect(directReg.status).toBe("fulfilled");
          expect(directDup.status).toBe("rejected");
          if (directDup.status === "rejected") {
            expect(directDup.reason).toBeInstanceOf(ApiRequestError);
            expect((directDup.reason as ApiRequestError).getStatus()).toBe(409);
            expect((directDup.reason as ApiRequestError).code).toBe(
              "DRIVER_ALREADY_EXISTS",
            );
          }
          if (directReg.status === "fulfilled") {
            const directProfile =
              await directProfileRepo.findByDriverId(directDriverId);
            expect(directProfile?.name).toBe("QA Confirmed");
            expect(directProfile?.phone).toBe("test-02");
            expectBindingStatuses(
              directProfile?.deviceBindings ?? [],
              [
                { bindingId: dReg0.bindingId, status: "revoked" },
                { bindingId: directReg.value.bindingId, status: "active" },
              ],
              "direct-env-max1",
            );
          }

          // Part D: Sequential control (max=1) + post-rebind direct read/write and audit 2/2.
          const seqDriverId = `drv-c060-r12-seq-${suffix}`;
          const seqSeeded = await seedRebindableDriver(seqDriverId, "seq", {
            maxPoolSize: 1,
            connectionTimeoutMillis: 2_000,
          });
          const seqReg1 = await seqSeeded.session.register({
            activationToken: seqSeeded.invite1.activationToken,
            deviceId: `dev1-${seqDriverId}`,
            deviceLabel: "Device 1",
          });
          let seqDupErr: unknown;
          try {
            await seqSeeded.instance.registryController!.createDriver(
              seqSeeded.cmd,
              `seq-dup-${suffix}`,
            );
          } catch (error) {
            seqDupErr = error;
          }
          expect(seqDupErr).toBeInstanceOf(ApiRequestError);
          expect((seqDupErr as ApiRequestError).getStatus()).toBe(409);
          expect((seqDupErr as ApiRequestError).code).toBe(
            "DRIVER_ALREADY_EXISTS",
          );
          const seqExpected = [
            { bindingId: seqSeeded.reg0.bindingId, status: "revoked" },
            { bindingId: seqReg1.bindingId, status: "active" },
          ];
          const seqPersistedProfile =
            await seqSeeded.instance.profileRepository.findByDriverId(
              seqDriverId,
            );
          if (!seqPersistedProfile) {
            throw new Error("Expected seqPersistedProfile");
          }
          const seqAll = await seqSeeded.instance.client.listDrivers();
          const seqAllRow = seqAll.find((r) => r.driverId === seqDriverId);
          expect(seqAllRow).toBeDefined();
          if (seqAllRow) {
            expectBindingStatuses(
              seqAllRow.deviceBindings,
              seqExpected,
              "seq:listAll",
            );
            expect(seqAllRow.profileUpdatedAt).toBe(
              seqPersistedProfile.updatedAt,
            );
          }
          const seqScoped = await seqSeeded.instance.client.listDrivers({
            driverIds: [seqDriverId],
          });
          const seqScopedRow = seqScoped.find(
            (r) => r.driverId === seqDriverId,
          );
          expect(seqScopedRow).toBeDefined();
          if (seqScopedRow) {
            expectBindingStatuses(
              seqScopedRow.deviceBindings,
              seqExpected,
              "seq:listScoped",
            );
          }
          const seqLicReq = `r12-seq-lic-${suffix}`;
          const seqRenewed =
            await seqSeeded.instance.registryController!.updateDriverLicenses(
              seqDriverId,
              { licenseExpiry: "2033-12-31T00:00:00.000Z" },
              seqLicReq,
            );
          expect(seqRenewed.data.licenseExpiry).toBe(
            "2033-12-31T00:00:00.000Z",
          );
          expectBindingStatuses(
            seqRenewed.data.deviceBindings,
            seqExpected,
            "seq:renewed",
          );
          const seqAudit = (
            await new AuditLogRepository(seqSeeded.instance.database).loadRecent(
              200,
            )
          ).find(
            (row) =>
              row.requestId === seqLicReq &&
              row.actionName === "update_driver_licenses",
          );
          expect(seqAudit?.oldValuesSummary?.deviceBindingCount).toBe(2);
          expect(seqAudit?.newValuesSummary?.deviceBindingCount).toBe(2);

          // Part E (a): In-transaction DB verification sees external suspension despite warm active cache.
          const suspDriverId = `drv-c060-r12-susp-${suffix}`;
          const suspSeeded = await seedRebindableDriver(suspDriverId, "susp", {
            maxPoolSize: 1,
            connectionTimeoutMillis: 2_000,
          });
          const externalPool = new Pool({
            connectionString: isolatedDatabaseUrl!,
            max: 1,
            connectionTimeoutMillis: 2_000,
          });
          extraClosers.push(() => externalPool.end());
          await externalPool.query(
            "UPDATE reg.phase1_registry_drivers SET record = jsonb_set(record, '{lifecycleStatus}', '\"suspended\"'::jsonb) WHERE driver_id = $1",
            [suspDriverId],
          );
          let suspErr: unknown;
          try {
            await suspSeeded.session.register({
              activationToken: suspSeeded.invite1.activationToken,
              deviceId: `dev1-${suspDriverId}`,
              deviceLabel: "Suspended Attempt",
            });
          } catch (error) {
            suspErr = error;
          }
          expect(suspErr).toBeInstanceOf(ApiRequestError);
          expect((suspErr as ApiRequestError).getStatus()).toBe(403);
          expect((suspErr as ApiRequestError).code).toBe(
            "DRIVER_AUTH_SUSPENDED",
          );
          const suspBindings = await new DriverDeviceSessionRepository(
            suspSeeded.instance.database,
          ).findBindingsForDriver(suspDriverId);
          expectBindingStatuses(
            suspBindings,
            [{ bindingId: suspSeeded.reg0.bindingId, status: "active" }],
            "susp:d0RemainsActive",
          );
          const suspInvite = await new DriverDeviceSessionRepository(
            suspSeeded.instance.database,
          ).findOnboardingInvitation({
            invitationId: suspSeeded.invite1.invitation.invitationId,
          });
          expect(suspInvite?.status).toBe("pending");

          // Part E (b): Rolled-back transaction does not pollute shared driver cache.
          const rbDriverId = `drv-c060-r12-rb-${suffix}`;
          const rbSeeded = await seedRebindableDriver(rbDriverId, "rb", {
            maxPoolSize: 1,
            connectionTimeoutMillis: 2_000,
          });
          const rollbackSentinel = new Error("intentional-r12-rollback");
          await expect(
            rbSeeded.instance.database.withTransaction(async (client) => {
              await client.query(
                "UPDATE reg.phase1_registry_drivers SET record = jsonb_set(record, '{lifecycleStatus}', '\"suspended\"'::jsonb) WHERE driver_id = $1",
                [rbDriverId],
              );
              await rbSeeded.instance.registryService!.prepareDriverAuthority(
                rbDriverId,
              );
              expect(() =>
                rbSeeded.instance.registryService!.assertDriverAuthEligible(
                  rbDriverId,
                ),
              ).toThrowError(
                expect.objectContaining({ code: "DRIVER_AUTH_SUSPENDED" }),
              );
              throw rollbackSentinel;
            }),
          ).rejects.toBe(rollbackSentinel);

          // Immediately after rollback (no new prepareDriverAuthority), shared cache stays active.
          expect(() =>
            rbSeeded.instance.registryService!.assertDriverAuthEligible(
              rbDriverId,
            ),
          ).not.toThrow();
          const rbCached = rbSeeded.instance.registryService!
            .listDrivers()
            .find((d) => d.driverId === rbDriverId);
          expect(rbCached?.lifecycleStatus).toBe("active");
          const rbReg1 = await rbSeeded.session.register({
            activationToken: rbSeeded.invite1.activationToken,
            deviceId: `dev1-${rbDriverId}`,
            deviceLabel: "Post-Rollback",
          });
          expect(rbReg1.driverId).toBe(rbDriverId);

          await new Promise((resolvePromise) =>
            setTimeout(resolvePromise, 20),
          );
          expect(unhandled).toEqual([]);
          expect(handled).toEqual([]);
        } finally {
          process.off("unhandledRejection", onUnhandled);
          process.off("rejectionHandled", onHandled);
          if (touchedDrivers.length > 0 && instances[0]) {
            await instances[0].database.query(
              "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
          }
          for (const closeExtra of extraClosers) {
            await closeExtra();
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
      90_000,
    );

    it(
      "refreshes committed driver master on full list and master write entries across instances after device rebinding (max=1 and 2)",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];

        const spawn = async (label: string, maxPoolSize: number) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            label,
            label,
            {
              maxPoolSize,
              connectionTimeoutMillis: 2_000,
              persistAudit: true,
              enableRegistry: true,
            },
          );
          instances.push(instance);
          const session = new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instance.database)),
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
            instance.registryService!,
          );
          await session.onModuleInit();
          return { instance, session };
        };

        const makeCmd = (driverId: string) => ({
          driverId,
          name: "QA Initial",
          lifecycleStatus: "active" as const,
          licensesValid: true,
          licenseExpiry: "2030-12-31T00:00:00.000Z",
          professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
          taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
        });

        const seedDriverOn = async (
          ctx: Awaited<ReturnType<typeof spawn>>,
          driverId: string,
        ) => {
          touchedDrivers.push(driverId);
          await ctx.instance.registryController!.createDriver(
            makeCmd(driverId),
            `r13-init-${driverId}`,
          );
          const inv0 = await ctx.session.issueRegistrationInvitation({
            driverId,
          });
          const reg0 = await ctx.session.register({
            activationToken: inv0.activationToken,
            deviceId: `dev0-${driverId}`,
            deviceLabel: "Device 0",
          });
          await ctx.instance.profileService.updateProfile(driverId, {
            name: "QA Confirmed",
            phone: "test-02",
          });
          return reg0;
        };

        const rebindOn = async (
          ctx: Awaited<ReturnType<typeof spawn>>,
          driverId: string,
        ) => {
          const inv1 = await ctx.session.issueRegistrationInvitation({
            driverId,
          });
          return ctx.session.register({
            activationToken: inv1.activationToken,
            deviceId: `dev1-${driverId}`,
            deviceLabel: "Device 1",
          });
        };

        try {
          for (const maxPoolSize of [1, 2] as const) {
            // 1) B started before A renews 2031 -> B rebinds D1 -> B list("by-id" & "all") show 2031 -> buckets write preserves 2031.
            const idBuckets = `drv-c060-r13-bkt-p${maxPoolSize}-${suffix}`;
            const a1 = await spawn(`r13-a1-p${maxPoolSize}`, maxPoolSize);
            const reg0 = await seedDriverOn(a1, idBuckets);
            const b1 = await spawn(`r13-b1-p${maxPoolSize}`, maxPoolSize);
            await a1.instance.registryController!.updateDriverLicenses(
              idBuckets,
              { licenseExpiry: "2031-12-31T00:00:00.000Z" },
            );
            const reg1 = await rebindOn(b1, idBuckets);

            const bById = await b1.instance.registryController!.listDrivers(
              `r13-byid-${maxPoolSize}`,
              idBuckets,
            );
            const bAll = await b1.instance.registryController!.listDrivers(
              `r13-all-${maxPoolSize}`,
            );
            expect(
              bById.data.items.find((d) => d.driverId === idBuckets)
                ?.licenseExpiry,
            ).toBe("2031-12-31T00:00:00.000Z");
            expect(
              bAll.data.items.find((d) => d.driverId === idBuckets)
                ?.licenseExpiry,
            ).toBe("2031-12-31T00:00:00.000Z");

            const bktResp =
              await b1.instance.registryController!.updateDriverServiceBuckets(
                idBuckets,
                { supportedServiceBuckets: ["business_dispatch"] },
              );
            expect(bktResp.data.licenseExpiry).toBe("2031-12-31T00:00:00.000Z");
            expect(
              (await a1.instance.registryRepository!.lockDriver(idBuckets))
                ?.licenseExpiry,
            ).toBe("2031-12-31T00:00:00.000Z");

            const c1 = await spawn(`r13-c1-p${maxPoolSize}`, maxPoolSize);
            const cById = await c1.instance.registryController!.listDrivers(
              `r13-c-byid-${maxPoolSize}`,
              idBuckets,
            );
            const cAll = await c1.instance.registryController!.listDrivers(
              `r13-c-all-${maxPoolSize}`,
            );
            expect(
              cById.data.items.find((d) => d.driverId === idBuckets)
                ?.licenseExpiry,
            ).toBe("2031-12-31T00:00:00.000Z");
            expect(
              cAll.data.items.find((d) => d.driverId === idBuckets)
                ?.licenseExpiry,
            ).toBe("2031-12-31T00:00:00.000Z");

            const persistedProfile =
              await c1.instance.profileRepository.findByDriverId(idBuckets);
            expect(persistedProfile?.name).toBe("QA Confirmed");
            expect(persistedProfile?.phone).toBe("test-02");
            const bindingStatus = new Map(
              (persistedProfile?.deviceBindings ?? []).map(
                (b) => [b.bindingId, b.status] as const,
              ),
            );
            expect(bindingStatus.get(reg0.bindingId)).toBe("revoked");
            expect(bindingStatus.get(reg1.bindingId)).toBe("active");

            // 2) Direct lifecycle("retired") without prior listDrivers keeps 2031.
            const idLc = `drv-c060-r13-lc-p${maxPoolSize}-${suffix}`;
            const a2 = await spawn(`r13-a2-p${maxPoolSize}`, maxPoolSize);
            await seedDriverOn(a2, idLc);
            const b2 = await spawn(`r13-b2-p${maxPoolSize}`, maxPoolSize);
            await a2.instance.registryController!.updateDriverLicenses(idLc, {
              licenseExpiry: "2031-12-31T00:00:00.000Z",
            });
            await rebindOn(b2, idLc);
            const lcResp =
              await b2.instance.registryController!.updateDriverLifecycle(
                idLc,
                { lifecycleStatus: "retired" },
              );
            expect(lcResp.data.licenseExpiry).toBe("2031-12-31T00:00:00.000Z");
            expect(lcResp.data.lifecycleStatus).toBe("retired");
            expect(
              (await a2.instance.registryRepository!.lockDriver(idLc))
                ?.licenseExpiry,
            ).toBe("2031-12-31T00:00:00.000Z");

            // 3) Direct licenses(professionalDriverLicenseExpiry: 2032) without prior listDrivers keeps 2031.
            const idLic = `drv-c060-r13-lic-p${maxPoolSize}-${suffix}`;
            const a3 = await spawn(`r13-a3-p${maxPoolSize}`, maxPoolSize);
            await seedDriverOn(a3, idLic);
            const b3 = await spawn(`r13-b3-p${maxPoolSize}`, maxPoolSize);
            await a3.instance.registryController!.updateDriverLicenses(idLic, {
              licenseExpiry: "2031-12-31T00:00:00.000Z",
            });
            await rebindOn(b3, idLic);
            const licResp =
              await b3.instance.registryController!.updateDriverLicenses(
                idLic,
                {
                  professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z",
                },
              );
            expect(licResp.data.licenseExpiry).toBe("2031-12-31T00:00:00.000Z");
            expect(licResp.data.professionalDriverLicenseExpiry).toBe(
              "2032-12-31T00:00:00.000Z",
            );
            expect(
              (await a3.instance.registryRepository!.lockDriver(idLic))
                ?.licenseExpiry,
            ).toBe("2031-12-31T00:00:00.000Z");

            // 4) B started BEFORE A creates driver -> list("all") includes driver and direct buckets write succeeds (no 404).
            const idEarly = `drv-c060-r13-early-p${maxPoolSize}-${suffix}`;
            const bEarly = await spawn(`r13-bearly-p${maxPoolSize}`, maxPoolSize);
            const aEarly = await spawn(`r13-aearly-p${maxPoolSize}`, maxPoolSize);
            await seedDriverOn(aEarly, idEarly);
            await aEarly.instance.registryController!.updateDriverLicenses(
              idEarly,
              { licenseExpiry: "2031-12-31T00:00:00.000Z" },
            );
            await rebindOn(bEarly, idEarly);
            const earlyAll =
              await bEarly.instance.registryController!.listDrivers(
                `r13-early-all-${maxPoolSize}`,
              );
            expect(
              earlyAll.data.items.some((d) => d.driverId === idEarly),
            ).toBe(true);

            const idEarlyDirect = `drv-c060-r13-earlyd-p${maxPoolSize}-${suffix}`;
            const bEarlyDirect = await spawn(
              `r13-bearlyd-p${maxPoolSize}`,
              maxPoolSize,
            );
            await seedDriverOn(aEarly, idEarlyDirect);
            await aEarly.instance.registryController!.updateDriverLicenses(
              idEarlyDirect,
              { licenseExpiry: "2031-12-31T00:00:00.000Z" },
            );
            await rebindOn(bEarlyDirect, idEarlyDirect);
            const earlyDirectResp =
              await bEarlyDirect.instance.registryController!.updateDriverServiceBuckets(
                idEarlyDirect,
                { supportedServiceBuckets: ["business_dispatch"] },
              );
            expect(earlyDirectResp.data.licenseExpiry).toBe(
              "2031-12-31T00:00:00.000Z",
            );
          }

          // 5) Negative control: genuinely absent driver still returns 404 DRIVER_NOT_FOUND.
          const neg = await spawn("r13-neg", 1);
          const absentId = `drv-c060-r13-absent-${suffix}`;
          await expect(
            neg.instance.registryController!.updateDriverServiceBuckets(
              absentId,
              { supportedServiceBuckets: ["standard_taxi"] },
            ),
          ).rejects.toMatchObject({ code: "DRIVER_NOT_FOUND", status: 404 });
          await expect(
            neg.instance.registryController!.updateDriverLifecycle(absentId, {
              lifecycleStatus: "active",
            }),
          ).rejects.toMatchObject({ code: "DRIVER_NOT_FOUND", status: 404 });
          await expect(
            neg.instance.registryController!.updateDriverLicenses(absentId, {
              licenseExpiry: "2031-12-31T00:00:00.000Z",
            }),
          ).rejects.toMatchObject({ code: "DRIVER_NOT_FOUND", status: 404 });

          // 6) Positive controls: B started after renewal, explicit out-of-tx prepareDriverAuthority, and updateDriverWorkState.
          const idCtrl = `drv-c060-r13-ctrl-${suffix}`;
          const aCtrl = await spawn("r13-actrl", 1);
          await seedDriverOn(aCtrl, idCtrl);
          const bPrep = await spawn("r13-bprep", 1);
          await aCtrl.instance.registryController!.updateDriverLicenses(
            idCtrl,
            { licenseExpiry: "2031-12-31T00:00:00.000Z" },
          );
          await rebindOn(bPrep, idCtrl);
          const bAfter = await spawn("r13-bafter", 1);
          expect(
            (
              await bAfter.instance.registryController!.listDrivers("after-all")
            ).data.items.find((d) => d.driverId === idCtrl)?.licenseExpiry,
          ).toBe("2031-12-31T00:00:00.000Z");
          await bPrep.instance.registryService!.prepareDriverAuthority(idCtrl);
          const wsResp =
            await bPrep.instance.registryController!.updateDriverWorkState(
              idCtrl,
              { workState: "paused" },
            );
          expect(wsResp.data.licenseExpiry).toBe("2031-12-31T00:00:00.000Z");
          expect(
            (await aCtrl.instance.registryRepository!.lockDriver(idCtrl))
              ?.licenseExpiry,
          ).toBe("2031-12-31T00:00:00.000Z");
        } finally {
          if (touchedDrivers.length > 0 && instances[0]) {
            await instances[0].database.query(
              "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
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
      90_000,
    );

    it(
      "registers legacy driver master rows missing derived arrays inside a max=1 transaction while preserving rejections and rollback isolation",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];

        const spawn = async (label: string) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            label,
            label,
            {
              maxPoolSize: 1,
              connectionTimeoutMillis: 2_000,
              persistAudit: true,
              enableRegistry: true,
            },
          );
          instances.push(instance);
          const session = new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instance.database)),
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
            instance.registryService!,
          );
          await session.onModuleInit();
          return { instance, session };
        };

        const seedLegacyRow = async (
          ctx: Awaited<ReturnType<typeof spawn>>,
          driverId: string,
          overrides: Record<string, unknown> = {},
        ) => {
          touchedDrivers.push(driverId);
          await ctx.instance.registryRepository!.persistChanges({
            drivers: [
              {
                driverId,
                name: "Historical Driver",
                supportedServiceBuckets: ["standard_taxi"],
                workState: "available",
                licensesValid: true,
                lifecycleStatus: "active",
                ...overrides,
              } as never,
            ],
          });
          await ctx.instance.profileService.updateProfile(driverId, {
            name: "Historical Driver",
            phone: "test-02",
          });
        };

        try {
          const a = await spawn("r13-leg-a");

          // 1) Missing both eligibilityBlockedReasons and deviceBindings
          const idBoth = `drv-c060-r13-leg-both-${suffix}`;
          await seedLegacyRow(a, idBoth);
          const bBoth = await spawn("r13-leg-b-both");
          const byIdBoth = await bBoth.instance.registryController!.listDrivers(
            "leg-both-byid",
            idBoth,
          );
          expect(byIdBoth.data.items).toHaveLength(1);
          await bBoth.instance.registryService!.prepareDriverAuthority(idBoth);
          expect(() =>
            bBoth.instance.registryService!.assertDriverAuthEligible(idBoth),
          ).not.toThrow();
          const invBoth = await bBoth.session.issueRegistrationInvitation({
            driverId: idBoth,
          });
          const regBoth = await bBoth.session.register({
            activationToken: invBoth.activationToken,
            deviceId: `dev0-${idBoth}`,
            deviceLabel: "Legacy Both",
          });
          expect(regBoth.driverId).toBe(idBoth);
          const persistedBindings = await new DriverDeviceSessionRepository(
            bBoth.instance.database,
          ).findBindingsForDriver(idBoth);
          expect(persistedBindings).toHaveLength(1);
          expect(persistedBindings[0]?.status).toBe("active");

          // 2) Missing deviceBindings only (eligibilityBlockedReasons: [])
          const idNoBind = `drv-c060-r13-leg-nobind-${suffix}`;
          await seedLegacyRow(a, idNoBind, { eligibilityBlockedReasons: [] });
          const bNoBind = await spawn("r13-leg-b-nobind");
          const invNoBind = await bNoBind.session.issueRegistrationInvitation({
            driverId: idNoBind,
          });
          const regNoBind = await bNoBind.session.register({
            activationToken: invNoBind.activationToken,
            deviceId: `dev0-${idNoBind}`,
            deviceLabel: "Legacy NoBind",
          });
          expect(regNoBind.driverId).toBe(idNoBind);

          // 3) Missing eligibilityBlockedReasons only (deviceBindings: [])
          const idNoReasons = `drv-c060-r13-leg-noreas-${suffix}`;
          await seedLegacyRow(a, idNoReasons, { deviceBindings: [] });
          const bNoReasons = await spawn("r13-leg-b-noreas");
          const invNoReasons =
            await bNoReasons.session.issueRegistrationInvitation({
              driverId: idNoReasons,
            });
          const regNoReasons = await bNoReasons.session.register({
            activationToken: invNoReasons.activationToken,
            deviceId: `dev0-${idNoReasons}`,
            deviceLabel: "Legacy NoReasons",
          });
          expect(regNoReasons.driverId).toBe(idNoReasons);

          // 4) Normal control (full createDriver record)
          const idNormal = `drv-c060-r13-leg-norm-${suffix}`;
          touchedDrivers.push(idNormal);
          await a.instance.registryController!.createDriver(
            {
              driverId: idNormal,
              name: "Normal Driver",
              lifecycleStatus: "active",
              licensesValid: true,
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            },
            `init-${idNormal}`,
          );
          const bNormal = await spawn("r13-leg-b-norm");
          const invNormal = await bNormal.session.issueRegistrationInvitation({
            driverId: idNormal,
          });
          const regNormal = await bNormal.session.register({
            activationToken: invNormal.activationToken,
            deviceId: `dev0-${idNormal}`,
            deviceLabel: "Normal D0",
          });
          expect(regNormal.driverId).toBe(idNormal);

          // 5) Legacy rows with suspended / retired / invalid licenses still reject with no binding persisted.
          for (const [tag, overrides, expectedCode] of [
            ["susp", { lifecycleStatus: "suspended" }, "DRIVER_AUTH_SUSPENDED"],
            ["ret", { lifecycleStatus: "retired" }, "DRIVER_AUTH_REVOKED"],
            ["cert", { licensesValid: false }, "DRIVER_CERT_INVALID"],
          ] as const) {
            const idRej = `drv-c060-r13-leg-${tag}-${suffix}`;
            await seedLegacyRow(a, idRej, overrides);
            const bRej = await spawn(`r13-leg-b-${tag}`);
            const invRej = await bRej.session.issueRegistrationInvitation({
              driverId: idRej,
            });
            await expect(
              bRej.session.register({
                activationToken: invRej.activationToken,
                deviceId: `dev0-${idRej}`,
                deviceLabel: `Reject ${tag}`,
              }),
            ).rejects.toMatchObject({
              status: 403,
              code: expectedCode,
            });
            const rejBindings = await new DriverDeviceSessionRepository(
              bRej.instance.database,
            ).findBindingsForDriver(idRej);
            expect(rejBindings).toHaveLength(0);
          }

          // 6) Rollback isolation for legacy row inside tx
          const idRb = `drv-c060-r13-leg-rb-${suffix}`;
          await seedLegacyRow(a, idRb);
          const bRb = await spawn("r13-leg-b-rb");
          const rbSentinel = new Error("intentional-r13-legacy-rollback");
          await expect(
            bRb.instance.database.withTransaction(async (client) => {
              await client.query(
                "UPDATE reg.phase1_registry_drivers SET record = jsonb_set(record, '{lifecycleStatus}', '\"suspended\"'::jsonb) WHERE driver_id = $1",
                [idRb],
              );
              await bRb.instance.registryService!.prepareDriverAuthority(idRb);
              expect(() =>
                bRb.instance.registryService!.assertDriverAuthEligible(idRb),
              ).toThrowError(
                expect.objectContaining({ code: "DRIVER_AUTH_SUSPENDED" }),
              );
              throw rbSentinel;
            }),
          ).rejects.toBe(rbSentinel);

          expect(
            bRb.instance.registryService!.listDrivers().find(
              (d) => d.driverId === idRb,
            )?.lifecycleStatus,
          ).toBe("active");
          const invRb = await bRb.session.issueRegistrationInvitation({
            driverId: idRb,
          });
          const regRb = await bRb.session.register({
            activationToken: invRb.activationToken,
            deviceId: `dev0-${idRb}`,
            deviceLabel: "Post-Rollback Legacy",
          });
          expect(regRb.driverId).toBe(idRb);
        } finally {
          if (touchedDrivers.length > 0 && instances[0]) {
            await instances[0].database.query(
              "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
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
      90_000,
    );

    it(
      "atomically merges concurrent and interleaved cross-instance driver master writes across max=1 and 2 without losing suspension or renewals",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];

        const spawn = async (label: string, maxPoolSize: number) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            label,
            label,
            {
              maxPoolSize,
              connectionTimeoutMillis: 5_000,
              persistAudit: true,
              enableRegistry: true,
            },
          );
          instances.push(instance);
          const session = new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instance.database)),
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
            instance.registryService!,
          );
          await session.onModuleInit();
          return { instance, session };
        };

        const seedAndRebind = async (
          a: Awaited<ReturnType<typeof spawn>>,
          b: Awaited<ReturnType<typeof spawn>>,
          driverId: string,
        ) => {
          touchedDrivers.push(driverId);
          await a.instance.registryController!.createDriver(
            {
              driverId,
              name: "QA Initial",
              lifecycleStatus: "active",
              licensesValid: true,
              supportedServiceBuckets: ["standard_taxi"],
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            },
            `r14-init-${driverId}`,
          );
          const inv0 = await a.session.issueRegistrationInvitation({
            driverId,
          });
          const reg0 = await a.session.register({
            activationToken: inv0.activationToken,
            deviceId: `dev0-${driverId}`,
            deviceLabel: "Device 0",
          });
          await a.instance.profileService.updateProfile(driverId, {
            name: "QA Confirmed",
            phone: "test-02",
          });
          const inv1 = await b.session.issueRegistrationInvitation({
            driverId,
          });
          const reg1 = await b.session.register({
            activationToken: inv1.activationToken,
            deviceId: `dev1-${driverId}`,
            deviceLabel: "Device 1",
          });
          return { reg0, reg1 };
        };

        const assertConsistentState = async (
          tag: string,
          driverId: string,
          a: Awaited<ReturnType<typeof spawn>>,
          c: Awaited<ReturnType<typeof spawn>>,
          reg0Id: string,
          reg1Id: string,
          expected: {
            lifecycleStatus: string;
            workState: string;
            allowedWorkStates?: string[];
            supportedServiceBuckets: string[];
            licenseExpiry: string;
            professionalDriverLicenseExpiry: string;
            dispatchEligible: boolean;
            bucketAvailability: ["standard_taxi" | "business_dispatch", boolean];
          },
          bRespData?: Record<string, unknown>,
        ) => {
          const checkWorkState = (
            src: string,
            actual: unknown,
          ) => {
            if (expected.allowedWorkStates) {
              expect(
                expected.allowedWorkStates,
                `${tag}:${src}.workState(${String(actual)})`,
              ).toContain(actual);
            } else {
              expect(actual, `${tag}:${src}.workState`).toBe(
                expected.workState,
              );
            }
          };
          if (bRespData) {
            expect(bRespData.lifecycleStatus, `${tag}:bResp.lifecycle`).toBe(
              expected.lifecycleStatus,
            );
            checkWorkState("bResp", bRespData.workState);
            expect(
              bRespData.supportedServiceBuckets,
              `${tag}:bResp.buckets`,
            ).toEqual(expected.supportedServiceBuckets);
            expect(bRespData.licenseExpiry, `${tag}:bResp.lic`).toBe(
              expected.licenseExpiry,
            );
            expect(
              bRespData.professionalDriverLicenseExpiry,
              `${tag}:bResp.prof`,
            ).toBe(expected.professionalDriverLicenseExpiry);
            expect(bRespData.dispatchEligible, `${tag}:bResp.eligible`).toBe(
              expected.dispatchEligible,
            );
          }
          const dbRow =
            await a.instance.registryRepository!.lockDriver(driverId);
          expect(dbRow, `${tag}:dbRow`).not.toBeNull();
          expect(dbRow?.lifecycleStatus, `${tag}:db.lifecycle`).toBe(
            expected.lifecycleStatus,
          );
          checkWorkState("db", dbRow?.workState);
          expect(dbRow?.supportedServiceBuckets, `${tag}:db.buckets`).toEqual(
            expected.supportedServiceBuckets,
          );
          expect(dbRow?.licenseExpiry, `${tag}:db.lic`).toBe(
            expected.licenseExpiry,
          );
          expect(dbRow?.professionalDriverLicenseExpiry, `${tag}:db.prof`).toBe(
            expected.professionalDriverLicenseExpiry,
          );

          const cById = (
            await c.instance.registryController!.listDrivers(
              `r14-c-byid-${tag}`,
              driverId,
            )
          ).data.items.find((d) => d.driverId === driverId);
          const cAll = (
            await c.instance.registryController!.listDrivers(`r14-c-all-${tag}`)
          ).data.items.find((d) => d.driverId === driverId);
          for (const [src, rec] of [
            ["cById", cById],
            ["cAll", cAll],
          ] as const) {
            expect(rec?.lifecycleStatus, `${tag}:${src}.lifecycle`).toBe(
              expected.lifecycleStatus,
            );
            expect(rec?.workState, `${tag}:${src}.workState`).toBe(
              dbRow?.workState,
            );
            expect(rec?.supportedServiceBuckets, `${tag}:${src}.buckets`).toEqual(
              expected.supportedServiceBuckets,
            );
            expect(rec?.licenseExpiry, `${tag}:${src}.lic`).toBe(
              expected.licenseExpiry,
            );
            expect(
              rec?.professionalDriverLicenseExpiry,
              `${tag}:${src}.prof`,
            ).toBe(expected.professionalDriverLicenseExpiry);
            expect(rec?.dispatchEligible, `${tag}:${src}.eligible`).toBe(
              expected.dispatchEligible,
            );
          }
          expect(
            c.instance.registryService!.getDriverAvailability(
              driverId,
              expected.bucketAvailability[0],
            ),
            `${tag}:avail`,
          ).toBe(expected.bucketAvailability[1]);

          const persistedProfile =
            await c.instance.profileRepository.findByDriverId(driverId);
          expect(persistedProfile?.name, `${tag}:profile.name`).toBe(
            "QA Confirmed",
          );
          expect(persistedProfile?.phone, `${tag}:profile.phone`).toBe(
            "test-02",
          );
          const bindingStatus = new Map(
            (persistedProfile?.deviceBindings ?? []).map(
              (b) => [b.bindingId, b.status] as const,
            ),
          );
          expect(bindingStatus.get(reg0Id), `${tag}:D0`).toBe("revoked");
          expect(bindingStatus.get(reg1Id), `${tag}:D1`).toBe("active");
        };

        try {
          for (const maxPoolSize of [1, 2] as const) {
            // Part A: Unintercepted Promise.all concurrent cross-instance updates.
            const concurrentCases = [
              {
                key: "conc-susp-buckets-fwd",
                opA: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLifecycle(id, {
                    lifecycleStatus: "suspended",
                  }),
                opB: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverServiceBuckets(
                    id,
                    { supportedServiceBuckets: ["business_dispatch"] },
                  ),
                expected: {
                  lifecycleStatus: "suspended",
                  workState: "suspended",
                  supportedServiceBuckets: ["business_dispatch"],
                  licenseExpiry: "2030-12-31T00:00:00.000Z",
                  professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
                  dispatchEligible: false,
                  bucketAvailability: ["business_dispatch", false] as [
                    "business_dispatch",
                    boolean,
                  ],
                },
              },
              {
                key: "conc-susp-buckets-rev",
                opA: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverServiceBuckets(
                    id,
                    { supportedServiceBuckets: ["business_dispatch"] },
                  ),
                opB: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLifecycle(id, {
                    lifecycleStatus: "suspended",
                  }),
                expected: {
                  lifecycleStatus: "suspended",
                  workState: "suspended",
                  supportedServiceBuckets: ["business_dispatch"],
                  licenseExpiry: "2030-12-31T00:00:00.000Z",
                  professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
                  dispatchEligible: false,
                  bucketAvailability: ["business_dispatch", false] as [
                    "business_dispatch",
                    boolean,
                  ],
                },
              },
              {
                key: "conc-two-licenses",
                opA: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLicenses(id, {
                    licenseExpiry: "2031-12-31T00:00:00.000Z",
                  }),
                opB: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLicenses(id, {
                    professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z",
                  }),
                expected: {
                  lifecycleStatus: "active",
                  workState: "available",
                  supportedServiceBuckets: ["standard_taxi"],
                  licenseExpiry: "2031-12-31T00:00:00.000Z",
                  professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z",
                  dispatchEligible: true,
                  bucketAvailability: ["standard_taxi", true] as [
                    "standard_taxi",
                    boolean,
                  ],
                },
              },
              {
                key: "conc-license-buckets",
                opA: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLicenses(id, {
                    licenseExpiry: "2031-12-31T00:00:00.000Z",
                  }),
                opB: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverServiceBuckets(
                    id,
                    { supportedServiceBuckets: ["business_dispatch"] },
                  ),
                expected: {
                  lifecycleStatus: "active",
                  workState: "available",
                  supportedServiceBuckets: ["business_dispatch"],
                  licenseExpiry: "2031-12-31T00:00:00.000Z",
                  professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
                  dispatchEligible: true,
                  bucketAvailability: ["business_dispatch", true] as [
                    "business_dispatch",
                    boolean,
                  ],
                },
              },
              {
                key: "conc-susp-workstate",
                opA: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLifecycle(id, {
                    lifecycleStatus: "suspended",
                  }),
                opB: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverWorkState(id, {
                    workState: "paused",
                  }),
                expected: {
                  lifecycleStatus: "suspended",
                  // Either valid serialization order keeps lifecycle suspended:
                  // paused->suspended yields "suspended"; suspended->paused yields "paused".
                  workState: "paused",
                  allowedWorkStates: ["suspended", "paused"],
                  supportedServiceBuckets: ["standard_taxi"],
                  licenseExpiry: "2030-12-31T00:00:00.000Z",
                  professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
                  dispatchEligible: false,
                  bucketAvailability: ["standard_taxi", false] as [
                    "standard_taxi",
                    boolean,
                  ],
                },
              },
            ];
            for (const cDef of concurrentCases) {
              const id = `drv-c060-r14-${cDef.key}-p${maxPoolSize}-${suffix}`;
              const a = await spawn(`r14-a-${cDef.key}-p${maxPoolSize}`, maxPoolSize);
              const b = await spawn(`r14-b-${cDef.key}-p${maxPoolSize}`, maxPoolSize);
              const { reg0, reg1 } = await seedAndRebind(a, b, id);
              await Promise.all([cDef.opA(a, id), cDef.opB(b, id)]);
              const c = await spawn(`r14-c-${cDef.key}-p${maxPoolSize}`, maxPoolSize);
              await assertConsistentState(
                `${cDef.key}-p${maxPoolSize}`,
                id,
                a,
                c,
                reg0.bindingId,
                reg1.bindingId,
                cDef.expected,
              );
            }

            // Part B: Deterministic interleaving on first prepareProfileAuthority(id) (before row lock).
            const interleavedCases = [
              {
                key: "int-susp-buckets",
                opA: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLifecycle(id, {
                    lifecycleStatus: "suspended",
                  }),
                verifyA: (row: { lifecycleStatus: string }) =>
                  row.lifecycleStatus === "suspended",
                opB: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverServiceBuckets(
                    id,
                    { supportedServiceBuckets: ["business_dispatch"] },
                  ),
                expected: {
                  lifecycleStatus: "suspended",
                  workState: "suspended",
                  supportedServiceBuckets: ["business_dispatch"],
                  licenseExpiry: "2030-12-31T00:00:00.000Z",
                  professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
                  dispatchEligible: false,
                  bucketAvailability: ["business_dispatch", false] as [
                    "business_dispatch",
                    boolean,
                  ],
                },
              },
              {
                key: "int-susp-workstate",
                opA: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLifecycle(id, {
                    lifecycleStatus: "suspended",
                  }),
                verifyA: (row: { lifecycleStatus: string }) =>
                  row.lifecycleStatus === "suspended",
                opB: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverWorkState(id, {
                    workState: "paused",
                  }),
                expected: {
                  lifecycleStatus: "suspended",
                  workState: "paused",
                  supportedServiceBuckets: ["standard_taxi"],
                  licenseExpiry: "2030-12-31T00:00:00.000Z",
                  professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
                  dispatchEligible: false,
                  bucketAvailability: ["standard_taxi", false] as [
                    "standard_taxi",
                    boolean,
                  ],
                },
              },
              {
                key: "int-renew2031-retired",
                opA: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLicenses(id, {
                    licenseExpiry: "2031-12-31T00:00:00.000Z",
                  }),
                verifyA: (row: { licenseExpiry?: string | null | undefined }) =>
                  row.licenseExpiry === "2031-12-31T00:00:00.000Z",
                opB: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLifecycle(id, {
                    lifecycleStatus: "retired",
                  }),
                expected: {
                  lifecycleStatus: "retired",
                  workState: "offline",
                  supportedServiceBuckets: ["standard_taxi"],
                  licenseExpiry: "2031-12-31T00:00:00.000Z",
                  professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
                  dispatchEligible: false,
                  bucketAvailability: ["standard_taxi", false] as [
                    "standard_taxi",
                    boolean,
                  ],
                },
              },
              {
                key: "int-renew2031-prof2032",
                opA: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLicenses(id, {
                    licenseExpiry: "2031-12-31T00:00:00.000Z",
                  }),
                verifyA: (row: { licenseExpiry?: string | null | undefined }) =>
                  row.licenseExpiry === "2031-12-31T00:00:00.000Z",
                opB: (x: Awaited<ReturnType<typeof spawn>>, id: string) =>
                  x.instance.registryController!.updateDriverLicenses(id, {
                    professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z",
                  }),
                expected: {
                  lifecycleStatus: "active",
                  workState: "available",
                  supportedServiceBuckets: ["standard_taxi"],
                  licenseExpiry: "2031-12-31T00:00:00.000Z",
                  professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z",
                  dispatchEligible: true,
                  bucketAvailability: ["standard_taxi", true] as [
                    "standard_taxi",
                    boolean,
                  ],
                },
              },
            ];
            for (const iDef of interleavedCases) {
              const id = `drv-c060-r14-${iDef.key}-p${maxPoolSize}-${suffix}`;
              const a = await spawn(`r14-a-${iDef.key}-p${maxPoolSize}`, maxPoolSize);
              const b = await spawn(`r14-b-${iDef.key}-p${maxPoolSize}`, maxPoolSize);
              const { reg0, reg1 } = await seedAndRebind(a, b, id);
              const origPrepare = b.instance.profileService.prepareProfileAuthority.bind(
                b.instance.profileService,
              );
              let fired = false;
              b.instance.profileService.prepareProfileAuthority = async (
                targetId: string,
              ) => {
                if (!fired && targetId === id) {
                  fired = true;
                  await iDef.opA(a, id);
                  const committed =
                    await a.instance.registryRepository!.lockDriver(id);
                  expect(committed).not.toBeNull();
                  expect(iDef.verifyA(committed!)).toBe(true);
                }
                return origPrepare(targetId);
              };
              let bResp: { data: unknown };
              try {
                bResp = await iDef.opB(b, id);
              } finally {
                b.instance.profileService.prepareProfileAuthority = origPrepare;
              }
              expect(fired, `${iDef.key}-p${maxPoolSize}:hookFired`).toBe(true);
              if (iDef.key !== "int-susp-workstate") {
                const actionName =
                  iDef.key === "int-susp-buckets"
                    ? "update_driver_service_buckets"
                    : iDef.key === "int-renew2031-retired"
                      ? "update_driver_master_lifecycle"
                      : "update_driver_licenses";
                const bAudit = b.instance.audit
                  .listAuditLogs()
                  .find(
                    (entry) =>
                      entry.resourceId === id &&
                      entry.actionName === actionName,
                  );
                expect(bAudit, `${iDef.key}-p${maxPoolSize}:bAudit`).toBeDefined();
                if (iDef.key === "int-susp-buckets") {
                  expect(bAudit?.newValuesSummary).toMatchObject({
                    supportedServiceBuckets: ["business_dispatch"],
                  });
                } else {
                  expect(bAudit?.newValuesSummary).toMatchObject({
                    lifecycleStatus: iDef.expected.lifecycleStatus,
                    workState: iDef.expected.workState,
                    dispatchEligible: iDef.expected.dispatchEligible,
                  });
                }
              }
              const c = await spawn(`r14-c-${iDef.key}-p${maxPoolSize}`, maxPoolSize);
              await assertConsistentState(
                `${iDef.key}-p${maxPoolSize}`,
                id,
                a,
                c,
                reg0.bindingId,
                reg1.bindingId,
                iDef.expected,
                bResp.data as Record<string, unknown>,
              );
            }
          }

          // Part C: Sequential cross-instance (forward/reverse) and same-instance parallel controls.
          const seqExpected = {
            lifecycleStatus: "suspended",
            workState: "suspended",
            supportedServiceBuckets: ["business_dispatch"],
            licenseExpiry: "2030-12-31T00:00:00.000Z",
            professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
            dispatchEligible: false,
            bucketAvailability: ["business_dispatch", false] as [
              "business_dispatch",
              boolean,
            ],
          };
          for (const dir of ["ab", "ba", "same"] as const) {
            const id = `drv-c060-r14-ctrl-${dir}-${suffix}`;
            const a = await spawn(`r14-ca-${dir}`, 1);
            const b = await spawn(`r14-cb-${dir}`, 1);
            const { reg0, reg1 } = await seedAndRebind(a, b, id);
            if (dir === "ab") {
              await a.instance.registryController!.updateDriverLifecycle(id, {
                lifecycleStatus: "suspended",
              });
              await b.instance.registryController!.updateDriverServiceBuckets(
                id,
                { supportedServiceBuckets: ["business_dispatch"] },
              );
            } else if (dir === "ba") {
              await b.instance.registryController!.updateDriverServiceBuckets(
                id,
                { supportedServiceBuckets: ["business_dispatch"] },
              );
              await a.instance.registryController!.updateDriverLifecycle(id, {
                lifecycleStatus: "suspended",
              });
            } else {
              await Promise.all([
                b.instance.registryController!.updateDriverLifecycle(id, {
                  lifecycleStatus: "suspended",
                }),
                b.instance.registryController!.updateDriverServiceBuckets(id, {
                  supportedServiceBuckets: ["business_dispatch"],
                }),
              ]);
            }
            const c = await spawn(`r14-cc-${dir}`, 1);
            await assertConsistentState(
              `ctrl-${dir}`,
              id,
              a,
              c,
              reg0.bindingId,
              reg1.bindingId,
              seqExpected,
            );
          }
        } finally {
          if (touchedDrivers.length > 0 && instances[0]) {
            await instances[0].database.query(
              "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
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
      120_000,
    );

    it(
      "refreshes committed device-binding summaries after acquiring the FOR UPDATE row lock across blocked and interleaved writes",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];

        const spawn = async (label: string, maxPoolSize: number) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            label,
            label,
            {
              maxPoolSize,
              connectionTimeoutMillis: 5_000,
              persistAudit: true,
              enableRegistry: true,
            },
          );
          instances.push(instance);
          const session = new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instance.database)),
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
            instance.registryService!,
          );
          await session.onModuleInit();
          return { instance, session };
        };

        const seed = async (
          a: Awaited<ReturnType<typeof spawn>>,
          driverId: string,
        ) => {
          touchedDrivers.push(driverId);
          await a.instance.registryController!.createDriver(
            {
              driverId,
              name: "QA Initial",
              lifecycleStatus: "active",
              licensesValid: true,
              supportedServiceBuckets: ["standard_taxi"],
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry: "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry: "2030-12-31T00:00:00.000Z",
            },
            `r15-f1-init-${driverId}`,
          );
          const inv0 = await a.session.issueRegistrationInvitation({
            driverId,
          });
          const reg0 = await a.session.register({
            activationToken: inv0.activationToken,
            deviceId: `dev0-${driverId}`,
            deviceLabel: "Device 0",
          });
          await a.instance.profileService.updateProfile(driverId, {
            name: "QA Confirmed",
            phone: "test-02",
          });
          return { reg0 };
        };

        const rebind = async (
          x: Awaited<ReturnType<typeof spawn>>,
          driverId: string,
        ) => {
          const inv1 = await x.session.issueRegistrationInvitation({
            driverId,
          });
          return x.session.register({
            activationToken: inv1.activationToken,
            deviceId: `dev1-${driverId}`,
            deviceLabel: "Device 1",
          });
        };

        const findAudit = async (
          auditRepo: AuditLogRepository,
          requestId: string,
          actionName: string,
        ) => {
          for (let i = 0; i < 40; i++) {
            const rows = await auditRepo.loadRecent(500);
            const match = rows.find(
              (r) => r.requestId === requestId && r.actionName === actionName,
            );
            if (match) return match;
            await new Promise((r) => setTimeout(r, 25));
          }
          return undefined;
        };

        const assertBindings = (
          label: string,
          bindings:
            | readonly { bindingId: string; status: string }[]
            | undefined,
          reg0Id: string,
          reg1Id: string,
        ) => {
          const map = new Map(
            (bindings ?? []).map((b) => [b.bindingId, b.status] as const),
          );
          expect(bindings?.length, `${label}:count`).toBe(2);
          expect(map.get(reg0Id), `${label}:D0`).toBe("revoked");
          expect(map.get(reg1Id), `${label}:D1`).toBe("active");
        };

        try {
          for (const maxPoolSize of [1, 2] as const) {
            // Part A: Unintercepted outer tx holds FOR UPDATE after D1 rebind + buckets update; B waits on lock.
            const blockedId = `drv-c060-r15-f1-blk-p${maxPoolSize}-${suffix}`;
            const a = await spawn(`r15-f1-blk-a-p${maxPoolSize}`, maxPoolSize);
            const b = await spawn(`r15-f1-blk-b-p${maxPoolSize}`, maxPoolSize);
            const c = await spawn(`r15-f1-blk-c-p${maxPoolSize}`, 2);
            const { reg0 } = await seed(a, blockedId);
            let reg1!: Awaited<ReturnType<typeof rebind>>;
            let resolveReady!: () => void;
            const ready = new Promise<void>((res) => {
              resolveReady = res;
            });
            let releaseCommit!: () => void;
            const gate = new Promise<void>((res) => {
              releaseCommit = res;
            });
            const aTx = a.instance.database.withTransaction(async () => {
              reg1 = await rebind(a, blockedId);
              await a.instance.registryController!.updateDriverServiceBuckets(
                blockedId,
                { supportedServiceBuckets: ["business_dispatch"] },
              );
              resolveReady();
              await gate;
            });
            await ready;
            const bReqId = `r15-f1-blk-req-p${maxPoolSize}-${suffix}`;
            const bPromise = b.instance.registryController!.updateDriverLicenses(
              blockedId,
              { licenseExpiry: "2031-12-31T00:00:00.000Z" },
              bReqId,
            );
            let observedBlocked = false;
            for (let i = 0; i < 200; i++) {
              const q = await c.instance.database.query(
                `SELECT pid FROM pg_stat_activity
                 WHERE datname = current_database()
                   AND pid <> pg_backend_pid()
                   AND query LIKE '%phase1_registry_drivers%FOR UPDATE%'
                   AND cardinality(pg_blocking_pids(pid)) > 0`,
              );
              if (q.rows.length > 0) {
                observedBlocked = true;
                break;
              }
              await new Promise((r) => setTimeout(r, 15));
            }
            releaseCommit();
            await aTx;
            const bResp = (await bPromise).data;
            expect(observedBlocked, `blk-p${maxPoolSize}:observedBlocked`).toBe(
              true,
            );
            const dbRow =
              await c.instance.registryRepository!.lockDriver(blockedId);
            const cProfile =
              await c.instance.profileRepository.findByDriverId(blockedId);
            expect(bResp.supportedServiceBuckets).toEqual([
              "business_dispatch",
            ]);
            expect(bResp.licenseExpiry).toBe("2031-12-31T00:00:00.000Z");
            expect(bResp.profileUpdatedAt).toBe(cProfile?.updatedAt);
            expect(dbRow?.profileUpdatedAt).toBe(cProfile?.updatedAt);
            assertBindings(
              `blk-p${maxPoolSize}:bResp`,
              bResp.deviceBindings,
              reg0.bindingId,
              reg1.bindingId,
            );
            assertBindings(
              `blk-p${maxPoolSize}:dbRow`,
              dbRow?.deviceBindings,
              reg0.bindingId,
              reg1.bindingId,
            );
            const blkAudit = await findAudit(
              new AuditLogRepository(b.instance.database),
              bReqId,
              "update_driver_licenses",
            );
            expect(blkAudit?.oldValuesSummary).toMatchObject({
              deviceBindingCount: 2,
            });
            expect(blkAudit?.newValuesSummary).toMatchObject({
              deviceBindingCount: 2,
            });

            // Part B: No outer tx — post-origPrepare interleaving across all 4 master mutations.
            const postOps = [
              {
                key: "lic",
                actionName: "update_driver_licenses",
                run: async (x: Awaited<ReturnType<typeof spawn>>, id: string, reqId: string) =>
                  (
                    await x.instance.registryController!.updateDriverLicenses(
                      id,
                      {
                        professionalDriverLicenseExpiry:
                          "2032-12-31T00:00:00.000Z",
                      },
                      reqId,
                    )
                  ).data,
              },
              {
                key: "lc",
                actionName: "update_driver_master_lifecycle",
                run: async (x: Awaited<ReturnType<typeof spawn>>, id: string, reqId: string) =>
                  (
                    await x.instance.registryController!.updateDriverLifecycle(
                      id,
                      { lifecycleStatus: "retired" },
                      reqId,
                    )
                  ).data,
              },
              {
                key: "ws",
                actionName: null,
                run: async (x: Awaited<ReturnType<typeof spawn>>, id: string, reqId: string) =>
                  (
                    await x.instance.registryController!.updateDriverWorkState(
                      id,
                      { workState: "paused" },
                      reqId,
                    )
                  ).data,
              },
              {
                key: "bkt",
                actionName: null,
                run: async (x: Awaited<ReturnType<typeof spawn>>, id: string, reqId: string) =>
                  (
                    await x.instance.registryController!.updateDriverServiceBuckets(
                      id,
                      { supportedServiceBuckets: ["business_dispatch"] },
                      reqId,
                    )
                  ).data,
              },
            ] as const;
            for (const op of postOps) {
              const id = `drv-c060-r15-f1-${op.key}-p${maxPoolSize}-${suffix}`;
              const ax = await spawn(`r15-f1-${op.key}-a-p${maxPoolSize}`, maxPoolSize);
              const bx = await spawn(`r15-f1-${op.key}-b-p${maxPoolSize}`, maxPoolSize);
              const cx = await spawn(`r15-f1-${op.key}-c-p${maxPoolSize}`, 2);
              const seededOp = await seed(ax, id);
              let opReg1!: Awaited<ReturnType<typeof rebind>>;
              const origPrepare =
                bx.instance.profileService.prepareProfileAuthority.bind(
                  bx.instance.profileService,
                );
              let fired = false;
              bx.instance.profileService.prepareProfileAuthority = async (
                targetId: string,
              ) => {
                if (!fired && targetId === id) {
                  fired = true;
                  await origPrepare(targetId);
                  opReg1 = await rebind(ax, id);
                  await ax.instance.registryController!.updateDriverLicenses(
                    id,
                    { licenseExpiry: "2031-12-31T00:00:00.000Z" },
                  );
                  return;
                }
                return origPrepare(targetId);
              };
              const reqId = `r15-f1-${op.key}-req-p${maxPoolSize}-${suffix}`;
              let opResp: Awaited<ReturnType<typeof op.run>>;
              try {
                opResp = await op.run(bx, id, reqId);
              } finally {
                bx.instance.profileService.prepareProfileAuthority = origPrepare;
              }
              expect(fired, `${op.key}-p${maxPoolSize}:fired`).toBe(true);
              const opDb = await cx.instance.registryRepository!.lockDriver(id);
              const opProf =
                await cx.instance.profileRepository.findByDriverId(id);
              expect(opResp.profileUpdatedAt).toBe(opProf?.updatedAt);
              expect(opDb?.profileUpdatedAt).toBe(opProf?.updatedAt);
              assertBindings(
                `${op.key}-p${maxPoolSize}:resp`,
                opResp.deviceBindings,
                seededOp.reg0.bindingId,
                opReg1.bindingId,
              );
              assertBindings(
                `${op.key}-p${maxPoolSize}:db`,
                opDb?.deviceBindings,
                seededOp.reg0.bindingId,
                opReg1.bindingId,
              );
              if (op.actionName) {
                const opAudit = await findAudit(
                  new AuditLogRepository(bx.instance.database),
                  reqId,
                  op.actionName,
                );
                expect(opAudit?.oldValuesSummary).toMatchObject({
                  deviceBindingCount: 2,
                });
                expect(opAudit?.newValuesSummary).toMatchObject({
                  deviceBindingCount: 2,
                });
              }
            }
          }
        } finally {
          if (touchedDrivers.length > 0 && instances[0]) {
            await instances[0].database.query(
              "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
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
      120_000,
    );

    it(
      "keeps declared licensesValid distinct from expiry-derived invalidity across cross-instance renewals and same-millisecond explicit false",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];

        const spawn = async (label: string, maxPoolSize: number) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            label,
            label,
            {
              maxPoolSize,
              connectionTimeoutMillis: 5_000,
              persistAudit: true,
              enableRegistry: true,
            },
          );
          instances.push(instance);
          const session = new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instance.database)),
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
            instance.registryService!,
          );
          await session.onModuleInit();
          return { instance, session };
        };

        const seed = async (
          a: Awaited<ReturnType<typeof spawn>>,
          b: Awaited<ReturnType<typeof spawn>>,
          driverId: string,
          overrides?: {
            professionalDriverLicenseExpiry?: string;
            taxiDriverRegistrationExpiry?: string;
          },
        ) => {
          touchedDrivers.push(driverId);
          await a.instance.registryController!.createDriver(
            {
              driverId,
              name: "QA Initial",
              lifecycleStatus: "active",
              licensesValid: true,
              supportedServiceBuckets: ["standard_taxi"],
              licenseExpiry: "2030-12-31T00:00:00.000Z",
              professionalDriverLicenseExpiry:
                overrides?.professionalDriverLicenseExpiry ??
                "2030-12-31T00:00:00.000Z",
              taxiDriverRegistrationExpiry:
                overrides?.taxiDriverRegistrationExpiry ??
                "2030-12-31T00:00:00.000Z",
            },
            `r15-f2-init-${driverId}`,
          );
          const inv0 = await a.session.issueRegistrationInvitation({
            driverId,
          });
          await a.session.register({
            activationToken: inv0.activationToken,
            deviceId: `dev0-${driverId}`,
            deviceLabel: "Device 0",
          });
          await a.instance.profileService.updateProfile(driverId, {
            name: "QA Confirmed",
            phone: "test-02",
          });
          const inv1 = await b.session.issueRegistrationInvitation({
            driverId,
          });
          await b.session.register({
            activationToken: inv1.activationToken,
            deviceId: `dev1-${driverId}`,
            deviceLabel: "Device 1",
          });
        };

        const assertLicenseState = async (
          tag: string,
          driverId: string,
          c: Awaited<ReturnType<typeof spawn>>,
          resp: {
            licensesValid: boolean;
            dispatchEligible: boolean;
            eligibilityBlockedReasons: string[];
          },
          bucket: "standard_taxi" | "business_dispatch",
          expectValid: boolean,
        ) => {
          const dbRow =
            await c.instance.registryRepository!.lockDriver(driverId);
          const cById = (
            await c.instance.registryController!.listDrivers(
              `r15-f2-id-${tag}`,
              driverId,
            )
          ).data.items.find((d) => d.driverId === driverId);
          const cAll = (
            await c.instance.registryController!.listDrivers(
              `r15-f2-all-${tag}`,
            )
          ).data.items.find((d) => d.driverId === driverId);
          expect(resp.licensesValid, `${tag}:resp`).toBe(expectValid);
          expect(dbRow?.licensesValid, `${tag}:db`).toBe(expectValid);
          expect(cById?.licensesValid, `${tag}:cById`).toBe(expectValid);
          expect(cAll?.licensesValid, `${tag}:cAll`).toBe(expectValid);
          expect(resp.dispatchEligible, `${tag}:resp.elig`).toBe(expectValid);
          expect(cById?.dispatchEligible, `${tag}:cById.elig`).toBe(
            expectValid,
          );
          expect(
            c.instance.registryService!.getDriverAvailability(driverId, bucket),
            `${tag}:avail`,
          ).toBe(expectValid);
          if (expectValid) {
            expect(resp.eligibilityBlockedReasons).not.toContain(
              "licenses_invalid",
            );
            const inv2 = await c.session.issueRegistrationInvitation({
              driverId,
            });
            await expect(
              c.session.register({
                activationToken: inv2.activationToken,
                deviceId: `dev2-${driverId}`,
                deviceLabel: "Device 2",
              }),
            ).resolves.toMatchObject({ deviceId: `dev2-${driverId}` });
          } else {
            expect(resp.eligibilityBlockedReasons).toContain(
              "licenses_invalid",
            );
            const inv2 = await c.session.issueRegistrationInvitation({
              driverId,
            });
            await expect(
              c.session.register({
                activationToken: inv2.activationToken,
                deviceId: `dev2-${driverId}`,
                deviceLabel: "Device 2",
              }),
            ).rejects.toMatchObject({ code: "DRIVER_CERT_INVALID" });
          }
        };

        try {
          for (const maxPoolSize of [1, 2] as const) {
            // Part A: Real-time sequential expiry + cross-instance renewal/buckets/lifecycle + explicit false control.
            for (const mode of [
              "b_renew",
              "b_buckets_a_renew",
              "b_lifecycle_a_renew",
              "explicit_false_a_renew",
            ] as const) {
              const id = `drv-c060-r15-f2-rt-${mode}-p${maxPoolSize}-${suffix}`;
              const a = await spawn(`r15-f2-rt-${mode}-a-p${maxPoolSize}`, maxPoolSize);
              const b = await spawn(`r15-f2-rt-${mode}-b-p${maxPoolSize}`, maxPoolSize);
              const c = await spawn(`r15-f2-rt-${mode}-c-p${maxPoolSize}`, 2);
              await seed(a, b, id);
              let resp;
              if (mode === "b_renew") {
                await a.instance.registryController!.updateDriverLicenses(id, {
                  licenseExpiry: "2000-01-01T00:00:00.000Z",
                });
                resp = (
                  await b.instance.registryController!.updateDriverLicenses(
                    id,
                    { licenseExpiry: "2031-12-31T00:00:00.000Z" },
                  )
                ).data;
              } else if (mode === "b_buckets_a_renew") {
                await a.instance.registryController!.updateDriverLicenses(id, {
                  licenseExpiry: "2000-01-01T00:00:00.000Z",
                });
                await b.instance.registryController!.updateDriverServiceBuckets(
                  id,
                  { supportedServiceBuckets: ["business_dispatch"] },
                );
                resp = (
                  await a.instance.registryController!.updateDriverLicenses(
                    id,
                    { licenseExpiry: "2031-12-31T00:00:00.000Z" },
                  )
                ).data;
              } else if (mode === "b_lifecycle_a_renew") {
                await a.instance.registryController!.updateDriverLicenses(id, {
                  licenseExpiry: "2000-01-01T00:00:00.000Z",
                });
                await b.instance.registryController!.updateDriverLifecycle(id, {
                  lifecycleStatus: "active",
                });
                resp = (
                  await a.instance.registryController!.updateDriverLicenses(
                    id,
                    { licenseExpiry: "2031-12-31T00:00:00.000Z" },
                  )
                ).data;
              } else {
                await a.instance.registryController!.updateDriverLicenses(id, {
                  licensesValid: false,
                });
                resp = (
                  await b.instance.registryController!.updateDriverLicenses(
                    id,
                    { licenseExpiry: "2031-12-31T00:00:00.000Z" },
                  )
                ).data;
              }
              await assertLicenseState(
                `rt-${mode}-p${maxPoolSize}`,
                id,
                c,
                resp,
                mode === "b_buckets_a_renew"
                  ? "business_dispatch"
                  : "standard_taxi",
                mode !== "explicit_false_a_renew",
              );
            }

            // Part B: Natural expiry at 2031-01-01T12:00:00Z + reverse same-millisecond explicit false.
            for (const mode of [
              "nat_buckets",
              "nat_workstate",
              "nat_lifecycle",
              "same_ms_explicit_false",
            ] as const) {
              const id = `drv-c060-r15-f2-nat-${mode}-p${maxPoolSize}-${suffix}`;
              const a = await spawn(`r15-f2-nat-${mode}-a-p${maxPoolSize}`, maxPoolSize);
              const b = await spawn(`r15-f2-nat-${mode}-b-p${maxPoolSize}`, maxPoolSize);
              const c = await spawn(`r15-f2-nat-${mode}-c-p${maxPoolSize}`, 2);
              await seed(a, b, id, {
                professionalDriverLicenseExpiry: "2032-12-31T00:00:00.000Z",
                taxiDriverRegistrationExpiry: "2032-12-31T00:00:00.000Z",
              });
              vi.useFakeTimers({ toFake: ["Date"] });
              try {
                vi.setSystemTime(new Date("2031-01-01T12:00:00.000Z"));
                const initDb =
                  await c.instance.registryRepository!.lockDriver(id);
                const initList = (
                  await c.instance.registryController!.listDrivers(
                    `r15-f2-nat-init-${mode}-p${maxPoolSize}`,
                    id,
                  )
                ).data.items.find((d) => d.driverId === id);
                expect(initDb?.licensesValid).toBe(true);
                expect(initList?.licensesValid).toBe(false);

                if (mode === "nat_buckets") {
                  await b.instance.registryController!.updateDriverServiceBuckets(
                    id,
                    { supportedServiceBuckets: ["business_dispatch"] },
                  );
                } else if (mode === "nat_workstate") {
                  await b.instance.registryController!.updateDriverWorkState(
                    id,
                    { workState: "available" },
                  );
                } else if (mode === "nat_lifecycle") {
                  await b.instance.registryController!.updateDriverLifecycle(
                    id,
                    { lifecycleStatus: "active" },
                  );
                } else {
                  await a.instance.registryController!.updateDriverServiceBuckets(
                    id,
                    { supportedServiceBuckets: ["business_dispatch"] },
                  );
                  await b.instance.registryController!.updateDriverLicenses(
                    id,
                    { licensesValid: false },
                  );
                  const midDb =
                    await c.instance.registryRepository!.lockDriver(id);
                  expect(midDb?.licensesValid).toBe(false);
                }

                vi.advanceTimersByTime(5_000);
                const resp = (
                  await a.instance.registryController!.updateDriverLicenses(
                    id,
                    { licenseExpiry: "2031-12-31T00:00:00.000Z" },
                  )
                ).data;
                await assertLicenseState(
                  `nat-${mode}-p${maxPoolSize}`,
                  id,
                  c,
                  resp,
                  mode === "nat_buckets" || mode === "same_ms_explicit_false"
                    ? "business_dispatch"
                    : "standard_taxi",
                  mode !== "same_ms_explicit_false",
                );
              } finally {
                vi.useRealTimers();
              }
            }
          }
        } finally {
          if (touchedDrivers.length > 0 && instances[0]) {
            await instances[0].database.query(
              "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
            );
            await instances[0].database.query(
              "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
              [touchedDrivers],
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
      120_000,
    );

    it(
      "preserves committed deviceBindings and profileUpdatedAt when approving profile_correction renewals across warm/cold instances and pool sizes",
      async () => {
        const previousJwtSecret = process.env.JWT_SECRET;
        if (!previousJwtSecret) {
          process.env.JWT_SECRET =
            "c060_synthetic_test_jwt_secret_minimum_32_characters!";
        }
        const suffix = randomUUID().slice(0, 8);
        const touchedDrivers: string[] = [];
        const touchedFleetPartners: string[] = [];
        const instances: Awaited<ReturnType<typeof createInstance>>[] = [];

        const spawn = async (label: string, maxPoolSize: number) => {
          const instance = await createInstance(
            isolatedDatabaseUrl!,
            label,
            label,
            {
              maxPoolSize,
              connectionTimeoutMillis: 5_000,
              persistAudit: true,
              enableRegistry: true,
            },
          );
          instances.push(instance);
          const session = new DriverDeviceSessionService(
            new JwtAuthService(new IdentityRepository(instance.database)),
            instance.profileService,
            new DriverDeviceSessionRepository(instance.database),
            instance.registryService!,
          );
          await session.onModuleInit();
          const submissionRepository = new SupplySubmissionRepository(
            instance.database,
          );
          const submissionService = new SupplySubmissionService(
            submissionRepository,
            instance.registryService!,
            instance.audit,
          );
          await submissionService.onModuleInit();
          const reviewService = new SupplyReviewService(
            instance.registryService!,
            submissionRepository,
          );
          await reviewService.onModuleInit();
          return {
            instance,
            session,
            submissionRepository,
            submissionService,
            reviewService,
          };
        };

        const addSyntheticDoc = async (
          ctx: Awaited<ReturnType<typeof spawn>>,
          fleetPartnerId: string,
          submissionId: string,
          documentType: SupplyDocumentRecord["documentType"],
          effectiveFrom: string,
          effectiveUntil: string,
        ) => {
          const sub = ctx.submissionService.requireScopedSubmission(
            submissionId,
            fleetPartnerId,
          );
          const doc: SupplyDocumentRecord = {
            documentId: randomUUID(),
            fleetPartnerId,
            submissionId,
            documentType,
            fileObjectKey: `fleet-supply/${fleetPartnerId}/${submissionId}/${documentType}.pdf`,
            originalFileName: `${documentType}.pdf`,
            contentType: "application/pdf",
            fileSize: 1024,
            checksumSha256: "a".repeat(64),
            effectiveFrom,
            effectiveUntil,
            reviewStatus: "pending",
            reviewComment: null,
            uploadedBy: "fleet-manager-1",
            uploadedAt: new Date().toISOString(),
          };
          ctx.submissionService.replaceDocument(doc);
          ctx.submissionService.bumpRevisionForSubmission(sub);
          await ctx.submissionService.persistSubmissionAndDocuments(
            sub,
            ctx.submissionService.listDocumentsForSubmission(submissionId),
            "r16_upload_doc",
          );
        };

        const driverIdentityFor = (driverId: string) => ({
          authMode: "bootstrap_headers" as const,
          realm: "driver" as const,
          actorType: "driver_user" as const,
          actorId: driverId,
          tenantId: null,
          roleFamilies: ["driver" as const],
          roles: ["driver_user"],
          scopes: ["driver:read", "driver:write"],
          requestId: null,
        });

        try {
          for (const maxPoolSize of [1, 2] as const) {
            for (const mode of ["warm", "cold"] as const) {
              for (const getBeforeApprove of [false, true] as const) {
                const tag = `p${maxPoolSize}-${mode}-${getBeforeApprove ? "get" : "noget"}`;
                const fleetPartnerId = randomUUID();
                touchedFleetPartners.push(fleetPartnerId);
                const a = await spawn(`r16-${tag}-a`, maxPoolSize);
                let b: Awaited<ReturnType<typeof spawn>> | undefined;
                if (mode === "cold") {
                  b = await spawn(`r16-${tag}-b`, maxPoolSize);
                }

                const created = await a.submissionService.createDriverDraft(
                  fleetPartnerId,
                  "fleet-manager-1",
                  {
                    name: "QA Initial",
                    mobile: "0912888001",
                    professionalDriverLicenseNo: `PDL-${tag}-${suffix}`,
                    professionalDriverLicenseExpiry: "2030-12-31",
                    taxiDriverRegistrationNo: `REG-${tag}-${suffix}`,
                    taxiDriverRegistrationArea: "台北市",
                    taxiDriverRegistrationExpiry: "2030-12-31",
                    supportedServiceProductCodes: ["taxi_realtime"],
                    preferredVehicleSubmissionId: null,
                  },
                );
                const driverSubId = created.submission.submissionId;
                await addSyntheticDoc(
                  a,
                  fleetPartnerId,
                  driverSubId,
                  "professional_driver_license",
                  "2025-01-01",
                  "2030-12-31",
                );
                await addSyntheticDoc(
                  a,
                  fleetPartnerId,
                  driverSubId,
                  "taxi_driver_registration",
                  "2025-01-01",
                  "2030-12-31",
                );
                const dBefore =
                  await a.submissionService.getSupplySubmissionDetail(
                    fleetPartnerId,
                    driverSubId,
                  );
                await a.submissionService.submitSupplySubmission(
                  fleetPartnerId,
                  driverSubId,
                  "fleet-manager-1",
                  { expectedRevisionNo: dBefore.submission.revisionNo },
                );
                const dSub =
                  await a.submissionService.getSupplySubmissionDetail(
                    fleetPartnerId,
                    driverSubId,
                  );
                const dRev = await a.reviewService.startSubmissionReview(
                  driverSubId,
                  {
                    expectedRevisionNo: dSub.submission.revisionNo,
                    reasonCode: "manual_screening",
                  },
                  "platform-reviewer-1",
                );
                const approvedInit = await a.reviewService.approveSubmission(
                  driverSubId,
                  {
                    expectedRevisionNo: dRev.revisionNo,
                    reasonCode: "all_documents_valid",
                  },
                  "platform-reviewer-1",
                );
                const driverId = approvedInit.canonicalDriverId!;
                touchedDrivers.push(driverId);

                const inv0 = await a.session.issueRegistrationInvitation({
                  driverId,
                });
                const reg0 = await a.session.register({
                  activationToken: inv0.activationToken,
                  deviceId: `dev0-${tag}-${suffix}`,
                  deviceLabel: "Device 0",
                });
                await a.instance.profileController.updateProfile(
                  driverIdentityFor(driverId),
                  { name: "QA Confirmed", phone: "test-02", driverSurname: "陳" },
                  `r16-upd-${tag}-${suffix}`,
                );

                if (mode === "warm") {
                  b = await spawn(`r16-${tag}-b`, maxPoolSize);
                }
                const instB = b!;

                const renDraft = await a.submissionService.createRenewalDraft(
                  fleetPartnerId,
                  "fleet-manager-1",
                  {
                    submissionType: "profile_correction",
                    subjectDriverId: driverId,
                    driverDraft: {
                      professionalDriverLicenseExpiry: "2032-06-30",
                      taxiDriverRegistrationExpiry: "2032-06-30",
                    },
                  },
                );
                const renSubId = renDraft.submission.submissionId;
                await addSyntheticDoc(
                  a,
                  fleetPartnerId,
                  renSubId,
                  "professional_driver_license",
                  "2026-01-01",
                  "2032-06-30",
                );
                await addSyntheticDoc(
                  a,
                  fleetPartnerId,
                  renSubId,
                  "taxi_driver_registration",
                  "2026-01-01",
                  "2032-06-30",
                );
                const rBefore =
                  await a.submissionService.getSupplySubmissionDetail(
                    fleetPartnerId,
                    renSubId,
                  );
                await a.submissionService.submitSupplySubmission(
                  fleetPartnerId,
                  renSubId,
                  "fleet-manager-1",
                  { expectedRevisionNo: rBefore.submission.revisionNo },
                );
                const rSub =
                  await a.submissionService.getSupplySubmissionDetail(
                    fleetPartnerId,
                    renSubId,
                  );
                const rRev = await a.reviewService.startSubmissionReview(
                  renSubId,
                  {
                    expectedRevisionNo: rSub.submission.revisionNo,
                    reasonCode: "manual_screening",
                  },
                  "platform-reviewer-2",
                );

                const inv1 = await instB.session.issueRegistrationInvitation({
                  driverId,
                });
                const reg1 = await instB.session.register({
                  activationToken: inv1.activationToken,
                  deviceId: `dev1-${tag}-${suffix}`,
                  deviceLabel: "Device 1",
                });

                await a.instance.registryController!.updateDriverLicenses(
                  driverId,
                  { licenseExpiry: "2031-12-31T00:00:00.000Z" },
                  `r16-lic-${tag}-${suffix}`,
                );

                const preLock =
                  await a.instance.registryRepository!.lockDriver(driverId);
                const expectedProfile =
                  await a.instance.profileRepository.findByDriverId(driverId);
                const preMap = new Map(
                  (preLock?.deviceBindings ?? []).map((x) => [
                    x.bindingId,
                    x.status,
                  ]),
                );
                expect(preLock?.deviceBindings, `${tag}:preLock`).toHaveLength(
                  2,
                );
                expect(preMap.get(reg0.bindingId), `${tag}:preD0`).toBe(
                  "revoked",
                );
                expect(preMap.get(reg1.bindingId), `${tag}:preD1`).toBe(
                  "active",
                );

                if (getBeforeApprove) {
                  await instB.instance.profileController.getProfile(
                    driverIdentityFor(driverId),
                    `r16-get-${tag}-${suffix}`,
                  );
                }

                const approvedRen = await instB.reviewService.approveSubmission(
                  renSubId,
                  {
                    expectedRevisionNo: rRev.revisionNo,
                    reasonCode: "all_documents_valid",
                  },
                  "platform-reviewer-2",
                );
                expect(approvedRen.status, `${tag}:status`).toBe("approved");
                expect(approvedRen.canonicalDriverId, `${tag}:driverId`).toBe(
                  driverId,
                );

                const c = await spawn(`r16-${tag}-c`, 2);
                const aAfter =
                  await a.instance.registryRepository!.lockDriver(driverId);
                const bAfter = instB.instance
                  .registryService!.listDrivers()
                  .find((d) => d.driverId === driverId);
                const cList = (
                  await c.instance.registryController!.listDrivers(
                    `r16-lst-${tag}-${suffix}`,
                    driverId,
                  )
                ).data.items.find((d) => d.driverId === driverId);
                const cProfile = (
                  await c.instance.profileController.getProfile(
                    driverIdentityFor(driverId),
                    `r16-cget-${tag}-${suffix}`,
                  )
                ).data;
                const { rows: bindingRows } = await c.instance.database.query<{
                  binding_id: string;
                  status: string;
                }>(
                  "SELECT binding_id, status FROM iam.driver_device_bindings WHERE driver_id = $1",
                  [driverId],
                );

                for (const [who, row] of [
                  ["A", aAfter],
                  ["B", bAfter],
                  ["C", cList],
                ] as const) {
                  expect(row?.professionalDriverLicenseExpiry, `${tag}:${who}:profExp`).toBe(
                    "2032-06-30",
                  );
                  expect(row?.taxiDriverRegistrationExpiry, `${tag}:${who}:regExp`).toBe(
                    "2032-06-30",
                  );
                  expect(row?.licensesValid, `${tag}:${who}:licensesValid`).toBe(true);
                  expect(row?.profileUpdatedAt, `${tag}:${who}:profileUpdatedAt`).toBe(
                    expectedProfile?.updatedAt,
                  );
                  const bm = new Map(
                    (row?.deviceBindings ?? []).map((x) => [
                      x.bindingId,
                      x.status,
                    ]),
                  );
                  expect(row?.deviceBindings, `${tag}:${who}:count`).toHaveLength(2);
                  expect(bm.get(reg0.bindingId), `${tag}:${who}:D0`).toBe("revoked");
                  expect(bm.get(reg1.bindingId), `${tag}:${who}:D1`).toBe("active");
                }
                expect(cProfile).toMatchObject({
                  name: "QA Confirmed",
                  phone: "test-02",
                  driverSurname: "陳",
                });
                expect(bindingRows).toHaveLength(2);
                const sqlBindingMap = new Map(
                  bindingRows.map((row) => [row.binding_id, row.status]),
                );
                expect(sqlBindingMap.get(reg0.bindingId)).toBe("revoked");
                expect(sqlBindingMap.get(reg1.bindingId)).toBe("active");
              }
            }
          }

          // Rollback isolation: failing approval must not pollute warm B's shared profile/driver cache.
          const rbFleetPartnerId = randomUUID();
          touchedFleetPartners.push(rbFleetPartnerId);
          const rbA = await spawn("r16-rb-a", 1);
          const rbInitDraft = await rbA.submissionService.createDriverDraft(
            rbFleetPartnerId,
            "fleet-manager-1",
            {
              name: "QA Rollback",
              mobile: "0912888099",
              professionalDriverLicenseNo: `PDL-RB-${suffix}`,
              professionalDriverLicenseExpiry: "2030-12-31",
              taxiDriverRegistrationNo: `REG-RB-${suffix}`,
              taxiDriverRegistrationArea: "台北市",
              taxiDriverRegistrationExpiry: "2030-12-31",
              supportedServiceProductCodes: ["taxi_realtime"],
              preferredVehicleSubmissionId: null,
            },
          );
          const rbSubId = rbInitDraft.submission.submissionId;
          await addSyntheticDoc(
            rbA,
            rbFleetPartnerId,
            rbSubId,
            "professional_driver_license",
            "2025-01-01",
            "2030-12-31",
          );
          await addSyntheticDoc(
            rbA,
            rbFleetPartnerId,
            rbSubId,
            "taxi_driver_registration",
            "2025-01-01",
            "2030-12-31",
          );
          const rbBefore =
            await rbA.submissionService.getSupplySubmissionDetail(
              rbFleetPartnerId,
              rbSubId,
            );
          await rbA.submissionService.submitSupplySubmission(
            rbFleetPartnerId,
            rbSubId,
            "fleet-manager-1",
            { expectedRevisionNo: rbBefore.submission.revisionNo },
          );
          const rbSub = await rbA.submissionService.getSupplySubmissionDetail(
            rbFleetPartnerId,
            rbSubId,
          );
          const rbRev = await rbA.reviewService.startSubmissionReview(
            rbSubId,
            {
              expectedRevisionNo: rbSub.submission.revisionNo,
              reasonCode: "manual_screening",
            },
            "platform-reviewer-1",
          );
          const rbApproved = await rbA.reviewService.approveSubmission(
            rbSubId,
            {
              expectedRevisionNo: rbRev.revisionNo,
              reasonCode: "all_documents_valid",
            },
            "platform-reviewer-1",
          );
          const rbDriverId = rbApproved.canonicalDriverId!;
          touchedDrivers.push(rbDriverId);
          const rbInv0 = await rbA.session.issueRegistrationInvitation({
            driverId: rbDriverId,
          });
          await rbA.session.register({
            activationToken: rbInv0.activationToken,
            deviceId: `dev0-rb-${suffix}`,
            deviceLabel: "RB Device 0",
          });
          await rbA.instance.profileController.updateProfile(
            driverIdentityFor(rbDriverId),
            { name: "RB Confirmed", phone: "rb-01", driverSurname: "林" },
            `r16-rb-upd-${suffix}`,
          );
          const rbB = await spawn("r16-rb-b", 1);
          const rbPreCacheProfile =
            rbB.instance.profileService.findProfileForDriver(rbDriverId);
          const rbPreList = rbB.instance
            .registryService!.listDrivers()
            .find((d) => d.driverId === rbDriverId);
          const rbRenDraft = await rbA.submissionService.createRenewalDraft(
            rbFleetPartnerId,
            "fleet-manager-1",
            {
              submissionType: "profile_correction",
              subjectDriverId: rbDriverId,
              driverDraft: {
                professionalDriverLicenseExpiry: "2032-06-30",
                taxiDriverRegistrationExpiry: "2032-06-30",
              },
            },
          );
          const rbRenSubId = rbRenDraft.submission.submissionId;
          await addSyntheticDoc(
            rbA,
            rbFleetPartnerId,
            rbRenSubId,
            "professional_driver_license",
            "2026-01-01",
            "2032-06-30",
          );
          await addSyntheticDoc(
            rbA,
            rbFleetPartnerId,
            rbRenSubId,
            "taxi_driver_registration",
            "2026-01-01",
            "2032-06-30",
          );
          const rbRBefore =
            await rbA.submissionService.getSupplySubmissionDetail(
              rbFleetPartnerId,
              rbRenSubId,
            );
          await rbA.submissionService.submitSupplySubmission(
            rbFleetPartnerId,
            rbRenSubId,
            "fleet-manager-1",
            { expectedRevisionNo: rbRBefore.submission.revisionNo },
          );
          const rbRSub = await rbA.submissionService.getSupplySubmissionDetail(
            rbFleetPartnerId,
            rbRenSubId,
          );
          const rbRRev = await rbA.reviewService.startSubmissionReview(
            rbRenSubId,
            {
              expectedRevisionNo: rbRSub.submission.revisionNo,
              reasonCode: "manual_screening",
            },
            "platform-reviewer-2",
          );
          // Rebind D1 on A so DB diverges from rbB's warm cache, then force workflow persist failure.
          const rbInv1 = await rbA.session.issueRegistrationInvitation({
            driverId: rbDriverId,
          });
          await rbA.session.register({
            activationToken: rbInv1.activationToken,
            deviceId: `dev1-rb-${suffix}`,
            deviceLabel: "RB Device 1",
          });
          const persistSpy = vi
            .spyOn(rbB.submissionRepository, "persistSubmissionWorkflow")
            .mockRejectedValueOnce(new Error("r16-simulated-approval-rollback"));
          await expect(
            rbB.reviewService.approveSubmission(
              rbRenSubId,
              {
                expectedRevisionNo: rbRRev.revisionNo,
                reasonCode: "all_documents_valid",
              },
              "platform-reviewer-2",
            ),
          ).rejects.toThrow("r16-simulated-approval-rollback");
          persistSpy.mockRestore();

          expect(
            rbB.instance.profileService.findProfileForDriver(rbDriverId)
              ?.deviceBindings,
          ).toEqual(rbPreCacheProfile?.deviceBindings);
          expect(
            rbB.instance
              .registryService!.listDrivers()
              .find((d) => d.driverId === rbDriverId)?.deviceBindings,
          ).toEqual(rbPreList?.deviceBindings);
          expect(
            rbB.instance
              .registryService!.listDrivers()
              .find((d) => d.driverId === rbDriverId)
              ?.professionalDriverLicenseExpiry,
          ).toBe("2030-12-31");
        } finally {
          try {
            if (instances[0]) {
              if (touchedFleetPartners.length > 0) {
                await instances[0].database.query(
                  "DELETE FROM fleet.supply_review_events WHERE submission_id IN (SELECT submission_id FROM fleet.supply_submissions WHERE fleet_partner_id = ANY($1::text[]))",
                  [touchedFleetPartners],
                );
                await instances[0].database.query(
                  "DELETE FROM fleet.vehicle_fleet_affiliations WHERE source_submission_id IN (SELECT submission_id FROM fleet.supply_submissions WHERE fleet_partner_id = ANY($1::text[]))",
                  [touchedFleetPartners],
                );
                await instances[0].database.query(
                  "DELETE FROM fleet.supply_submissions WHERE fleet_partner_id = ANY($1::text[])",
                  [touchedFleetPartners],
                );
              }
              if (touchedDrivers.length > 0) {
                await instances[0].database.query(
                  "DELETE FROM iam.driver_refresh_families WHERE driver_id = ANY($1::text[])",
                  [touchedDrivers],
                );
                await instances[0].database.query(
                  "DELETE FROM iam.driver_device_bindings WHERE driver_id = ANY($1::text[])",
                  [touchedDrivers],
                );
                await instances[0].database.query(
                  "DELETE FROM iam.driver_device_invitations WHERE driver_id = ANY($1::text[])",
                  [touchedDrivers],
                );
                await instances[0].database.query(
                  "DELETE FROM reg.phase1_registry_drivers WHERE driver_id = ANY($1::text[])",
                  [touchedDrivers],
                );
                await instances[0].database.query(
                  "DELETE FROM ops.phase1_driver_profiles WHERE driver_id = ANY($1::text[])",
                  [touchedDrivers],
                );
              }
            }
          } finally {
            for (const instance of instances) {
              await instance.close();
            }
            if (previousJwtSecret === undefined) {
              delete process.env.JWT_SECRET;
            } else {
              process.env.JWT_SECRET = previousJwtSecret;
            }
          }
        }
      },
      120_000,
    );
  },
);
