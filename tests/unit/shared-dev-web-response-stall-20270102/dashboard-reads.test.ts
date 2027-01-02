import { randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { expect, expectTypeOf, it, vi } from "vitest";
import type {
  DispatchJobRecord,
  OwnedOrderRecord,
  ReportJobRecord,
} from "@drts/contracts";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { DatabaseService } from "../../../apps/api/src/common/db";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { OwnedMobilityController } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { PENDING_DISPATCH_JOB_STATUSES } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { ReportingFilingController } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.controller";
import { ReportingFilingService } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.service";
import { buildDispatchInsights } from "../../../apps/ops-console-web/lib/ops-analytics";
import {
  buildOwnedMobilityServiceForTest,
  createTestPassengerOrder,
} from "../system-remediation/sr-qa-dispatch-001/test-support";

// Seed the in-memory authority with history that is rare on a fresh site.
// All windowing, ETA resolution, serialization and analytics are production code.
function history() {
  const candidate = {
    driverId: "driver",
    vehicleId: "taxi",
    operatingArea: "taipei",
    serviceBuckets: ["standard_taxi"],
    etaMinutes: 4,
  };
  const { service, regulatoryRegistryService } =
    buildOwnedMobilityServiceForTest({
      candidates: [candidate],
    });
  const order = createTestPassengerOrder(service);
  service.dispatchOrder(order.orderId, { mode: "auto" });
  const base = service.listDispatchJobs()[0]!;
  const old = "2020-02-02T03:00:00Z";
  const orders: OwnedOrderRecord[] = [
    { ...order, orderId: "old-open", createdAt: old },
    { ...order, orderId: "recent", status: "completed" },
    { ...order, orderId: "cancel", status: "cancelled" },
    { ...order, orderId: "old-closed", status: "completed", createdAt: old },
  ];
  const job = (
    dispatchJobId: string,
    orderId: string,
    status: DispatchJobRecord["status"],
  ) => ({ ...base, dispatchJobId, orderId, status, latestEtaMinutes: 99 });
  const dispatchJobs = [
    job("a", "old-open", "matching"),
    job("b", "recent", "assigned"),
    job("c", "recent", "reserved"),
    job("d", "old-closed", "queued"),
    job("e", "cancel", "redispatch_required"),
    job("f", "old-open", "queued"),
    job("g", "old-open", "assigned"),
    job("h", "cancel", "closed"),
  ];
  Object.assign(service, { orders, dispatchJobs });
  const controller = new OwnedMobilityController(service, {} as never);
  const readOrders = async (days?: string, view?: string) =>
    JSON.parse(
      await text(
        (await controller.listOrders(undefined, days, view)).getStream(),
      ),
    ).data.items;
  const readJobs = async (days?: string, view?: string, orderId?: string) =>
    (await controller.listDispatchJobs(undefined, days, orderId, view)).data
      .items;
  return {
    orders,
    dispatchJobs,
    readOrders,
    readJobs,
    service,
    candidate,
    lookup: regulatoryRegistryService.getEligibleCandidates,
  };
}

it("retains old open orders, all their jobs and every pending job in the original window", async () => {
  const { readOrders, readJobs, service, lookup, candidate } = history();
  const all = await readOrders();
  const allJobs = await readJobs();
  const windowJobs = await readJobs("30");
  const open = service
    .listOrders()
    .filter((o) => o.status !== "completed" && o.status !== "cancelled");
  expect(all).toHaveLength(4);
  expect(allJobs).toHaveLength(8);
  expect(await readOrders("30")).toHaveLength(3);
  expect(windowJobs).toHaveLength(7);
  expect(await readOrders("30", "dashboard")).toEqual(deepToSnakeCase(open));
  lookup.mockClear();
  const selected = await readJobs("30", "dashboard");
  expect(selected).toEqual(
    windowJobs.filter((j) =>
      ["a", "c", "e", "f", "g"].includes(j.dispatchJobId),
    ),
  );
  // The two pending jobs on terminal orders still count, at their stored ETA.
  expect(lookup).toHaveBeenCalledTimes(3);
  expect(selected.map((j) => j.latestEtaMinutes)).toEqual([4, 99, 99, 4, 4]);
  const insights = buildDispatchInsights(open, selected);
  expect(insights).toEqual(buildDispatchInsights(open, windowJobs));
  expect(insights).toMatchObject({ queueDepth: 4, averageEtaMinutes: 52 });
  // The last job per order determines queue state even if it is not pending.
  expect(
    new Map(selected.map((j) => [j.orderId, j.status])).get("old-open"),
  ).toBe("assigned");
  expect(await readOrders()).toEqual(all);
  expect(await readJobs()).toEqual(allJobs);
  expect(await readJobs("30", "dashboard", "old-closed")).toEqual([allJobs[3]]);
  candidate.etaMinutes = 13;
  expect(
    (await readJobs("30", "dashboard")).map((j) => j.latestEtaMinutes),
  ).toEqual([13, 99, 99, 13, 13]);
  lookup.mockImplementationOnce(() => {
    throw new Error("supply unavailable");
  });
  await expect(readJobs("30", "dashboard")).rejects.toThrow(
    "supply unavailable",
  );
  await expect(readOrders("0", "dashboard")).rejects.toMatchObject({
    code: "RECENT_DAYS_INVALID",
  });
  await expect(readJobs("0", "dashboard")).rejects.toMatchObject({
    code: "RECENT_DAYS_INVALID",
  });
});

it.skipIf(!process.env.DATABASE_URL)(
  "selects the same rows in PostgreSQL, preserving ties and the order-based window",
  async () => {
    const db = new DatabaseService();
    const repo = new OwnedMobilityRepository(db);
    const prefix = randomUUID();
    const { orders, dispatchJobs, service, lookup } = history();
    const window = { createdSince: new Date(Date.now() - 30 * 86400000) };
    const rollback = new Error("rollback dashboard fixtures");
    try {
      await expect(
        db.withTransaction(async () => {
          await repo.persistChanges({
            orders: orders.map((o) => ({
              ...o,
              orderId: prefix + o.orderId,
              orderNo: prefix + o.orderId,
            })),
            dispatchJobs: dispatchJobs.map((j) => ({
              ...j,
              orderId: prefix + j.orderId,
              dispatchJobId: prefix + j.dispatchJobId,
            })),
          });
          const ids = orders.map((o) => prefix + o.orderId);
          const open = await repo.listOrdersForRead(ids, "open");
          expect(open.map((o) => o.orderId)).toEqual([prefix + "old-open"]);
          const own = (jobs: DispatchJobRecord[]) =>
            jobs.filter((j) => j.dispatchJobId.startsWith(prefix));
          const board = own(await repo.listDispatchJobsForRead(window));
          const selected = own(
            await repo.listDispatchJobsForRead(window, undefined, [
              ...PENDING_DISPATCH_JOB_STATUSES,
            ]),
          );
          expect(board).toHaveLength(7);
          expect(
            selected.map((j) => j.dispatchJobId.slice(prefix.length)),
          ).toEqual(["a", "c", "e", "f", "g"]);
          expect(buildDispatchInsights(open, selected)).toEqual(
            buildDispatchInsights(open, board),
          );
          expect(own(await repo.listDispatchJobsForRead())).toHaveLength(8);
          // A second instance still sees the recent order as open in memory.
          // Its HTTP read must use the committed closed state and stored ETA.
          Object.assign(service, {
            ownedMobilityRepository: repo,
            orders: [{ ...orders[0]!, orderId: prefix + "recent" }],
          });
          lookup.mockClear();
          const closed = await service.listDispatchJobsForRead(
            window,
            prefix + "recent",
          );
          expect(closed.map((job) => job.latestEtaMinutes)).toEqual([99, 99]);
          expect(lookup).not.toHaveBeenCalled();
          const live = await service.listDispatchJobsForRead(
            window,
            prefix + "old-open",
          );
          expect(live.map((job) => job.latestEtaMinutes)).toEqual([4, 4, 4]);
          expect(lookup).toHaveBeenCalledTimes(3);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    } finally {
      await db.onModuleDestroy();
    }
  },
);

it("projects report statuses after evidence access, export exclusion and audit, retaining list completeness", async () => {
  const ops = {
    realm: "ops",
    actorType: "ops_user",
    actorId: "ops-reader",
    scopes: ["reports:read"],
  } as BootstrapRequestIdentity;
  const audit = { recordAuditLog: vi.fn() };
  const job = {
    jobId: "one",
    jobType: "dispatch_daily",
    status: "failed",
    filters: {},
    rows: [{ orderId: "order" }],
  };
  const store = {
    isEnabled: () => true,
    listReportJobs: vi.fn(async () => [
      job,
      { ...job, jobId: "sensitive", jobType: "multi_taxi_trip_records" },
      { ...job, jobId: "two", status: "completed" },
    ]),
    reportPersistenceFailure: vi.fn(),
  };
  const controller = new ReportingFilingController(
    new ReportingFilingService(audit as never, store as never),
  );
  const full = (await controller.listReportJobs(ops)).data;
  expectTypeOf(full.items).toExtend<ReportJobRecord[]>();
  expect(full.items).toMatchObject([
    job,
    { jobId: "two", status: "completed" },
  ]);
  const projected = (
    await controller.listReportJobs(ops, "dashboard-read", "dashboard")
  ).data;
  expectTypeOf(projected.items).toEqualTypeOf<
    Pick<ReportJobRecord, "status">[]
  >();
  expect(projected.pageInfo).toEqual(full.pageInfo);
  expect(projected.items).toEqual(full.items.map(({ status }) => ({ status })));
  expect(audit.recordAuditLog).toHaveBeenLastCalledWith(
    expect.objectContaining({
      requestId: "dashboard-read",
      actorId: "ops-reader",
      actionName: "list_report_artifact_evidence",
      newValuesSummary: expect.objectContaining({
        itemCount: 2,
        accessAction: "list",
      }),
    }),
  );
  await expect(
    controller.listReportJobs(
      { ...ops, realm: "driver", actorType: "driver_user", scopes: [] },
      undefined,
      "dashboard",
    ),
  ).rejects.toMatchObject({ code: "EVIDENCE_ACCESS_FORBIDDEN" });
  store.listReportJobs.mockRejectedValueOnce(new Error("unavailable"));
  await expect(
    controller.listReportJobs(ops, undefined, "dashboard"),
  ).rejects.toMatchObject({ code: "REPORT_READ_FAILED" });
  expect((await controller.listReportJobs(ops)).data).toEqual(full);
});
