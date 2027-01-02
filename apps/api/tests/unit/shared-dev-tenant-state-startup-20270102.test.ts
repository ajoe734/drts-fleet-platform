import { setImmediate } from "node:timers/promises";
import type { TenantUserRoleRecord } from "@drts/contracts";
import { HttpAdapterHost } from "@nestjs/core";
import { ExpressAdapter } from "@nestjs/platform-express";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import { TenantPartnerRepository } from "../../src/modules/tenant-partner/tenant-partner.repository";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";

const queueTimeout = new Error("timeout exceeded when trying to connect");
const handshakeTimeout = new Error(
  "Connection terminated due to connection timeout",
);
const unavailable = {
  code: "SERVICE_DEGRADED",
  response: {
    error: {
      retryable: true,
      details: { reason: "DATABASE_POOL_ACQUIRE_TIMEOUT" },
    },
  },
};

// Replace only pg. The slow checkout and HTTP probe uses a real pool.
function fixture() {
  const query = () =>
    vi
      .fn<(sql: string) => Promise<{ rows: unknown[] }>>()
      .mockResolvedValue({ rows: [] });
  const client = {
    query: query(),
    release: vi.fn(),
  };
  const pool = {
    options: { connectionTimeoutMillis: 0 },
    connect: vi.fn(async () => client),
    query: query(),
  };
  return {
    db: new DatabaseService(pool as unknown as Pool),
    client,
    pool,
  };
}

describe("pre-listen database checkout", () => {
  it("retries acquisition only, then restores single-attempt requests", async () => {
    const { db, pool, client } = fixture();
    pool.connect
      .mockRejectedValueOnce(queueTimeout)
      .mockRejectedValueOnce(handshakeTimeout);
    await db.runStartup(() => db.query("SELECT $1", [1]));
    expect(pool.options.connectionTimeoutMillis).toBe(5000);
    expect(pool.connect).toHaveBeenCalledTimes(3);
    expect(client.query).toHaveBeenCalledExactlyOnceWith("SELECT $1", [1]);
    expect(client.release).toHaveBeenCalledTimes(1);

    pool.query.mockRejectedValue(queueTimeout);
    pool.connect.mockRejectedValue(handshakeTimeout);
    await expect(db.query("SELECT 2")).rejects.toMatchObject(unavailable);
    await expect(db.connect()).rejects.toMatchObject(unavailable);
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.connect).toHaveBeenCalledTimes(4);
  });

  it("retries the outer checkout without replaying a transaction or its nested reads", async () => {
    const { db, pool, client } = fixture();
    pool.connect.mockRejectedValueOnce(handshakeTimeout);
    const write = vi.fn(async () => {
      await db.query("UPDATE example SET n = n + 1");
      await db.withTransaction(async () => db.query("SELECT n FROM example"));
    });
    await db.runStartup(() => db.withTransaction(write));
    expect(pool.connect).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual([
      "BEGIN",
      "UPDATE example SET n = n + 1",
      "SAVEPOINT sp_1",
      "SELECT n FROM example",
      "RELEASE SAVEPOINT sp_1",
      "COMMIT",
    ]);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("does not retry a query error even with identical text to an acquisition timeout", async () => {
    const { db, pool, client } = fixture();
    client.query.mockRejectedValue(queueTimeout);
    await expect(
      db.runStartup(() => db.query("UPDATE example SET n = n + 1")),
    ).rejects.toBe(queueTimeout);
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledExactlyOnceWith(queueTimeout);
  });

  it("blocks startup even if a module ignores exhausted checkouts", async () => {
    const { db, pool } = fixture();
    pool.connect.mockRejectedValue(queueTimeout);
    const callback = vi.fn();
    await expect(
      db.runStartup(async () => {
        await Promise.allSettled([db.withTransaction(callback)]);
      }),
    ).rejects.toMatchObject(unavailable);
    expect(pool.connect).toHaveBeenCalledTimes(3);
    expect(callback).not.toHaveBeenCalled();
  });

  it("surfaces a non-timeout checkout failure without retry", async () => {
    const { db, pool } = fixture();
    const error = Object.assign(new Error(queueTimeout.message), {
      code: "08006",
    });
    pool.connect.mockRejectedValue(error);
    await expect(db.runStartup(() => db.connect())).rejects.toBe(error);
    expect(pool.connect).toHaveBeenCalledTimes(1);
  });
});

describe("tenant startup authority", () => {
  function directoryFixture() {
    const { db, client, pool } = fixture();
    const users: TenantUserRoleRecord[] = Array.from({ length: 8 }, (_, i) => ({
      userId: `viewer-${i}`,
      tenantId: "startup",
      email: `viewer-${i}@example.test`,
      displayName: `Viewer ${i}`,
      roleCode: "tenant_viewer",
      status: "active",
      approvalNotificationOptOut: false,
      invitedAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    }));
    const read = async (sql: string) => ({
      rows: sql.includes("admin.phase1_tenant_user_roles")
        ? users.map((record) => ({ record }))
        : [],
    });
    client.query.mockImplementation(read);
    pool.query.mockImplementation(read);
    return { db, pool, users };
  }

  it.each(["bootstrap", "rehydrate"])(
    "makes even the last membership readable after standalone %s",
    async (source) => {
      const { db } = directoryFixture();
      const identity = new IdentityRepository();
      const tenants = new TenantPartnerService(
        new AuditNotificationService(),
        new TenantPartnerRepository(source === "bootstrap" ? undefined : db),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        identity,
      );
      try {
        await tenants.onModuleInit();
        const tenantId =
          source === "bootstrap" ? tenants.getDefaultTenantId() : "startup";
        const users = tenants.listTenantUsers(tenantId);
        expect(users.length).toBeGreaterThan(1);
        // A standalone caller can issue an invitation as soon as init returns.
        const id = await identity.findMembershipIdForLegacyTenantUser(
          users.at(-1)!.userId,
        );
        expect(id).not.toBeNull();
        expect(await identity.findMembershipById(id!)).toMatchObject({
          tenantId,
          principalId: expect.any(String),
        });
      } finally {
        tenants.onModuleDestroy();
      }
    },
  );

  it("defers identity backfill until listen and continues serially after failed checkouts", async () => {
    const { db, pool, users } = directoryFixture();
    const host = new HttpAdapterHost();
    host.httpAdapter = new ExpressAdapter();
    const identity = new IdentityRepository(db);
    const sync = vi.spyOn(identity, "syncLegacyTenantUserRole");
    const failures = vi.spyOn(identity, "reportPersistenceFailure");
    const tenants = new TenantPartnerService(
      new AuditNotificationService(),
      new TenantPartnerRepository(db),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      identity,
      undefined,
      undefined,
      undefined,
      undefined,
      host,
    );
    try {
      await db.runStartup(() => tenants.onModuleInit());
      expect(tenants.isTenantStateReady()).toBe(true);
      expect(sync).not.toHaveBeenCalled();

      let active = 0;
      let peak = 0;
      pool.connect.mockClear().mockImplementation(async () => {
        peak = Math.max(peak, ++active);
        await setImmediate();
        active--;
        throw queueTimeout;
      });
      host.listening = true;
      await vi.waitFor(() =>
        expect(failures).toHaveBeenCalledTimes(users.length),
      );
      expect(peak).toBe(1);
      expect(pool.connect).toHaveBeenCalledTimes(users.length);
      expect(sync.mock.calls.map(([user]) => user)).toEqual(users);
      for (const [error, context] of failures.mock.calls) {
        expect(error).toMatchObject(unavailable);
        expect(context).toBe("module init rehydrate");
      }
      expect(tenants.isTenantStateReady()).toBe(true);
      expect(tenants.findTenantUser("startup", "viewer-7")).toEqual(users[7]);
    } finally {
      tenants.onModuleDestroy();
    }
  });

  it.each(["42P01", "42501"])(
    "fails closed for role read SQLSTATE %s",
    async (code) => {
      const { db, client } = fixture();
      const error = Object.assign(new Error("role directory unavailable"), {
        code,
      });
      client.query.mockImplementation(async (sql) => {
        if (sql.includes("admin.phase1_tenant_user_roles")) throw error;
        return { rows: [] };
      });
      const tenants = new TenantPartnerService(
        new AuditNotificationService(),
        new TenantPartnerRepository(db),
      );
      try {
        expect(tenants.isTenantStateReady()).toBe(false);
        await expect(db.runStartup(() => tenants.onModuleInit())).rejects.toBe(
          error,
        );
        expect(tenants.isTenantStateReady()).toBe(false);
        expect(
          client.query.mock.calls.every(([sql]) =>
            sql.trimStart().startsWith("SELECT"),
          ),
        ).toBe(true);
      } finally {
        tenants.onModuleDestroy();
      }
    },
  );
});
