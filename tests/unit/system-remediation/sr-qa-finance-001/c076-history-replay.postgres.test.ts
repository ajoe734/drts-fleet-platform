import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseService } from "../../../../apps/api/src/common/db";
import { InMemoryDocumentArtifactStore } from "../../../../apps/api/src/common/document-artifacts";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementRepository } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.repository";
import { BillingSettlementService } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import {
  admin,
  command,
  complete,
  harness,
  PERIOD,
  TENANT,
} from "../sr-accept-001/partner-fare-invoice-fixture";

// Opt in with a local test cluster. CI supplies its own disposable PostGIS service.
// Never write test data to the control database, even on a failed migration.
const url =
  process.env.C076_TEST_DATABASE_URL ??
  (process.env.GITHUB_ACTIONS === "true"
    ? process.env.DATABASE_URL
    : undefined);

describe.skipIf(!url)("C076 driver-month history on PostgreSQL", () => {
  let control: DatabaseService;
  let created: string | undefined;
  let first: DatabaseService;
  let peer: DatabaseService;
  let store: InMemoryDocumentArtifactStore;

  beforeEach(async () => {
    const local = new URL(url!);
    expect(["localhost", "127.0.0.1"]).toContain(local.hostname);
    vi.stubEnv("DATABASE_POOL_MAX", "1");
    vi.stubEnv("DATABASE_URL", local.href);
    control = new DatabaseService();
    const name = `c076_${randomUUID().replaceAll("-", "")}`;
    await control.query(`CREATE DATABASE "${name}"`);
    created = name;
    local.pathname = `/${name}`;
    vi.stubEnv("DATABASE_URL", local.href);
    first = new DatabaseService();
    peer = new DatabaseService();
    const migrations = (await readdir("infra/migrations"))
      .filter((file) => /^V\d+[A-Z]?__.*\.sql$/.test(file))
      .sort();
    for (const file of migrations) {
      await first.query(await readFile(`infra/migrations/${file}`, "utf8"));
    }
    store = new InMemoryDocumentArtifactStore();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
  }, 60000);

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    try {
      await Promise.all([first?.onModuleDestroy(), peer?.onModuleDestroy()]);
      if (created) await control.query(`DROP DATABASE "${created}"`);
    } finally {
      created = undefined;
      await control?.onModuleDestroy();
    }
  }, 30000);

  function instance(db: DatabaseService) {
    const audit = new AuditNotificationService();
    const notices = vi.spyOn(audit, "recordNotification");
    const repository = new BillingSettlementRepository(db);
    const service = new BillingSettlementService(
      audit,
      repository,
      undefined,
      undefined,
      store,
    );
    return { service, repository, notices };
  }

  function publish(
    service: BillingSettlementService,
    version: string,
    serviceFeeBps: number,
  ) {
    return service.publishDriverFeePlan({
      planName: "Enterprise",
      version,
      serviceFeeBps,
      reimbursementMode: "platform_funded",
    });
  }

  it("keeps the original enterprise trip, net amount and PDF after a rate change", async () => {
    const one = instance(first);
    const two = instance(peer);
    vi.setSystemTime(new Date("2026-09-14T01:00:00Z"));
    await publish(one.service, "A", 1000);
    vi.setSystemTime(new Date("2026-09-15T01:00:00Z"));
    const { mobility } = harness();
    const { orderId } = await mobility.createTenantBooking(
      command("enterprise_dispatch") as never,
      TENANT,
      admin,
      "c076",
    );
    const task = await complete(mobility, orderId, 0);
    await new OwnedMobilityRepository(first).persistChanges({
      orders: [mobility.getOrder(orderId)],
      driverTasks: [task],
    });
    vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
    const invoice = await one.service.generateTenantInvoice(
      TENANT,
      PERIOD,
      "c076",
    );
    expect(
      invoice.lines.find((line) => line.orderId === orderId)?.amount
        .amountMinor,
    ).toBe(110000);

    const args = { periodMonth: "2026-09", driverId: task.driverId };
    const generate = (service: BillingSettlementService) =>
      service.generateDriverStatements(args, "c076", {
        authoritativeSource: true,
      });
    const original = await generate(one.service);
    const statement = original.items[0]!;
    expect(statement).toMatchObject({
      feePlanVersion: "A",
      payoutStatus: "pending",
      lines: [
        {
          orderId,
          serviceFee: { amountMinor: 11000 },
          netAmount: { amountMinor: 99000 },
        },
      ],
    });
    const pdf = await store.get("report", statement.statementId);
    expect(pdf).toBeTruthy();
    expect(await generate(two.service)).toEqual(original);
    vi.setSystemTime(new Date("2026-10-01T12:01:00Z"));
    await publish(one.service, "B", 1500);
    const replayed = await generate(two.service);
    const readback = await instance(first).service.listDriverStatementsFresh(
      args.periodMonth,
      args.driverId,
    );
    expect(readback).toEqual([statement]);
    expect(replayed).toEqual(original);
    expect(await store.get("report", statement.statementId)).toEqual(pdf);
    expect(two.notices).not.toHaveBeenCalled();
  }, 30000);
});
