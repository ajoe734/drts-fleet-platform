import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { IdentityContext, TenantUserRoleRecord } from "@drts/contracts";
import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import { SecurityEventsRepository } from "../../src/modules/security-events/security-events.repository";
import { SecurityEventsService } from "../../src/modules/security-events/security-events.service";
import { TenantInvitationDeliveryService } from "../../src/modules/tenant-partner/tenant-invitation-delivery.service";
import { TenantPartnerRepository } from "../../src/modules/tenant-partner/tenant-partner.repository";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

const PRIOR_OIDC_ISSUER = process.env.OIDC_ISSUER;

beforeAll(() => {
  process.env.OIDC_ISSUER = "https://issuer.role-stale-write.example";
});

afterAll(() => {
  if (PRIOR_OIDC_ISSUER === undefined) delete process.env.OIDC_ISSUER;
  else process.env.OIDC_ISSUER = PRIOR_OIDC_ISSUER;
});

type StoredUserRow = {
  role_code: string;
  status: string;
  updated_at_matches_record: boolean;
  record: TenantUserRoleRecord;
};

type Instance = {
  database: DatabaseService;
  identity: IdentityRepository;
  repository: TenantPartnerRepository;
  securityEvents: SecurityEventsRepository;
  delivery: TenantInvitationDeliveryService;
  service: TenantPartnerService;
  settle: () => Promise<void>;
};

// Runs in the hosted "Product API unit tests" shards after db:migrate, the same
// way as tenant-google-invitation.pg.test.ts. Without DATABASE_URL it is skipped.
describe.skipIf(!process.env.DATABASE_URL)(
  "tenant user role writes from two service instances on the formal schema",
  () => {
    const instances: Instance[] = [];
    const tenants = new Set<string>();
    const seededKeys = new Map<string, Set<string>>();

    // Tables that module init may bootstrap with demo rows when they are empty.
    const BOOTSTRAP_TABLES = [
      ["admin.phase1_partner_channel_entries", "entry_slug"],
      ["admin.phase1_partner_ingress_credentials", "key_id"],
      ["core.phase1_tenant_cost_centers", "tenant_id || '/' || code"],
      ["admin.phase1_tenant_user_roles", "user_id"],
    ] as const;

    async function readKeys(
      database: DatabaseService,
      table: string,
      key: string,
    ) {
      const rows = await database.query<{ key: string }>(
        `SELECT ${key} AS key FROM ${table}`,
      );
      return rows.rows.map((row) => row.key);
    }

    /** A real service with its own pool that loads its own copy of the data. */
    async function startInstance(): Promise<Instance> {
      const database = new DatabaseService();
      const identity = new IdentityRepository(database);
      const repository = new TenantPartnerRepository(database);
      const securityEvents = new SecurityEventsRepository(database);
      const delivery = new TenantInvitationDeliveryService();
      const background = new Set<Promise<unknown>>();
      const track = <T>(work: Promise<T>) => {
        background.add(work);
        void work.catch(() => undefined).then(() => background.delete(work));
        return work;
      };

      const persistChanges = repository.persistChanges.bind(repository);
      vi.spyOn(repository, "persistChanges").mockImplementation(
        (changes, executor) => track(persistChanges(changes, executor)),
      );
      // Startup mirrors every tenant user into iam.*. Only this suite's tenants
      // go through, so no identity rows are created for anyone else's fixtures.
      const syncUser = identity.syncLegacyTenantUserRole.bind(identity);
      vi.spyOn(identity, "syncLegacyTenantUserRole").mockImplementation(
        async (user) =>
          tenants.has(user.tenantId)
            ? track(syncUser(user))
            : (null as unknown as Awaited<ReturnType<typeof syncUser>>),
      );

      if (seededKeys.size === 0) {
        for (const [table, key] of BOOTSTRAP_TABLES) {
          seededKeys.set(table, new Set(await readKeys(database, table, key)));
        }
      }

      const service = new TenantPartnerService(
        new AuditNotificationService(),
        repository,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        new SecurityEventsService(securityEvents),
        identity,
        delivery,
      );
      const instance: Instance = {
        database,
        identity,
        repository,
        securityEvents,
        delivery,
        service,
        settle: async () => {
          while (background.size > 0) await Promise.allSettled([...background]);
        },
      };
      instances.push(instance);
      await service.onModuleInit();
      await instance.settle();
      return instance;
    }

    function newTenantId() {
      const tenantId = `role-stale-${randomUUID()}`;
      tenants.add(tenantId);
      return tenantId;
    }

    async function seedUsers(
      tenantId: string,
      users: readonly {
        key: string;
        roleCode: string;
        status?: TenantUserRoleRecord["status"];
      }[],
    ) {
      const database = new DatabaseService();
      try {
        const at = new Date(Date.now() - 60_000).toISOString();
        await new TenantPartnerRepository(database).persistChanges({
          userRoles: users.map((user) => ({
            userId: `${tenantId}:${user.key}`,
            tenantId,
            email: `${user.key}@${tenantId}.example.org`,
            displayName: `Stale write ${user.key}`,
            roleCode: user.roleCode,
            status: user.status ?? "active",
            approvalNotificationOptOut: false,
            invitedAt: at,
            updatedAt: at,
          })),
        });
      } finally {
        await database.onModuleDestroy();
      }
    }

    async function storedUser(instance: Instance, userId: string) {
      const result = await instance.database.query<StoredUserRow>(
        `SELECT role_code, status, record,
                updated_at = (record->>'updatedAt')::timestamptz AS updated_at_matches_record
           FROM admin.phase1_tenant_user_roles WHERE user_id = $1`,
        [userId],
      );
      return result.rows[0];
    }

    async function roleEvents(instance: Instance, tenantId: string) {
      const result = await instance.database.query<{ target_id: string }>(
        `SELECT target_id FROM admin.security_events
          WHERE tenant_id = $1 AND event_type = 'tenant_user.role_updated'
          ORDER BY occurred_at`,
        [tenantId],
      );
      return result.rows.map((row) => row.target_id);
    }

    function operator(tenantId: string): IdentityContext {
      return {
        authMode: "jwt_bearer",
        actorType: "tenant_admin",
        actorId: `${tenantId}:operator`,
        realm: "tenant",
        tenantId,
        roleFamilies: ["tenant"],
        roles: ["tenant_admin"],
        scopes: ["tenant:read", "tenant:write"],
        supportedExecutionModes: [],
      };
    }

    async function changeRole(
      instance: Instance,
      tenantId: string,
      userId: string,
      command: { roleCode: string; status?: TenantUserRoleRecord["status"] },
    ) {
      return instance.service.updateTenantUserRole(
        tenantId,
        userId,
        command,
        "req-role-stale-write",
        operator(tenantId),
      );
    }

    function errorOf(result: PromiseSettledResult<unknown>) {
      if (result.status === "fulfilled") return null;
      const error = result.reason as {
        code?: string;
        getStatus?: () => number;
      };
      return { status: error.getStatus?.(), code: error.code };
    }

    function cachedUser(instance: Instance, tenantId: string, userId: string) {
      return instance.service
        .listTenantUsers(tenantId)
        .find((user) => user.userId === userId);
    }

    afterEach(async () => {
      try {
        for (const instance of instances) {
          instance.service.onModuleDestroy();
          await instance.settle();
        }
        const database = instances[0]?.database;
        if (database) {
          const scope = [[...tenants]];
          const memberships =
            "SELECT membership_id FROM iam.identity_memberships WHERE tenant_id = ANY($1::text[])";
          const principals = await database.query<{ principal_id: string }>(
            "SELECT DISTINCT principal_id FROM iam.identity_memberships WHERE tenant_id = ANY($1::text[])",
            scope,
          );
          await database.query(
            "UPDATE iam.identity_memberships SET invitation_id = NULL WHERE tenant_id = ANY($1::text[])",
            scope,
          );
          await database.query(
            `DELETE FROM iam.identity_invitations WHERE membership_id IN (${memberships})`,
            scope,
          );
          await database.query(
            `DELETE FROM iam.identity_role_bindings WHERE membership_id IN (${memberships})`,
            scope,
          );
          await database.query(
            "DELETE FROM iam.identity_memberships WHERE tenant_id = ANY($1::text[])",
            scope,
          );
          await database.query(
            "DELETE FROM iam.identity_principals WHERE principal_id = ANY($1::text[])",
            [principals.rows.map((row) => row.principal_id)],
          );
          await database.query(
            "DELETE FROM admin.phase1_tenant_user_roles WHERE tenant_id = ANY($1::text[])",
            scope,
          );
          for (const [table, key] of BOOTSTRAP_TABLES) {
            await database.query(
              `DELETE FROM ${table} WHERE NOT (${key} = ANY($1::text[]))`,
              [[...(seededKeys.get(table) ?? [])]],
            );
          }
          // admin.security_events is append-only by trigger. Its rows stay, each
          // under a random tenant id that no other suite reads.
        }
      } finally {
        tenants.clear();
        seededKeys.clear();
        vi.restoreAllMocks();
        await Promise.all(
          instances
            .splice(0)
            .map((instance) => instance.database.onModuleDestroy()),
        );
      }
    });

    it("rejects a stale role change instead of reactivating a user another instance suspended", async () => {
      const tenantId = newTenantId();
      const userId = `${tenantId}:member`;
      await seedUsers(tenantId, [
        { key: "admin", roleCode: "tenant_admin" },
        { key: "member", roleCode: "tenant_viewer" },
      ]);
      const a = await startInstance();
      const b = await startInstance();

      await changeRole(a, tenantId, userId, {
        roleCode: "tenant_viewer",
        status: "suspended",
      });
      const suspended = await storedUser(a, userId);
      expect(suspended).toMatchObject({
        role_code: "tenant_viewer",
        status: "suspended",
        record: { status: "suspended" },
      });
      expect(cachedUser(b, tenantId, userId)?.status).toBe("active");

      const [stale] = await Promise.allSettled([
        changeRole(b, tenantId, userId, { roleCode: "tenant_finance_admin" }),
      ]);

      // Checked before the error so an unfixed build shows the reactivation.
      expect(await storedUser(a, userId)).toEqual(suspended);
      expect(
        await b.identity.findTenantUserForAuthentication(tenantId, userId),
      ).toMatchObject({ status: "suspended", roleCode: "tenant_viewer" });
      expect(await roleEvents(a, tenantId)).toEqual([userId]);
      expect(errorOf(stale!)).toEqual({
        status: 409,
        code: "IAM_CONCURRENCY_CONFLICT",
      });

      // The conflict refreshed B, so the next change starts from stored data.
      expect(cachedUser(b, tenantId, userId)).toEqual(suspended!.record);
      await expect(
        changeRole(b, tenantId, userId, { roleCode: "tenant_finance_admin" }),
      ).resolves.toMatchObject({
        roleCode: "tenant_finance_admin",
        status: "suspended",
      });
      expect(await storedUser(a, userId)).toMatchObject({
        role_code: "tenant_finance_admin",
        status: "suspended",
        updated_at_matches_record: true,
        record: { roleCode: "tenant_finance_admin", status: "suspended" },
      });
      expect(await roleEvents(a, tenantId)).toEqual([userId, userId]);
    });

    it("rejects a stale suspend that would restore a role another instance removed", async () => {
      const tenantId = newTenantId();
      const userId = `${tenantId}:second-admin`;
      await seedUsers(tenantId, [
        { key: "admin", roleCode: "tenant_admin" },
        { key: "second-admin", roleCode: "tenant_admin" },
      ]);
      const a = await startInstance();
      const b = await startInstance();

      await changeRole(a, tenantId, userId, { roleCode: "tenant_viewer" });
      const demoted = await storedUser(a, userId);

      // The tenant console sends the role it last displayed along with a suspend.
      const [stale] = await Promise.allSettled([
        changeRole(b, tenantId, userId, {
          roleCode: "tenant_admin",
          status: "suspended",
        }),
      ]);

      expect(await storedUser(a, userId)).toEqual(demoted);
      expect(demoted).toMatchObject({
        role_code: "tenant_viewer",
        status: "active",
      });
      expect(await roleEvents(a, tenantId)).toEqual([userId]);
      expect(errorOf(stale!)).toMatchObject({ status: 409 });
    });

    it.each([
      ["demoting", { roleCode: "tenant_viewer" }],
      ["suspending", { roleCode: "tenant_admin", status: "suspended" }],
    ] as const)(
      "keeps one active admin when two instances are %s the only two at once",
      async (_label, command) => {
        const tenantId = newTenantId();
        const first = `${tenantId}:admin-1`;
        const second = `${tenantId}:admin-2`;
        await seedUsers(tenantId, [
          { key: "admin-1", roleCode: "tenant_admin" },
          { key: "admin-2", roleCode: "tenant_admin" },
        ]);
        const a = await startInstance();
        const b = await startInstance();

        // Hold both rows until each instance has a statement waiting on them, so
        // the two changes really overlap on every run.
        const gate = await a.database.connect();
        let results: PromiseSettledResult<unknown>[];
        try {
          await gate.query("BEGIN");
          await gate.query(
            "SELECT 1 FROM admin.phase1_tenant_user_roles WHERE tenant_id = $1 FOR UPDATE",
            [tenantId],
          );
          const changes = Promise.allSettled([
            changeRole(a, tenantId, first, command),
            changeRole(b, tenantId, second, command),
          ]);
          const deadline = Date.now() + 10_000;
          let waiting = 0;
          while (waiting < 2 && Date.now() < deadline) {
            const blocked = await a.database.query<{ count: number }>(
              `SELECT count(*)::int AS count FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'
                  AND query LIKE '%admin.phase1_tenant_user_roles%'`,
            );
            waiting = blocked.rows[0]!.count;
            if (waiting < 2) await new Promise((r) => setTimeout(r, 20));
          }
          await gate.query("COMMIT");
          results = await changes;
          expect(waiting).toBe(2);
        } finally {
          gate.release();
        }

        const stored = [
          await storedUser(a, first),
          await storedUser(a, second),
        ];
        const activeAdmins = stored.filter(
          (row) =>
            row?.record.roleCode === "tenant_admin" &&
            row.record.status === "active" &&
            row.role_code === "tenant_admin" &&
            row.status === "active",
        );
        expect(activeAdmins).toHaveLength(1);
        expect(results.map(errorOf).filter(Boolean)).toEqual([
          { status: 409, code: "TENANT_LAST_ADMIN_REQUIRED" },
        ]);
        expect(await roleEvents(a, tenantId)).toHaveLength(1);
      },
    );

    it("counts replacement admins from the database, not from an outdated copy", async () => {
      const tenantId = newTenantId();
      const first = `${tenantId}:admin-1`;
      const second = `${tenantId}:admin-2`;
      await seedUsers(tenantId, [
        { key: "admin-1", roleCode: "tenant_admin" },
        { key: "admin-2", roleCode: "tenant_viewer" },
      ]);
      const a = await startInstance();
      const b = await startInstance();
      await changeRole(a, tenantId, second, { roleCode: "tenant_admin" });

      // B still believes admin-1 is alone. The stored rows say otherwise.
      await expect(
        changeRole(b, tenantId, first, { roleCode: "tenant_viewer" }),
      ).resolves.toMatchObject({ roleCode: "tenant_viewer" });
      // And A still believes admin-1 can take over. The stored rows say no.
      const [last] = await Promise.allSettled([
        changeRole(a, tenantId, second, { roleCode: "tenant_viewer" }),
      ]);
      expect(errorOf(last!)).toEqual({
        status: 409,
        code: "TENANT_LAST_ADMIN_REQUIRED",
      });
      expect(await storedUser(a, second)).toMatchObject({
        role_code: "tenant_admin",
        status: "active",
      });
    });

    it("leaves the row, the event log and memory alone when the event write fails", async () => {
      const tenantId = newTenantId();
      const userId = `${tenantId}:member`;
      await seedUsers(tenantId, [
        { key: "admin", roleCode: "tenant_admin" },
        { key: "member", roleCode: "tenant_viewer" },
      ]);
      const a = await startInstance();
      const before = await storedUser(a, userId);
      const cached = a.service.listTenantUsers(tenantId);

      const append = a.securityEvents.append.bind(a.securityEvents);
      vi.spyOn(a.securityEvents, "append").mockImplementationOnce(
        async (record, executor) => {
          await append(record, executor);
          throw new Error("security event storage failed");
        },
      );
      await expect(
        changeRole(a, tenantId, userId, { roleCode: "tenant_finance_admin" }),
      ).rejects.toThrow("security event storage failed");

      expect(await storedUser(a, userId)).toEqual(before);
      expect(await roleEvents(a, tenantId)).toEqual([]);
      expect(a.service.listTenantUsers(tenantId)).toEqual(cached);

      await changeRole(a, tenantId, userId, {
        roleCode: "tenant_finance_admin",
      });
      expect(await storedUser(a, userId)).toMatchObject({
        role_code: "tenant_finance_admin",
      });
    });

    it("accepts the first change to users written by the V0029 and V0085 migrations", async () => {
      const tenantId = newTenantId();
      const setup = new DatabaseService();
      try {
        for (const file of [
          "V0029__tenant_user_roles_demo_seed.sql",
          "V0085__reconcile_tenant_acceptance_roles.sql",
        ]) {
          // The migration files themselves, pointed at this suite's own ids.
          const sql = readFileSync(
            fileURLToPath(
              new URL(`../../../../infra/migrations/${file}`, import.meta.url),
            ),
            "utf8",
          )
            .replaceAll("10000000-0000-0000-0000-000000000201", tenantId)
            .replaceAll("10000000-0000-0000-0000-", `${tenantId}:`);
          await setup.query(sql);
        }
      } finally {
        await setup.onModuleDestroy();
      }
      const a = await startInstance();
      const userId = `${tenantId}:000000000904`;
      const seeded = await storedUser(a, userId);
      expect(seeded).toMatchObject({
        role_code: "tenant_viewer",
        updated_at_matches_record: true,
      });
      // The text SQL writes is not what JavaScript would print for that instant,
      // so only an exact comparison with the loaded text can match it.
      expect(seeded!.record.updatedAt).not.toBe(
        new Date(seeded!.record.updatedAt).toISOString(),
      );

      await expect(
        changeRole(a, tenantId, userId, { roleCode: "tenant_finance_admin" }),
      ).resolves.toMatchObject({ roleCode: "tenant_finance_admin" });
      expect(await storedUser(a, userId)).toMatchObject({
        role_code: "tenant_finance_admin",
        updated_at_matches_record: true,
      });
    });

    it("binds one subject without writing back the other cached users", async () => {
      const tenantId = newTenantId();
      const bound = `${tenantId}:bound`;
      const other = `${tenantId}:other`;
      await seedUsers(tenantId, [
        { key: "admin", roleCode: "tenant_admin" },
        { key: "bound", roleCode: "tenant_viewer" },
        { key: "other", roleCode: "tenant_viewer" },
      ]);
      const a = await startInstance();
      const b = await startInstance();
      await changeRole(a, tenantId, other, {
        roleCode: "tenant_viewer",
        status: "suspended",
      });
      const suspended = await storedUser(a, other);

      b.service.bindTenantUserSubject(tenantId, bound, `subject-${tenantId}`);
      await b.settle();

      expect(await storedUser(a, other)).toEqual(suspended);
      expect(suspended).toMatchObject({ status: "suspended" });
      expect(await storedUser(a, bound)).toMatchObject({
        record: { subjectId: `subject-${tenantId}` },
      });
    });

    it("keeps create, accept and the following role change working on one instance", async () => {
      const tenantId = newTenantId();
      await seedUsers(tenantId, [{ key: "admin", roleCode: "tenant_admin" }]);
      const a = await startInstance();
      const send = vi.spyOn(a.delivery, "send");
      // An invitation records its issuer as a foreign key to iam principals.
      const membership = await a.identity.findMembershipById(
        (await a.identity.findMembershipIdForLegacyTenantUser(
          `${tenantId}:admin`,
        ))!,
      );

      const created = await a.service.createTenantUser(
        tenantId,
        {
          email: `invitee@${tenantId}.example.org`,
          displayName: "Invitee",
          roleCode: "tenant_viewer",
        },
        "req-role-stale-write",
        { ...operator(tenantId), actorId: membership!.principalId },
      );
      expect(await storedUser(a, created.userId)).toMatchObject({
        status: "invited",
        role_code: "tenant_viewer",
      });

      await a.service.acceptTenantInvitation({
        invitationToken: send.mock.calls[0]![0].rawToken,
      });
      expect(await storedUser(a, created.userId)).toMatchObject({
        status: "active",
        role_code: "tenant_viewer",
      });

      await expect(
        changeRole(a, tenantId, created.userId, {
          roleCode: "tenant_finance_admin",
        }),
      ).resolves.toMatchObject({
        roleCode: "tenant_finance_admin",
        status: "active",
      });
      expect(await storedUser(a, created.userId)).toMatchObject({
        status: "active",
        role_code: "tenant_finance_admin",
        updated_at_matches_record: true,
      });
    });
  },
);
