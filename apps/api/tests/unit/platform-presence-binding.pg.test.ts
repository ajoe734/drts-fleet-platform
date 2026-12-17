import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { DatabaseService } from "../../src/common/db";
import { SandboxAdapter } from "../../src/modules/forwarder/sandbox.adapter";
import { PlatformPresenceRepository } from "../../src/modules/platform-presence/platform-presence.repository";
import { PlatformPresenceService } from "../../src/modules/platform-presence/platform-presence.service";

// DRIVER-PLATFORM-BINDING-STATES-20261209 retry 2, findings #2/#3/#4: the
// first retry's review asked for real-PG coverage (persistence, re-read,
// the unbind-vs-online race, and write/read failure propagation) against
// the production migrations (V0017/V0097 for ops.phase1_platform_presence,
// V0015 for ops.phase1_driver_matching_suppressions) and the production
// PlatformPresenceRepository -- not the in-memory fallback the rest of
// this task's unit tests exercise. This VM has no local Postgres/Docker
// (AGENTS.md VM restriction) and cannot run this file; it runs in the
// existing hosted CI job `product_api_unit` (.github/workflows/ci.yml),
// which already migrates the schema and sets DATABASE_URL before
// `pnpm --filter @drts/api exec vitest run`, the same job that already
// runs the repo's other `*.pg.test.ts` files.
describe.skipIf(!process.env.DATABASE_URL)(
  "PlatformPresenceService against the real schema (DRIVER-PLATFORM-BINDING-STATES-20261209)",
  () => {
    const databases: DatabaseService[] = [];
    const driverIds: string[] = [];
    const incidentIds: string[] = [];

    function makeService(database: DatabaseService) {
      const repo = new PlatformPresenceRepository(database);
      return new PlatformPresenceService(
        repo,
        undefined,
        undefined,
        new SandboxAdapter(),
      );
    }

    function trackDriver(id: string) {
      driverIds.push(id);
      return id;
    }

    function freshId(prefix: string) {
      return `${prefix}_${randomUUID().replace(/-/g, "")}`;
    }

    // Replaces `database.query` with a one-shot interceptor that throws the
    // next time a query's SQL text matches `match`, then restores the real
    // query function -- so exactly one targeted call fails and every other
    // read/write (including on an unrelated table) behaves normally. This
    // mocks only the DB transport boundary, never the service/repository
    // logic under test.
    function failNextQueryMatching(database: DatabaseService, match: string) {
      const original = database.query.bind(database);
      (database as unknown as { query: typeof database.query }).query = (async (
        text: string,
        values?: readonly unknown[],
      ) => {
        if (typeof text === "string" && text.includes(match)) {
          (database as unknown as { query: typeof database.query }).query =
            original;
          throw new Error(`injected failure for query matching "${match}"`);
        }
        return original(text, values);
      }) as typeof database.query;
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

    it("persists a bind through the real repository and rereads it with a fresh instance", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const service = makeService(database);
      const driverId = trackDriver(freshId("drv_pg_bind"));

      const bound = await service.bindAccount(
        driverId,
        "forwarder_sandbox",
        null,
      );
      expect(bound.bindingState).toBe("bound_offline");

      // Fresh repository/service instance against the same DB: proves the
      // write really landed on the production schema, not an in-process
      // cache.
      const reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          accountId: bound.accountId,
          bindingState: "bound_offline",
        }),
      );
    });

    it("does not let concurrent cross-instance online/offline/busy/heartbeat resurrect an unbound account on the real schema", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const service1 = makeService(database);
      const service2 = makeService(database);
      const driverId = trackDriver(freshId("drv_pg_race"));

      // First: concurrent Promise.allSettled across two separate service instances.
      // Either ordering on the DB pool is valid (online-then-unbind or
      // unbind-then-online-rejected-409), and the final DB row must be unbound
      // and offline without resurrection.
      await service1.bindAccount(driverId, "forwarder_sandbox", null);
      const [unbindResult, onlineResult] = await Promise.allSettled([
        service1.unbindAccount(driverId, "forwarder_sandbox"),
        service2.setOnline(driverId, "forwarder_sandbox"),
      ]);
      expect(unbindResult.status).toBe("fulfilled");
      if (onlineResult.status === "rejected") {
        expect(onlineResult.reason).toMatchObject({
          status: 409,
          code: "PLATFORM_ACCOUNT_NOT_BOUND",
        });
      }
      const afterConcurrent = await makeService(database).summary(driverId);
      expect(afterConcurrent.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          accountId: null,
          status: "offline",
          bindingState: "not_bound",
        }),
      );

      // Second: deterministic cross-instance interleaving where service2 reads
      // the bound row, then its conditional UPDATE is delayed until service1's
      // unbind commits on real PostgreSQL -- proving SQL atomicity protects
      // against stale online/offline/busy/heartbeat writes.
      for (const action of ["online", "offline", "busy", "heartbeat"] as const) {
        await service1.bindAccount(driverId, "forwarder_sandbox", null);
        const originalQuery = database.query.bind(database);
        let delayNextUpdate = true;
        let updateArrived!: () => void;
        const updateArrivedPromise = new Promise<void>((resolve) => {
          updateArrived = resolve;
        });
        let releaseUpdate!: () => void;
        const releaseUpdatePromise = new Promise<void>((resolve) => {
          releaseUpdate = resolve;
        });

        (database as unknown as { query: typeof database.query }).query = (async (
          text: string,
          values?: readonly unknown[],
        ) => {
          if (
            delayNextUpdate &&
            typeof text === "string" &&
            text.includes("UPDATE ops.phase1_platform_presence") &&
            !text.includes("account_id = NULL")
          ) {
            delayNextUpdate = false;
            (database as unknown as { query: typeof database.query }).query =
              originalQuery;
            updateArrived();
            await releaseUpdatePromise;
          }
          return originalQuery(text, values);
        }) as typeof database.query;

        const delayedPromise =
          action === "online"
            ? service2.setOnline(driverId, "forwarder_sandbox")
            : action === "offline"
              ? service2.setOffline(driverId, "forwarder_sandbox")
              : action === "busy"
                ? service2.setBusy(driverId, "forwarder_sandbox")
                : service2.recordHeartbeat(driverId, "forwarder_sandbox");

        await updateArrivedPromise;
        await service1.unbindAccount(driverId, "forwarder_sandbox");
        releaseUpdate();

        if (action === "heartbeat") {
          await expect(delayedPromise).resolves.toBeNull();
        } else {
          await expect(delayedPromise).rejects.toMatchObject({
            status: 409,
            code: "PLATFORM_ACCOUNT_NOT_BOUND",
          });
        }

        const reread = await makeService(database).summary(driverId);
        expect(reread.presences).toContainEqual(
          expect.objectContaining({
            platformCode: "forwarder_sandbox",
            accountId: null,
            status: "offline",
            bindingState: "not_bound",
          }),
        );
      }
    });

    it("does not let delayed cross-instance heartbeat or online revert a same-account rebind or offline transition on real PG", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const service1 = makeService(database);
      const service2 = makeService(database);
      const driverId = trackDriver(freshId("drv_pg_rebind_hb"));
      const expiry = new Date(Date.now() + 90 * 60 * 60 * 1000).toISOString();

      function interceptNextPresenceUpdate() {
        const originalQuery = database.query.bind(database);
        let delayNext = true;
        let arrived!: () => void;
        const arrivedPromise = new Promise<void>((resolve) => {
          arrived = resolve;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>((resolve) => {
          release = resolve;
        });
        (database as unknown as { query: typeof database.query }).query = (async (
          text: string,
          values?: readonly unknown[],
        ) => {
          if (
            delayNext &&
            typeof text === "string" &&
            text.includes("UPDATE ops.phase1_platform_presence")
          ) {
            delayNext = false;
            (database as unknown as { query: typeof database.query }).query =
              originalQuery;
            arrived();
            await releasePromise;
          }
          return originalQuery(text, values);
        }) as typeof database.query;
        return { arrivedPromise, release };
      }

      // 1) Delayed heartbeat across unbind + immediate same-account rebind (sandbox-<driverId>)
      await service1.bindAccount(driverId, "forwarder_sandbox", null);
      await service1.setOnline(driverId, "forwarder_sandbox", expiry);

      const hbIntercept = interceptNextPresenceUpdate();
      const delayedHb = service2.recordHeartbeat(driverId, "forwarder_sandbox");
      await hbIntercept.arrivedPromise;

      await service1.unbindAccount(driverId, "forwarder_sandbox");
      const rebound = await service1.bindAccount(driverId, "forwarder_sandbox", null);
      expect(rebound.accountId).toBe(`sandbox-${driverId}`);
      expect(rebound.bindingState).toBe("bound_offline");

      hbIntercept.release();
      await expect(delayedHb).resolves.toBeNull();

      let reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          accountId: `sandbox-${driverId}`,
          status: "offline",
          bindingState: "bound_offline",
          tokenExpiresAt: null,
          lastHeartbeatAt: null,
          lastOnlineAt: null,
        }),
      );

      // 2) Delayed heartbeat across setOffline must not restore online status
      await service1.setOnline(driverId, "forwarder_sandbox", expiry);
      const hbOfflineIntercept = interceptNextPresenceUpdate();
      const delayedHbOffline = service2.recordHeartbeat(driverId, "forwarder_sandbox");
      await hbOfflineIntercept.arrivedPromise;
      await service1.setOffline(driverId, "forwarder_sandbox");
      hbOfflineIntercept.release();
      await expect(delayedHbOffline).resolves.toBeNull();

      reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          status: "offline",
          bindingState: "bound_offline",
        }),
      );

      // 3) Delayed setOnline across unbind + same-account rebind must reject 409
      await service1.setOnline(driverId, "forwarder_sandbox", expiry);
      const onlineIntercept = interceptNextPresenceUpdate();
      const delayedOnline = service2.setOnline(driverId, "forwarder_sandbox", expiry);
      await onlineIntercept.arrivedPromise;
      await service1.unbindAccount(driverId, "forwarder_sandbox");
      await service1.bindAccount(driverId, "forwarder_sandbox", null);
      onlineIntercept.release();
      await expect(delayedOnline).rejects.toMatchObject({
        status: 409,
        code: "PLATFORM_BINDING_CHANGED",
      });

      reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          accountId: `sandbox-${driverId}`,
          status: "offline",
          bindingState: "bound_offline",
          tokenExpiresAt: null,
          lastHeartbeatAt: null,
          lastOnlineAt: null,
        }),
      );
    });

    it("does not let delayed same-account bind retry overwrite offline, nor delayed online(no expiry)/offline/busy overwrite expired reauth_required on real PG, and rejects invalid tokenExpiresAt", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const service1 = makeService(database);
      const driverId = trackDriver(freshId("drv_pg_same_epoch"));
      const futureExpiry = new Date(Date.now() + 100 * 60 * 60 * 1000).toISOString();
      const expiredExpiry = new Date(Date.now() - 60 * 60 * 1000).toISOString();

      const baseAdapter = new SandboxAdapter();
      function makePausingBindService(db: DatabaseService) {
        let pause = true;
        let arrived!: () => void;
        const arrivedPromise = new Promise<void>((r) => { arrived = r; });
        let release!: () => void;
        const releasePromise = new Promise<void>((r) => { release = r; });
        const pausingAdapter = {
          platformCode: baseAdapter.platformCode,
          bindAccount: async (input: { driverId: string; accountId?: string | null }) => {
            const res = await baseAdapter.bindAccount(input);
            if (pause) {
              pause = false;
              arrived();
              await releasePromise;
            }
            return res;
          },
          unbindAccount: baseAdapter.unbindAccount.bind(baseAdapter),
        } as unknown as SandboxAdapter;
        return {
          service: new PlatformPresenceService(
            new PlatformPresenceRepository(db),
            undefined,
            undefined,
            pausingAdapter,
          ),
          arrivedPromise,
          release,
        };
      }

      // 1) Delayed same-account bindAccount retry must not revert setOffline on real PG.
      await service1.bindAccount(driverId, "forwarder_sandbox", null);
      await service1.setOnline(driverId, "forwarder_sandbox", futureExpiry);

      const bindPause1 = makePausingBindService(database);
      const delayedBindRetry = bindPause1.service.bindAccount(
        driverId,
        "forwarder_sandbox",
        null,
      );
      await bindPause1.arrivedPromise;
      await service1.setOffline(driverId, "forwarder_sandbox");
      bindPause1.release();
      const retryResult = await delayedBindRetry;
      expect(retryResult.status).toBe("offline");
      expect(retryResult.bindingState).toBe("bound_offline");

      let reread = await makeService(database).summary(driverId);
      const afterOffline = reread.presences.find(
        (p) => p.platformCode === "forwarder_sandbox",
      );
      expect(afterOffline).toMatchObject({
        status: "offline",
        bindingState: "bound_offline",
      });
      expect(afterOffline?.lastOfflineAt).not.toBeNull();

      // 2) Delayed same-epoch bindAccount retry / online(no expiry) / offline / busy
      // must not overwrite a concurrent setOnline(expired) back to T+100h / reauthRequired=false.
      for (const action of ["bind", "online", "offline", "busy"] as const) {
        await service1.setOnline(driverId, "forwarder_sandbox", futureExpiry);
        const service2 = makeService(database);

        if (action === "bind") {
          const bindPause2 = makePausingBindService(database);
          const delayed = bindPause2.service.bindAccount(driverId, "forwarder_sandbox", null);
          await bindPause2.arrivedPromise;
          await service1.setOnline(driverId, "forwarder_sandbox", expiredExpiry);
          bindPause2.release();
          const res = await delayed;
          expect(res.bindingState).toBe("reauth_required");
        } else {
          const originalQuery = database.query.bind(database);
          let delayNext = true;
          let arrived!: () => void;
          const arrivedPromise = new Promise<void>((r) => { arrived = r; });
          let release!: () => void;
          const releasePromise = new Promise<void>((r) => { release = r; });
          (database as unknown as { query: typeof database.query }).query = (async (
            text: string,
            values?: readonly unknown[],
          ) => {
            if (
              delayNext &&
              typeof text === "string" &&
              text.includes("UPDATE ops.phase1_platform_presence")
            ) {
              delayNext = false;
              (database as unknown as { query: typeof database.query }).query = originalQuery;
              arrived();
              await releasePromise;
            }
            return originalQuery(text, values);
          }) as typeof database.query;

          const delayed =
            action === "online"
              ? service2.setOnline(driverId, "forwarder_sandbox")
              : action === "offline"
                ? service2.setOffline(driverId, "forwarder_sandbox")
                : service2.setBusy(driverId, "forwarder_sandbox");
          await arrivedPromise;
          await service1.setOnline(driverId, "forwarder_sandbox", expiredExpiry);
          release();
          const res = await delayed;
          expect(res.bindingState).toBe("reauth_required");
        }

        reread = await makeService(database).summary(driverId);
        expect(reread.presences).toContainEqual(
          expect.objectContaining({
            platformCode: "forwarder_sandbox",
            tokenExpiresAt: expiredExpiry,
            reauthRequired: true,
            bindingState: "reauth_required",
            canReceiveOrders: false,
          }),
        );
      }

      // 3) Invalid tokenExpiresAt must reject 400 before DB write and keep reauth_required intact.
      await expect(
        service1.setOnline(driverId, "forwarder_sandbox", "not-a-date"),
      ).rejects.toMatchObject({
        status: 400,
        code: "INVALID_TOKEN_EXPIRES_AT",
      });
      reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: expiredExpiry,
          reauthRequired: true,
          bindingState: "reauth_required",
          canReceiveOrders: false,
        }),
      );

      // 4) Delayed same-account bindAccount retry across unbind must reject 409 and never
      // resurrect an unbound custom account on real PG, while fresh re-bind & active retry work.
      const customDriverId = trackDriver(freshId("drv_pg_unbind_retry"));
      await service1.bindAccount(
        customDriverId,
        "forwarder_sandbox",
        "custom-sandbox-binding",
      );
      const bindPauseUnbind = makePausingBindService(database);
      const delayedRetryAcrossUnbind = bindPauseUnbind.service.bindAccount(
        customDriverId,
        "forwarder_sandbox",
        null,
      );
      await bindPauseUnbind.arrivedPromise;
      await service1.unbindAccount(customDriverId, "forwarder_sandbox");
      bindPauseUnbind.release();
      await expect(delayedRetryAcrossUnbind).rejects.toMatchObject({
        status: 409,
        code: "PLATFORM_ACCOUNT_NOT_BOUND",
      });

      const rereadAfterUnbind = await makeService(database).summary(customDriverId);
      const unboundRow = rereadAfterUnbind.presences.find(
        (p) => p.platformCode === "forwarder_sandbox",
      );
      expect(unboundRow).toMatchObject({
        accountId: null,
        bindingState: "not_bound",
      });
      const driverCatalogAfterUnbind = await makeService(database).summaryWithBindableCatalog(
        customDriverId,
      );
      expect(driverCatalogAfterUnbind.presences).toEqual([]);
      expect(driverCatalogAfterUnbind.bindablePlatforms).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          accountId: null,
          bindingState: "not_bound",
        }),
      );

      // Fresh re-bind after unbind assigns sandbox-<driverId>, and active retry remains idempotent.
      const freshRebind = await service1.bindAccount(
        customDriverId,
        "forwarder_sandbox",
        null,
      );
      expect(freshRebind).toMatchObject({
        accountId: `sandbox-${customDriverId}`,
        bindingState: "bound_offline",
      });
      const activeRetry = await service1.bindAccount(
        customDriverId,
        "forwarder_sandbox",
        null,
      );
      expect(activeRetry).toMatchObject({
        accountId: `sandbox-${customDriverId}`,
        bindingState: "bound_offline",
      });
    });

    it("fails the bind instead of reporting success when the persistence write fails", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const service = makeService(database);
      const driverId = trackDriver(freshId("drv_pg_writefail"));

      failNextQueryMatching(database, "INSERT INTO ops.phase1_platform_presence");

      await expect(
        service.bindAccount(driverId, "forwarder_sandbox", null),
      ).rejects.toThrow(/injected failure/);

      // The write failure must not be reported as a quiet "not bound"; the
      // driver stays with no record at all, not a corrupted partial write.
      const reread = await makeService(database).summary(driverId);
      expect(
        reread.presences.find((p) => p.platformCode === "forwarder_sandbox"),
      ).toBeUndefined();
    });

    it("fails unbind instead of reporting success, and leaves the bound account untouched, when the persistence write fails", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const service = makeService(database);
      const driverId = trackDriver(freshId("drv_pg_unbindfail"));
      const bound = await service.bindAccount(
        driverId,
        "forwarder_sandbox",
        null,
      );

      failNextQueryMatching(database, "UPDATE ops.phase1_platform_presence");

      await expect(
        service.unbindAccount(driverId, "forwarder_sandbox"),
      ).rejects.toThrow(/injected failure/);

      const reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          accountId: bound.accountId,
          bindingState: "bound_offline",
        }),
      );
    });

    it("fails the read instead of reporting not_bound when the presence read fails", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const service = makeService(database);
      const driverId = trackDriver(freshId("drv_pg_readfail"));
      await service.bindAccount(driverId, "forwarder_sandbox", null);

      failNextQueryMatching(database, "FROM ops.phase1_platform_presence");

      await expect(service.summary(driverId)).rejects.toThrow(
        /injected failure/,
      );
    });

    it("derives incident_hold from an active, unlifted, unexpired suppression distinct from DRIVER_ON_LEAVE, clears on lift/expiry, and leaves other drivers unaffected", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const service = makeService(database);
      const driverId = trackDriver(freshId("drv_pg_incident"));
      const otherDriverId = trackDriver(freshId("drv_pg_incident_other"));
      await service.bindAccount(driverId, "forwarder_sandbox", null);
      await service.bindAccount(otherDriverId, "forwarder_sandbox", null);

      // source_incident_id's FK to ops.phase1_incidents was dropped in
      // V0094 (to allow leave-originated suppressions keyed by leaveId
      // instead of a real incident), so no ops.phase1_incidents row is
      // required here.
      const incidentId = freshId("inc_pg");
      incidentIds.push(incidentId);
      const now = new Date();

      async function setSuppression(
        active: boolean,
        liftedAt: string | null,
        expiresAt: string,
        reasonCode = "incident",
      ) {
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
            incidentId,
            driverId,
            active,
            reasonCode,
            expiresAt,
            liftedAt,
            JSON.stringify({ active, reasonCode }),
          ],
        );
      }

      // Active, unlifted, unexpired: incident_hold.
      await setSuppression(
        true,
        null,
        new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
      );
      let summary = await makeService(database).summary(driverId);
      expect(summary.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          bindingState: "incident_hold",
        }),
      );
      const otherSummary = await makeService(database).summary(otherDriverId);
      expect(otherSummary.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          bindingState: "bound_offline",
        }),
      );

      // Lifted: cleared.
      await setSuppression(
        true,
        now.toISOString(),
        new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
      );
      summary = await makeService(database).summary(driverId);
      expect(summary.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          bindingState: "bound_offline",
        }),
      );

      // Re-activated, then expired: cleared.
      await setSuppression(
        true,
        null,
        new Date(now.getTime() - 60 * 1000).toISOString(),
      );
      summary = await makeService(database).summary(driverId);
      expect(summary.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          bindingState: "bound_offline",
        }),
      );

      // A DRIVER_ON_LEAVE suppression on the same table must never be read
      // as incident_hold -- it is the driver-leave authority's own signal
      // (surfaced as "suspended" via DriverLeaveService, not this query).
      await setSuppression(
        true,
        null,
        new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
        "DRIVER_ON_LEAVE",
      );
      summary = await makeService(database).summary(driverId);
      expect(summary.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          bindingState: "bound_offline",
        }),
      );
    });

    it("rejects stale expectedAccountId/expectedBindingEpoch unbind on real PG across different-account and same-account rebinds, preserving the newer binding", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const service = makeService(database);
      const driverId = trackDriver(freshId("drv_pg_expected_binding"));

      // 1) Bind A -> read epoch E1 -> unbind -> bind B -> stale unbind(A, E1) rejected 409 PLATFORM_BINDING_CHANGED
      const boundA = await service.bindAccount(
        driverId,
        "forwarder_sandbox",
        "sandbox-A1234",
      );
      expect(boundA.bindingEpoch).toBeTruthy();
      expect(boundA.maskedAccountId).toBe("sa••••1234");

      await service.unbindAccount(driverId, "forwarder_sandbox", {
        expectedAccountId: "sandbox-A1234",
        expectedBindingEpoch: boundA.bindingEpoch,
        reason: "換綁另一個帳號",
      });
      const boundB = await service.bindAccount(
        driverId,
        "forwarder_sandbox",
        "sandbox-B5678",
      );

      await expect(
        service.unbindAccount(driverId, "forwarder_sandbox", {
          expectedAccountId: "sandbox-A1234",
          expectedBindingEpoch: boundA.bindingEpoch,
          reason: "舊畫面解綁",
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: "PLATFORM_BINDING_CHANGED",
      });

      let reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          accountId: "sandbox-B5678",
          bindingEpoch: boundB.bindingEpoch,
          bindingState: "bound_offline",
        }),
      );

      // 2) Unbind B with blank reason rejected 400; valid unbind succeeds -> rebind A (new epoch E3) -> stale E1 unbind rejected 409
      await expect(
        service.unbindAccount(driverId, "forwarder_sandbox", {
          expectedAccountId: "sandbox-B5678",
          expectedBindingEpoch: boundB.bindingEpoch,
          reason: " ",
        }),
      ).rejects.toMatchObject({
        status: 400,
        code: "PLATFORM_UNBIND_REASON_REQUIRED",
      });

      await service.unbindAccount(driverId, "forwarder_sandbox", {
        expectedAccountId: "sandbox-B5678",
        expectedBindingEpoch: boundB.bindingEpoch,
        reason: "恢復 A",
      });
      const reboundA = await service.bindAccount(
        driverId,
        "forwarder_sandbox",
        "sandbox-A1234",
      );
      expect(reboundA.bindingEpoch).not.toBe(boundA.bindingEpoch);

      await expect(
        service.unbindAccount(driverId, "forwarder_sandbox", {
          expectedAccountId: "sandbox-A1234",
          expectedBindingEpoch: boundA.bindingEpoch,
          reason: "舊畫面重複解綁",
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: "PLATFORM_BINDING_CHANGED",
      });

      reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          accountId: "sandbox-A1234",
          bindingEpoch: reboundA.bindingEpoch,
          bindingState: "bound_offline",
        }),
      );
    });

    it("protects busy status against delayed cross-instance driver setOnline and setOffline on the same binding epoch on real PG", async () => {
      const database = new DatabaseService();
      databases.push(database);
      const service1 = makeService(database);
      const service2 = makeService(database);
      const driverId = trackDriver(freshId("drv_pg_busy_guard"));

      const bound = await service1.bindAccount(
        driverId,
        "forwarder_sandbox",
        "sandbox-pg-busy",
      );

      function interceptNextPresenceUpdate() {
        const originalQuery = database.query.bind(database);
        let delayNext = true;
        let arrived!: () => void;
        const arrivedPromise = new Promise<void>((resolve) => {
          arrived = resolve;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>((resolve) => {
          release = resolve;
        });
        (database as unknown as { query: typeof database.query }).query = (async (
          text: string,
          values?: readonly unknown[],
        ) => {
          if (
            delayNext &&
            typeof text === "string" &&
            text.includes("UPDATE ops.phase1_platform_presence")
          ) {
            delayNext = false;
            (database as unknown as { query: typeof database.query }).query =
              originalQuery;
            arrived();
            await releasePromise;
          }
          return originalQuery(text, values);
        }) as typeof database.query;
        return { arrivedPromise, release };
      }

      // 1) Delayed driver self-service setOnline loses race to setBusy -> 409 PLATFORM_DRIVER_BUSY, row remains busy
      const onlineIntercept = interceptNextPresenceUpdate();
      const delayedOnline = service2.setOnline(
        driverId,
        "forwarder_sandbox",
        undefined,
        {
          expectedAccountId: bound.accountId,
          expectedBindingEpoch: bound.bindingEpoch,
          enforceDriverSelfService: true,
        },
      );
      await onlineIntercept.arrivedPromise;
      await service1.setBusy(driverId, "forwarder_sandbox");
      onlineIntercept.release();
      await expect(delayedOnline).rejects.toMatchObject({
        status: 409,
        code: "PLATFORM_DRIVER_BUSY",
      });

      let reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          status: "busy",
          canReceiveOrders: false,
        }),
      );

      // 2) Internal/system setOnline clears busy legally; then delayed driver setOffline loses race to setBusy
      const cleared = await service1.setOnline(driverId, "forwarder_sandbox");
      expect(cleared.status).toBe("online");
      const offlineIntercept = interceptNextPresenceUpdate();
      const delayedOffline = service2.setOffline(
        driverId,
        "forwarder_sandbox",
        {
          expectedAccountId: bound.accountId,
          expectedBindingEpoch: bound.bindingEpoch,
          enforceDriverSelfService: true,
        },
      );
      await offlineIntercept.arrivedPromise;
      await service1.setBusy(driverId, "forwarder_sandbox");
      offlineIntercept.release();
      await expect(delayedOffline).rejects.toMatchObject({
        status: 409,
        code: "PLATFORM_DRIVER_BUSY",
      });

      reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          status: "busy",
          canReceiveOrders: false,
        }),
      );

      // 3) Reset to online, then delayed driver self-service unbindAccount loses race to setBusy -> 409 PLATFORM_DRIVER_BUSY, account & busy preserved
      await service1.setOnline(driverId, "forwarder_sandbox");
      const unbindIntercept = interceptNextPresenceUpdate();
      const delayedUnbind = service2.unbindAccount(
        driverId,
        "forwarder_sandbox",
        {
          expectedAccountId: bound.accountId,
          expectedBindingEpoch: bound.bindingEpoch,
          reason: "pg busy unbind race",
          enforceDriverSelfService: true,
        },
      );
      await unbindIntercept.arrivedPromise;
      await service1.setBusy(driverId, "forwarder_sandbox");
      unbindIntercept.release();
      await expect(delayedUnbind).rejects.toMatchObject({
        status: 409,
        code: "PLATFORM_DRIVER_BUSY",
      });

      reread = await makeService(database).summary(driverId);
      expect(reread.presences).toContainEqual(
        expect.objectContaining({
          platformCode: "forwarder_sandbox",
          accountId: bound.accountId,
          status: "busy",
          canReceiveOrders: false,
        }),
      );

      // 4) Internal/system unbindAccount clears busy legally on real PG
      const sysUnbound = await service1.unbindAccount(
        driverId,
        "forwarder_sandbox",
        { reason: "system end trip unbind" },
      );
      expect(sysUnbound.accountId).toBeNull();
      expect(sysUnbound.bindingState).toBe("not_bound");
    });
  },
);
