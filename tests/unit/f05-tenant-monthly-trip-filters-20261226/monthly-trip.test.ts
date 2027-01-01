import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { OwnedOrderRecord } from "@drts/contracts";
import type { BootstrapRequestIdentity } from "../../../apps/api/src/common/auth";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ReportingFilingController } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.controller";
import { ReportingFilingService } from "../../../apps/api/src/modules/reporting-filing/reporting-filing.service";
import { buildOrderFixture } from "../../../apps/api/tests/integration/voice-order-fixture";
import { assertArtifactRecords } from "../report-job-artifact-dataflow-20261015/artifact-readers";

const tenantId = "tenant-demo-001";
const passengerId = "passenger-demo-001";
const other = "passenger-demo-002";
const identity: BootstrapRequestIdentity = {
  authMode: "bootstrap_headers",
  actorType: "tenant_admin",
  actorId: "fixture-admin",
  realm: "tenant",
  tenantId,
  roleFamilies: [],
  roles: [],
  scopes: ["reports:read", "reports:export"],
  requestId: null,
};

function trip(
  orderId: string,
  id: string | null,
  start: string | null,
  overrides: Partial<OwnedOrderRecord> = {},
) {
  return buildOrderFixture({
    tenantId,
    orderId,
    orderNo: "reference-" + orderId.slice(-1),
    costCenter: "CC-A",
    businessDispatchSubtype: "enterprise_dispatch",
    passenger: { name: "Synthetic", phone: "0900000000", passengerId: id },
    createdAt: "2026-11-15T01:00:00Z",
    reservationWindowStart: start,
    ...overrides,
  });
}

const november = trip("ride-01", passengerId, "2026-11-18T05:00:00Z");
const december = trip("ride-02", passengerId, "2026-12-31T15:59:59Z");
const second = trip("ride-03", other, "2026-12-20T05:00:00Z");
const orders = [november, december, second];

function reports(feed = orders) {
  const service = new ReportingFilingService(new AuditNotificationService());
  service.registerOrderFeedProvider(() => feed);
  service.registerCostCenterDirectoryProvider(() => [
    {
      tenantId,
      code: "CC-A",
      name: "Accounts",
      description: null,
      ownerUserId: "owner-01",
      ownerName: null,
      activeFlag: true,
      disabledAt: null,
      disabledReason: null,
      createdAt: november.createdAt,
      updatedAt: november.updatedAt,
    },
  ]);
  const controller = new ReportingFilingController(service);
  return async (
    filters: Record<string, unknown>,
    ids: string[],
    format: "csv" | "xlsx" | "pdf" = "csv",
  ) => {
    const {
      data: { jobId },
    } = await controller.createTenantReportJob(
      { jobType: "monthly_trip_report", filters, format },
      identity,
      tenantId,
      randomUUID(),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    const { data: job } = await controller.getTenantReportJob(
      jobId,
      identity,
      tenantId,
    );
    const {
      data: { items },
    } = await controller.listTenantReportJobs(identity, tenantId);
    expect(items.find((item) => item.jobId === jobId)).toMatchObject({
      status: "completed",
      format,
      filters: { ...filters, tenantId },
      rows: job.rows,
    });
    expect(job.status).toBe("completed");
    const rows = job.rows ?? [];
    expect(rows.map((row) => "orderId" in row && row.orderId)).toEqual(ids);
    expect(
      rows.every((row) => "tenantId" in row && row.tenantId === tenantId),
    ).toBe(true);
    return {
      job,
      download: async () => {
        const file = await controller.downloadTenantReportArtifact(
          jobId,
          identity,
          tenantId,
        );
        const chunks: Buffer[] = [];
        for await (const part of file.getStream())
          chunks.push(Buffer.from(part));
        const { type, disposition } = file.getHeaders();
        const fileName =
          typeof disposition === "string"
            ? /filename="([^"]+)"/.exec(disposition)?.[1]
            : undefined;
        expect(fileName).toBe("monthly_trip_report-" + jobId + "." + format);
        await assertArtifactRecords(
          {
            contentType: type,
            buffer: Buffer.concat(chunks),
            fileName: fileName ?? "",
          },
          format,
          rows,
        );
      },
    };
  };
}

it("filters by the scheduled Taipei month, falling back to creation only for unscheduled orders", async () => {
  const report = reports([
    ...orders,
    trip("ride-04", passengerId, "2026-12-31T16:00:00Z"),
    trip("ride-05", passengerId, null, { createdAt: "2026-12-31T16:00:00Z" }),
    trip("ride-06", passengerId, null, { createdAt: "2026-12-31T15:59:59Z" }),
  ]);
  await report({ period: "2026-12" }, ["ride-02", "ride-03", "ride-06"]);
  await report({ period: "2027-01" }, ["ride-04", "ride-05"]);
  await report({ period: "2026-11" }, ["ride-01"]);
});

it("keeps passenger master IDs separate from cost center owners and intersects all supplied filters", async () => {
  const report = reports([
    ...orders,
    trip("ride-04", null, december.reservationWindowStart),
    trip("ride-05", passengerId, december.reservationWindowStart, {
      tenantId: "tenant-other",
    }),
  ]);
  await report({}, ["ride-01", "ride-02", "ride-03", "ride-04"]);
  for (const key of ["passengerUserId", "passengerId"]) {
    await report({ [key]: passengerId }, ["ride-01", "ride-02"]);
    await report({ [key]: "not-found" }, []);
    await report({ [key]: "owner-01" }, []);
  }
  await report(
    { period: " 2026-12 ", passenger_user_id: " " + passengerId + " " },
    ["ride-02"],
  );
  await report({ passenger_id: other, passengerUserId: passengerId }, []);
  const filters = {
    period: "2026-12",
    passengerId,
    passengerUserId: passengerId,
    tenantId,
    costCenterCode: "cc-a",
    userId: "owner-01",
    orderId: "ride-02",
    serviceProduct: "enterprise_dispatch",
  };
  const { job } = await report(filters, ["ride-02"]);
  expect(job.rows?.[0]).toMatchObject({ userId: "owner-01" });
  for (const conflict of [
    { passengerId: other },
    { orderId: "ride-03" },
    { costCenterCode: "CC-B" },
    { serviceProduct: "travel_agency_transfer" },
    { userId: passengerId },
    { period: "2026-11" },
  ]) {
    await report({ ...filters, ...conflict }, []);
  }
});

it.each(["csv", "xlsx", "pdf"] as const)(
  "matches the filtered job, its download and a legacy rerun in %s",
  async (format) => {
    const report = reports();
    const { download } = await report(
      { period: "2026-12", passengerUserId: passengerId },
      ["ride-02"],
      format,
    );
    await download();
    const previous = await report(
      { period: "2026-12", passengerId },
      ["ride-02"],
      format,
    );
    const rerun = await report(previous.job.filters, ["ride-02"], format);
    await rerun.download();
  },
  30000,
);
