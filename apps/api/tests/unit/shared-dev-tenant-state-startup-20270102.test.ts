import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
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
  const client = {
    query: vi
      .fn<(sql: string) => Promise<{ rows: unknown[] }>>()
      .mockResolvedValue({ rows: [] }),
    release: vi.fn(),
  };
  const pool = {
    options: { connectionTimeoutMillis: 0 },
    connect: vi.fn(async () => client),
    query: vi.fn(async () => ({ rows: [] })),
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
