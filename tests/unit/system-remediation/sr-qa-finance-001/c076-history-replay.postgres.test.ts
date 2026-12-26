import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseService } from "../../../../apps/api/src/common/db";
import { InMemoryDocumentArtifactStore } from "../../../../apps/api/src/common/document-artifacts";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingMonthlyBatchService } from "../../../../apps/api/src/modules/billing-settlement/billing-monthly-batch.service";
import {
  BillingSettlementRepository,
  type DriverStatementTargetProposal,
} from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.repository";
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

  async function enterpriseTrip(completedAt?: string, otherDriver?: string) {
    const { mobility } = harness();
    const { orderId } = await mobility.createTenantBooking(
      command("enterprise_dispatch") as never,
      TENANT,
      admin,
      "c076",
    );
    const task = await complete(mobility, orderId, 0, completedAt);
    await new OwnedMobilityRepository(first).persistChanges({
      orders: [mobility.getOrder(orderId)],
      // The shared dispatch fixture has one registered driver. Vary only
      // that synthetic identity for the second driver's persisted trip.
      driverTasks: [otherDriver ? { ...task, driverId: otherDriver } : task],
    });
    return { orderId, driverId: otherDriver ?? task.driverId };
  }

  it("keeps the original enterprise trip, net amount and PDF after a rate change", async () => {
    const one = instance(first);
    const two = instance(peer);
    vi.setSystemTime(new Date("2026-09-14T01:00:00Z"));
    await publish(one.service, "A", 1000);
    vi.setSystemTime(new Date("2026-09-15T01:00:00Z"));
    const { orderId, driverId } = await enterpriseTrip();
    const nextMonth = await enterpriseTrip("2026-10-15T01:45:00.000Z");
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

    const args = { periodMonth: "2026-09", driverId };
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
    vi.setSystemTime(new Date("2026-11-01T01:00:00Z"));
    const october = await two.service.generateDriverStatements(
      { ...args, periodMonth: "2026-10" },
      "next-month",
      { authoritativeSource: true },
    );
    expect(october.items).toMatchObject([
      {
        feePlanVersion: "B",
        lines: [
          { orderId: nextMonth.orderId, netAmount: { amountMinor: 93500 } },
        ],
      },
    ]);
  }, 30000);

  const march = { periodMonth: "2026-03", driverId: "drv-demo-001" };
  const proposalScope = "billing:driver-statement:target-proposal";
  const fanoutScope = "billing:driver-statement:success-fanout";

  async function reservations() {
    const result = await peer.query<{
      response_body: DriverStatementTargetProposal;
    }>("SELECT response_body FROM ops.idempotency_records WHERE scope = $1", [
      proposalScope,
    ]);
    return result.rows.map((row) => row.response_body);
  }

  it("blocks a different rate at the session lock until the first proposal and both rows commit", async () => {
    const a = instance(first);
    const b = instance(peer);
    await publish(a.service, "A", 1000);
    const pid = async (db: DatabaseService) =>
      (await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0]!.pid;
    const ownerPid = await pid(first);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const put = store.putIfAbsent.bind(store);
    const offers = vi
      .spyOn(store, "putIfAbsent")
      .mockImplementationOnce(async (input) => {
        await gate;
        return put(input);
      });
    const original = a.service.generateDriverStatements(march);
    let concurrent: typeof original | undefined;
    try {
      await vi.waitFor(() => expect(offers).toHaveBeenCalledOnce(), {
        timeout: 10000,
      });
      expect(await reservations()).toMatchObject([
        { statement: { feePlanVersion: "A" } },
      ]);
      expect(await b.repository.listCommittedDriverStatements()).toEqual([]);
      vi.setSystemTime(new Date("2026-10-01T12:01:00Z"));
      await publish(b.service, "B", 1500);
      const waiterPid = await pid(peer);
      expect(waiterPid).not.toBe(ownerPid);
      concurrent = b.service.generateDriverStatements(march);
      // The control connection observes the two actual backends. A Promise
      // that just hasn't started its INSERT yet would not prove exclusion.
      await vi.waitFor(
        async () => {
          const lock = await control.query<{ blockers: number[] }>(
            "SELECT pg_blocking_pids($1) AS blockers",
            [waiterPid],
          );
          expect(lock.rows[0]?.blockers).toContain(ownerPid);
        },
        { timeout: 5000 },
      );
      expect(b.service.listDriverFeePlans()[0]?.version).toBe("B");
    } finally {
      release();
      await Promise.allSettled([original, concurrent]);
    }
    const issued = await original;
    expect(await concurrent).toEqual(issued);
    expect(issued.items[0]?.feePlanVersion).toBe("A");
    expect(issued.reimbursementBatchIds).toHaveLength(1);
    expect(offers).toHaveBeenCalledOnce();
    expect(a.notices).toHaveBeenCalledTimes(2);
    expect(b.notices).not.toHaveBeenCalled();
    const fresh = instance(first);
    await fresh.service.onModuleInit();
    expect(fresh.service.listDriverStatements()).toEqual(issued.items);
    expect(
      fresh.service.listReimbursementBatches().map((row) => row.batchId),
    ).toEqual(issued.reimbursementBatchIds);
    expect(await reservations()).toHaveLength(1);
    const receipts = await peer.query(
      "SELECT idempotency_key FROM ops.idempotency_records WHERE scope = $1",
      [fanoutScope],
    );
    expect(receipts.rows).toHaveLength(1);
  }, 30000);

  it("resumes a pre-upgrade reservation and keeps its notification receipt and paid state", async () => {
    const a = instance(first);
    await publish(a.service, "A", 1000);
    vi.spyOn(store, "putIfAbsent").mockRejectedValueOnce(
      new Error("storage offline"),
    );
    await expect(a.service.generateDriverStatements(march)).rejects.toThrow(
      "storage offline",
    );
    const [prior] = await reservations();
    expect(prior?.reimbursement).toBeTruthy();
    expect(await a.repository.listCommittedDriverStatements()).toEqual([]);
    // Restore the historical key shape on this test's only reservation.
    // No financial IDs, proposal contents or success receipts are invented.
    const oldKey = createHash("sha256")
      .update(JSON.stringify([march.periodMonth, march.driverId, "A"]))
      .digest("hex");
    await first.query(
      "UPDATE ops.idempotency_records SET idempotency_key = $1 WHERE scope = $2",
      [oldKey, proposalScope],
    );
    vi.setSystemTime(new Date("2026-10-01T12:01:00Z"));
    await publish(a.service, "B", 1500);
    const b = instance(peer);
    const result = await b.service.generateDriverStatements(march);
    expect(result.items).toMatchObject([prior!.statement]);
    expect(result.reimbursementBatchIds).toEqual([
      prior!.reimbursement!.batchId,
    ]);
    expect(b.notices).toHaveBeenCalledTimes(2);
    const batch = b.service.listReimbursementBatches()[0]!;
    // Simulate already-paid history in the disposable DB. No payment command.
    const paid = { ...result.items[0]!, payoutStatus: "paid" as const };
    await b.repository.persistChanges({
      driverStatements: [paid],
      reimbursementBatches: [
        { ...batch, status: "paid", workflowState: "paid" },
      ],
    });
    const fresh = instance(first);
    expect(await fresh.service.generateDriverStatements(march)).toEqual({
      ...result,
      items: [paid],
    });
    expect(fresh.service.listReimbursementBatches()[0]?.status).toBe("paid");
    expect(fresh.notices).not.toHaveBeenCalled();
    expect(await reservations()).toEqual([prior]);
    const receipts = await peer.query(
      "SELECT idempotency_key FROM ops.idempotency_records WHERE scope = $1",
      [fanoutScope],
    );
    expect(receipts.rows).toEqual([{ idempotency_key: oldKey }]);
  }, 30000);

  it("reports ambiguous history without rewriting either row and continues the next driver", async () => {
    const one = instance(first);
    await publish(one.service, "A", 1000);
    vi.setSystemTime(new Date("2026-09-15T01:00:00Z"));
    const { driverId } = await enterpriseTrip();
    const other = await enterpriseTrip(undefined, "driver-accept-002");
    vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
    const periodMonth = "2026-09";
    const original = (
      await one.service.generateDriverStatements({ driverId, periodMonth })
    ).items[0]!;
    vi.setSystemTime(new Date("2026-10-01T12:01:00Z"));
    await publish(one.service, "B", 1500);
    // Synthetic duplicate, as could already exist before the fix.
    await one.repository.persistChanges({
      driverStatements: [
        { ...original, statementId: randomUUID(), feePlanVersion: "B" },
      ],
    });
    const history = await one.service.listDriverStatementsFresh(
      periodMonth,
      driverId,
    );
    expect(history).toHaveLength(2);
    const two = instance(peer);
    const run = await new BillingMonthlyBatchService(two.service).run({
      periodMonth,
    });
    expect(run).toMatchObject({
      status: "partial_failure",
      targets: [
        {
          driverId,
          status: "failed",
          statementIds: [],
          errorCode: "BILLING_STATEMENT_HISTORY_CONFLICT",
        },
        { driverId: other.driverId, status: "completed" },
      ],
    });
    expect(
      await two.service.listDriverStatementsFresh(periodMonth, driverId),
    ).toEqual(history);
    expect(
      await two.service.listDriverStatementsFresh(periodMonth, other.driverId),
    ).toMatchObject([
      {
        feePlanVersion: "B",
        netAmount: { amountMinor: 93500 },
      },
    ]);
    expect(two.notices).toHaveBeenCalledOnce();
  }, 30000);
});
