import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import type { CreateOwnedOrderCommand } from "@drts/contracts";
import { getIamActorPolicy } from "../../../packages/contracts/src/iam-policy-catalog";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { DatabaseService } from "../../../apps/api/src/common/db";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../../apps/api/src/common/idempotency";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { OwnedMobilityController } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { TenantPartnerService } from "../../../apps/api/src/modules/tenant-partner/tenant-partner.service";

type PgPool = import("pg").Pool;
const api = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = api("pg") as typeof import("pg");

const policy = getIamActorPolicy("ops_user");
export const operator: BootstrapRequestIdentity = {
  authMode: "jwt_bearer",
  realm: policy.realm,
  actorType: policy.actorType,
  actorId: "ops-c117",
  tenantId: null,
  roleFamilies: [...policy.roleFamilies],
  roles: [...policy.defaultRoles],
  scopes: [...policy.scopes],
  requestId: "c117",
};
export const command: CreateOwnedOrderCommand = {
  pickup: { address: "C117 pickup" },
  dropoff: { address: "C117 destination" },
  passenger: {
    passengerId: "c117-passenger",
    name: "Test Passenger",
    phone: "0900000117",
  },
};

function instance(pool: PgPool, spatial: boolean) {
  const db = new DatabaseService(pool);
  const audit = new AuditNotificationService();
  const events = new OpsDispatchEventsService(new EventEmitter() as never);
  const registry = new RegulatoryRegistryService(
    events,
    audit,
    new DriverProfileService(audit),
  );
  const receipts = new IdempotencyService(new IdempotencyRepository(db));
  const tenant = new TenantPartnerService(audit);
  const repository = new OwnedMobilityRepository(db);
  const service = new OwnedMobilityService(
    registry,
    audit,
    new CallcenterService(audit),
    new OwnedMobilityTaskEventsService(new EventEmitter() as never),
    events,
    repository,
    tenant,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    spatial ? new ServiceAreaService() : undefined,
    undefined,
    receipts,
  );
  const controller = new OwnedMobilityController(service, receipts, tenant);
  return { service, controller, audit, repository, pool };
}

export type Instance = ReturnType<typeof instance>;

// Never install a trigger or hold locks on the supplied database. Clone a
// private, fully migrated template for each case, including on CI shards.
export function isolatedPostgres() {
  const template = "c117_" + randomUUID().replaceAll("-", "");
  const name = template + "_case";
  let admin: PgPool;
  let observer: PgPool;
  let url: URL;
  let createdTemplate = false;
  let createdCase = false;
  const apps = new Set<Instance>();
  const pool = () =>
    new Pool({
      connectionString: url.href,
      max: 4,
      connectionTimeoutMillis: 5000,
      options: "-c lock_timeout=3s",
    });

  beforeAll(async () => {
    const source =
      process.env.CONCURRENCY_TEST_DATABASE_URL || process.env.DATABASE_URL;
    if (!source)
      throw new Error(
        "Set CONCURRENCY_TEST_DATABASE_URL to a local PostgreSQL with PostGIS and CREATEDB.",
      );
    url = new URL(source);
    const host = url.searchParams.get("host") ?? url.hostname;
    if (
      !["localhost", "127.0.0.1", "[::1]"].includes(host) &&
      !host.startsWith("/")
    )
      throw new Error("C117 requires a local test server");
    admin = pool();
    await admin.query(`CREATE DATABASE ${template}`);
    createdTemplate = true;
    url.pathname = "/" + template;
    const migrations = pool();
    try {
      expect(
        (await migrations.query("SELECT current_database() AS db")).rows[0].db,
      ).toBe(template);
      const applied = new Set<string>();
      for (const file of (await readdir("infra/migrations")).sort()) {
        if (!/^V[0-9A-Z]+__.+\.sql$/.test(file)) continue;
        const sql = await readFile("infra/migrations/" + file, "utf8");
        if (!applied.has(sql)) await migrations.query(sql);
        applied.add(sql);
      }
    } finally {
      await migrations.end();
    }
    url.pathname = "/" + name;
  }, 60_000);

  beforeEach(async () => {
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
    createdCase = true;
    observer = pool();
    expect(
      (await observer.query("SELECT current_database() AS db")).rows[0].db,
    ).toBe(name);
  }, 20_000);

  async function start(spatial = false) {
    const app = instance(pool(), spatial);
    apps.add(app);
    await app.service.onModuleInit();
    return app;
  }

  async function stop(app: Instance) {
    await app.service.onModuleDestroy();
    await app.pool.end();
    apps.delete(app);
  }

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await Promise.all([...apps].map(stop));
    if (createdCase) {
      await observer?.end();
      await admin.query(`DROP DATABASE ${name}`);
      createdCase = false;
    }
  }, 20_000);

  afterAll(async () => {
    if (!admin) return;
    try {
      if (createdTemplate) await admin.query(`DROP DATABASE ${template}`);
    } finally {
      await admin.end();
    }
  });

  async function rows(sql: string, values: unknown[] = []) {
    return (await observer.query(sql, values)).rows;
  }

  // Synchronize on actual backend contention, independent of the fake Date.
  async function waitForLocks(fragment: string, count = 1) {
    for (let i = 0; i < 180; i++) {
      const waiting = await rows(
        `SELECT DISTINCT pid FROM pg_stat_activity
         WHERE datname=current_database() AND wait_event_type='Lock'
           AND cardinality(pg_blocking_pids(pid))>0 AND query ILIKE $1`,
        ["%" + fragment + "%"],
      );
      if (waiting.length === count) return;
      await delay(10);
    }
    throw new Error(`Expected ${count} PostgreSQL waiters for ${fragment}`);
  }

  async function lock(sql: string, values: unknown[] = []) {
    const client = await observer.connect();
    const release = async () => {
      try {
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    };
    try {
      await client.query("BEGIN");
      await client.query(sql, values);
      return release;
    } catch (error) {
      await release();
      throw error;
    }
  }

  return { start, stop, rows, waitForLocks, lock };
}
