import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { SandboxAdapter } from "../../src/modules/forwarder/sandbox.adapter";
import { PlatformPresenceController } from "../../src/modules/platform-presence/platform-presence.controller";
import { PlatformPresenceRepository } from "../../src/modules/platform-presence/platform-presence.repository";
import { PlatformPresenceService } from "../../src/modules/platform-presence/platform-presence.service";

// R6-H real-PG verification against production migrations
// (V0015/V0094 for ops.phase1_driver_matching_suppressions,
// V0017/V0097 for ops.phase1_platform_presence). Executed in hosted CI
// `product_api_unit` where DATABASE_URL is migrated; skipped locally per
// AGENTS.md VM restriction.
describe.skipIf(!process.env.DATABASE_URL)(
  "Driver ops instruction & platform suppression scoping against real PostgreSQL (R6-H)",
  () => {
    const databases: DatabaseService[] = [];
    const driverIds: string[] = [];
    const incidentIds: string[] = [];

    function trackDriver(id: string) {
      driverIds.push(id);
      return id;
    }

    function freshId(prefix: string) {
      return `${prefix}_${randomUUID().replace(/-/g, "")}`;
    }

    async function insertSuppression(
      database: DatabaseService,
      params: {
        sourceIncidentId: string;
        driverId: string;
        active: boolean;
        reasonCode: string;
        expiresAt: string;
        liftedAt: string | null;
        record: Record<string, unknown>;
      },
    ) {
      incidentIds.push(params.sourceIncidentId);
      await database.query(
        `INSERT INTO ops.phase1_driver_matching_suppressions (
           source_incident_id, driver_id, active, reason_code, expires_at, lifted_at, updated_at, record
         ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, now(), $7::jsonb)
         ON CONFLICT (source_incident_id) DO UPDATE SET
           driver_id = EXCLUDED.driver_id,
           active = EXCLUDED.active,
           reason_code = EXCLUDED.reason_code,
           expires_at = EXCLUDED.expires_at,
           lifted_at = EXCLUDED.lifted_at,
           updated_at = EXCLUDED.updated_at,
           record = EXCLUDED.record`,
        [
          params.sourceIncidentId,
          params.driverId,
          params.active,
          params.reasonCode,
          params.expiresAt,
          params.liftedAt,
          JSON.stringify(params.record),
        ],
      );
    }

    afterEach(async () => {
      const database = databases[0];
      try {
        if (database) {
          if (driverIds.length) {
            await database.query(
              "DELETE FROM ops.phase1_platform_presence WHERE driver_id = ANY($1::text[])",
              [driverIds],
            );
          }
          if (incidentIds.length) {
            await database.query(
              "DELETE FROM ops.phase1_driver_matching_suppressions WHERE source_incident_id = ANY($1::text[])",
              [incidentIds],
            );
          }
        }
      } finally {
        driverIds.length = 0;
        incidentIds.length = 0;
        await Promise.all(
          databases.splice(0).map((db) => db.onModuleDestroy()),
        );
      }
    });

    it("enforces effectiveStart/startsAt, platformCode, serviceBucket, and global holds through real PlatformPresenceRepository, Service, and Controller", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const repo = new PlatformPresenceRepository(database);
      const auditService = new AuditNotificationService();
      const service = new PlatformPresenceService(
        repo,
        undefined,
        undefined,
        new SandboxAdapter(),
        {
          driverSelfServiceBinding: {
            forwarder_sandbox: true,
          },
        },
      );
      const controller = new PlatformPresenceController(service, auditService);

      const driverId = trackDriver(freshId("drv_pg_r6h"));
      const boundSandbox = await service.bindAccount(
        driverId,
        "forwarder_sandbox",
        null,
      );
      await repo.upsert({
        driverId,
        platformCode: "grab_taiwan",
        accountId: "grab-pg-acct-1",
        status: "offline",
        eligibility: "eligible",
        tokenExpiresAt: null,
        reauthRequired: false,
        lastOnlineAt: null,
        lastOfflineAt: null,
        lastHeartbeatAt: null,
        updatedAt: new Date().toISOString(),
      });

      const futureExp = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const futureStart = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      const pastStart = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const pastExp = new Date(Date.now() - 60 * 60 * 1000).toISOString();

      // 1) Future startsAt with empty effectiveStart -> NOT active in SQL OR service
      const futStartsAtId = freshId("inc_pg_startsat");
      await insertSuppression(database, {
        sourceIncidentId: futStartsAtId,
        driverId,
        active: true,
        reasonCode: "external_platform_suspension",
        expiresAt: futureExp,
        liftedAt: null,
        record: {
          sourceIncidentId: futStartsAtId,
          driverId,
          active: true,
          reasonCode: "external_platform_suspension",
          platformCode: "grab_taiwan",
          effectiveStart: "",
          startsAt: futureStart,
          expiresAt: futureExp,
          liftedAt: null,
        },
      });
      expect(
        await repo.hasActiveIncidentHold(driverId, { platformCode: "grab_taiwan" }),
      ).toBe(false);
      const summaryFuture = await controller.getSummary(
        {
          actorType: "driver_user",
          actorId: driverId,
          tenantId: null,
          realm: "driver",
          authMode: "jwt_bearer",
          roleFamilies: ["driver"],
          roles: ["driver"],
          scopes: ["driver:read", "driver:write"],
          requestId: "req-pg-r6h-future",
        },
        driverId,
        "req-pg-r6h-future",
      );
      expect(
        summaryFuture.data.presences.find((p) => p.platformCode === "grab_taiwan")
          ?.bindingState,
      ).toBe("bound_offline");
      expect(
        summaryFuture.data.presences.find(
          (p) => p.platformCode === "forwarder_sandbox",
        )?.bindingState,
      ).toBe("bound_offline");

      // 2) Active grab_taiwan hold with past startsAt -> holds ONLY grab_taiwan, allows forwarder_sandbox online
      const activeGrabId = freshId("inc_pg_grab");
      await insertSuppression(database, {
        sourceIncidentId: activeGrabId,
        driverId,
        active: true,
        reasonCode: "external_platform_suspension",
        expiresAt: futureExp,
        liftedAt: null,
        record: {
          sourceIncidentId: activeGrabId,
          driverId,
          active: true,
          reasonCode: "external_platform_suspension",
          platformCode: "grab_taiwan",
          startsAt: pastStart,
          expiresAt: futureExp,
          liftedAt: null,
        },
      });
      expect(
        await repo.hasActiveIncidentHold(driverId, { platformCode: "grab_taiwan" }),
      ).toBe(true);
      expect(
        await repo.hasActiveIncidentHold(driverId, {
          platformCode: "forwarder_sandbox",
        }),
      ).toBe(false);
      expect(await repo.hasActiveIncidentHold(driverId)).toBe(false);

      const summaryActiveGrab = await controller.getSummary(
        {
          actorType: "driver_user",
          actorId: driverId,
          tenantId: null,
          realm: "driver",
          authMode: "jwt_bearer",
          roleFamilies: ["driver"],
          roles: ["driver"],
          scopes: ["driver:read", "driver:write"],
          requestId: "req-pg-r6h-active-grab",
        },
        driverId,
        "req-pg-r6h-active-grab",
      );
      expect(
        summaryActiveGrab.data.presences.find(
          (p) => p.platformCode === "grab_taiwan",
        )?.bindingState,
      ).toBe("incident_hold");
      expect(
        summaryActiveGrab.data.presences.find(
          (p) => p.platformCode === "forwarder_sandbox",
        )?.bindingState,
      ).toBe("bound_offline");

      const sandboxOnline = await service.setOnline(
        driverId,
        "forwarder_sandbox",
        undefined,
        {
          expectedAccountId: boundSandbox.accountId,
          expectedBindingEpoch: boundSandbox.bindingEpoch ?? null,
          enforceDriverSelfService: true,
        },
      );
      expect(sandboxOnline.bindingState).toBe("bound_online");
      const sandboxOffline = await service.setOffline(
        driverId,
        "forwarder_sandbox",
        {
          expectedAccountId: sandboxOnline.accountId,
          expectedBindingEpoch: sandboxOnline.bindingEpoch ?? null,
          enforceDriverSelfService: true,
        },
      );

      // 3) serviceBucket scoping
      const bucketId = freshId("inc_pg_bucket");
      await insertSuppression(database, {
        sourceIncidentId: bucketId,
        driverId,
        active: true,
        reasonCode: "manual_ops_hold",
        expiresAt: futureExp,
        liftedAt: null,
        record: {
          sourceIncidentId: bucketId,
          driverId,
          active: true,
          reasonCode: "manual_ops_hold",
          platformCode: "forwarder_sandbox",
          serviceBucket: "business_dispatch",
          expiresAt: futureExp,
          liftedAt: null,
        },
      });
      expect(
        await repo.hasActiveIncidentHold(driverId, {
          platformCode: "forwarder_sandbox",
          serviceBucket: "business_dispatch",
        }),
      ).toBe(true);
      expect(
        await repo.hasActiveIncidentHold(driverId, {
          platformCode: "forwarder_sandbox",
          serviceBucket: "standard_taxi",
        }),
      ).toBe(false);

      // 4) Expired & DRIVER_ON_LEAVE rows are ignored by hasActiveIncidentHold
      const expiredId = freshId("inc_pg_exp");
      await insertSuppression(database, {
        sourceIncidentId: expiredId,
        driverId,
        active: true,
        reasonCode: "incident",
        expiresAt: pastExp,
        liftedAt: null,
        record: {
          sourceIncidentId: expiredId,
          driverId,
          active: true,
          reasonCode: "incident",
          expiresAt: pastExp,
          liftedAt: null,
        },
      });
      const leaveId = freshId("leave_pg_row");
      await insertSuppression(database, {
        sourceIncidentId: leaveId,
        driverId,
        active: true,
        reasonCode: "DRIVER_ON_LEAVE",
        expiresAt: futureExp,
        liftedAt: null,
        record: {
          sourceIncidentId: leaveId,
          driverId,
          active: true,
          reasonCode: "DRIVER_ON_LEAVE",
          expiresAt: futureExp,
          liftedAt: null,
        },
      });
      expect(await repo.hasActiveIncidentHold(driverId)).toBe(false);

      // 5) Global incident hold blocks both platforms
      const globalId = freshId("inc_pg_global");
      await insertSuppression(database, {
        sourceIncidentId: globalId,
        driverId,
        active: true,
        reasonCode: "incident",
        expiresAt: futureExp,
        liftedAt: null,
        record: {
          sourceIncidentId: globalId,
          driverId,
          active: true,
          reasonCode: "incident",
          expiresAt: futureExp,
          liftedAt: null,
        },
      });
      expect(await repo.hasActiveIncidentHold(driverId)).toBe(true);
      await expect(
        service.setOnline(driverId, "forwarder_sandbox", undefined, {
          expectedAccountId: sandboxOffline.accountId,
          expectedBindingEpoch: sandboxOffline.bindingEpoch ?? null,
          enforceDriverSelfService: true,
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: "PLATFORM_INCIDENT_HOLD",
      });
    });
  },
);
