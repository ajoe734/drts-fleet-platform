import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import type { DriverTaskRecord } from "@drts/contracts";
import { buildRevenueExport } from "../../../ops-console-web/app/revenue/revenue-export";
import { buildRevenueInsights } from "../../../ops-console-web/lib/ops-analytics";
import {
  AUTH_ALLOWED_REALMS_KEY,
  type BootstrapRequestIdentity,
} from "../../src/common/auth";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { ReportingFilingController } from "../../src/modules/reporting-filing/reporting-filing.controller";
import { ReportingFilingService } from "../../src/modules/reporting-filing/reporting-filing.service";
import { buildOrderFixture } from "../integration/voice-order-fixture";

const today = new Date("2026-10-15T00:00:00");
const reference = new Date("2026-10-15T12:00:00");
const filters = {
  period: "today",
  serviceBucket: "standard_taxi",
  vehicleId: "A",
} as const;
const manager: BootstrapRequestIdentity = {
  actorType: "ops_user",
  actorId: "ops-1",
  realm: "ops",
  tenantId: null,
  authMode: "jwt_bearer",
  roles: ["ops_manager"],
  scopes: ["reports:read", "driver:read", "owned:read"],
  roleFamilies: ["ops"],
  requestId: "req",
};

function trip(
  orderId: string,
  overrides: Partial<DriverTaskRecord> = {},
): DriverTaskRecord {
  return {
    taskId: "task-" + orderId,
    orderId,
    dispatchJobId: "job",
    assignmentId: "assignment",
    driverId: "private-driver",
    vehicleId: "A",
    status: "completed",
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    proof: null,
    acceptedAt: null,
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: reference.toISOString(),
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: { currency: "TWD", amountMinor: 0 },
    ...overrides,
  };
}

function setup() {
  const orders = [
    "zero",
    "quoted",
    "other-day",
    "other-car",
    "other-service",
  ].map((orderId) =>
    buildOrderFixture({
      orderId,
      status: "completed",
      tenantId: orderId === "quoted" ? "租戶乙" : "tenant-a",
      serviceBucket:
        orderId === "other-service" ? "business_dispatch" : "standard_taxi",
      orderSource: orderId === "quoted" ? "phone" : "app",
      quotedFare: { currency: "TWD", amountMinor: 3456 },
    }),
  );
  const tasks = [
    trip("zero"),
    trip("zero", { taskId: "duplicate", fare: null }),
    trip("quoted", { fare: null }),
    trip("other-day", {
      completedAt: new Date(today.getTime() + 86_400_000).toISOString(),
    }),
    trip("other-car", { vehicleId: "B" }),
    trip("other-service"),
    trip("cancelled", { status: "cancelled" }),
  ];
  const source = {
    listOrdersForRead: vi.fn(async () => orders),
    listDriverTasksForRead: vi.fn(async () => tasks),
  };
  const audit = new AuditNotificationService();
  const controller = new ReportingFilingController(
    new ReportingFilingService(audit, undefined, undefined, undefined, source),
  );
  function query() {
    const { query } = buildRevenueExport(orders, tasks, filters, reference);
    return Object.fromEntries(
      Object.entries(query).map(([key, value]) => [key, String(value)]),
    );
  }
  return { orders, tasks, source, audit, controller, query };
}

describe("Ops revenue export", () => {
  it.each(["ops_finance_reviewer", "ops_manager"])(
    "sends only the ten trip fields to %s and audits every download",
    async (role) => {
      const { controller, orders, tasks, audit, query } = setup();
      const actor = { ...manager, roles: [role] };
      expect(
        controller.getOpsRevenueExportDescriptor(actor).data,
      ).toMatchObject({ action: "export", enabled: true });
      const file = await controller.downloadOpsRevenueExport(
        actor,
        query(),
        "same-id",
      );
      expect(file.getHeaders()).toMatchObject({
        type: "text/csv; charset=utf-8",
        disposition: 'attachment; filename="ops-revenue-today.csv"',
      });
      const bytes = await buffer(file.getStream());
      const lines = bytes.toString("utf8").split("\r\n");
      expect(lines).toEqual([
        '"completedAt","tenantId","orderId","taskId","vehicleId","serviceBucket","channel","fare","currency","fareSource"',
        `"${reference.toISOString()}","tenant-a","zero","task-zero","A","standard_taxi","platform","0.00","TWD","actual"`,
        `"${reference.toISOString()}","租戶乙","quoted","task-quoted","A","standard_taxi","phone","34.56","TWD","quoted"`,
      ]);
      const page = buildRevenueInsights(orders, tasks, [], filters, reference);
      expect(lines.length - 1).toBe(page.completedTrips);
      const sum = lines
        .slice(1)
        .reduce((n, line) => n + Number(line.split('","')[7]), 0);
      expect(Math.round(sum * 100)).toBe(page.totalRevenueMinor);
      await controller.downloadOpsRevenueExport(actor, query(), "same-id");
      const logs = audit
        .getAuditLogsSnapshot()
        .filter((log) => log.actionName === "download_ops_revenue");
      expect(logs).toHaveLength(2);
      expect(logs[0]?.auditId).not.toBe(logs[1]?.auditId);
      expect(logs[0]).toMatchObject({
        actorId: "ops-1",
        actorType: "ops_user",
        requestId: "same-id",
        tenantId: null,
        newValuesSummary: {
          ...filters,
          rowCount: 2,
          scope: "all_tenants",
          singleCurrency: "TWD",
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      });
      expect(JSON.stringify(logs)).not.toMatch(
        /private-driver|Rider|0911000222|台北車站|松山機場/,
      );
    },
  );

  it.each([
    ...[
      "ops_user",
      "operator",
      "ops_dispatcher",
      "ops_approval_triage",
      "ops_compliance",
      "ops_admin",
      "ops_observer",
      "platform_admin",
    ].map((role) => ({ roles: [role] })),
    { roles: [] },
    { authMode: "bootstrap_headers" },
    { actorId: null },
    { actorType: "ops_observer" },
    { roles: ["ops_observer", "ops_manager"] },
    { realm: "tenant", actorType: "tenant_admin", tenantId: "tenant-a" },
    { realm: "driver", actorType: "driver_user" },
    { realm: "partner", actorType: "partner_user" },
    { realm: "partner", actorType: "partner_api_key" },
    { realm: "platform", actorType: "platform_admin" },
    { realm: "system", actorType: "system" },
    { realm: "tenant" },
    { tenantId: "tenant-a" },
    { partnerId: "partner" },
  ] satisfies Partial<BootstrapRequestIdentity>[])(
    "rejects %j even after an allowed descriptor",
    async (override) => {
      const { controller, source, query } = setup();
      const actor = { ...manager, ...override };
      expect(
        controller.getOpsRevenueExportDescriptor(manager).data.enabled,
      ).toBe(true);
      expect(
        controller.getOpsRevenueExportDescriptor(actor).data,
      ).toMatchObject({
        enabled: false,
        disabledReasonCode: "ops_revenue_role_required",
      });
      await expect(
        controller.downloadOpsRevenueExport(actor, query()),
      ).rejects.toMatchObject({
        status: 403,
        code: "OPS_REVENUE_EXPORT_FORBIDDEN",
      });
      expect(source.listOrdersForRead).not.toHaveBeenCalled();
      expect(source.listDriverTasksForRead).not.toHaveBeenCalled();
    },
  );

  it("requires the ops realm at both routes and rejects a missing identity", async () => {
    const { controller, query } = setup();
    for (const method of [
      controller.getOpsRevenueExportDescriptor,
      controller.downloadOpsRevenueExport,
    ]) {
      expect(Reflect.getMetadata(AUTH_ALLOWED_REALMS_KEY, method)).toEqual([
        "ops",
      ]);
    }
    await expect(
      controller.downloadOpsRevenueExport(null, query()),
    ).rejects.toMatchObject({ status: 403 });
  });

  it.each(["today", "yesterday", "7d", "30d"] as const)(
    "honors the dashboard's %s window, including a header-only empty file",
    async (period) => {
      const { controller, orders, tasks } = setup();
      const selected = { ...filters, period, vehicleId: "all" };
      const page = buildRevenueInsights(orders, tasks, [], selected, reference);
      const { query } = buildRevenueExport(orders, tasks, selected, reference);
      const file = await controller.downloadOpsRevenueExport(
        manager,
        Object.fromEntries(
          Object.entries(query).map(([key, value]) => [key, String(value)]),
        ),
      );
      const lines = (await buffer(file.getStream())).toString().split("\r\n");
      expect(lines).toHaveLength(page.completedTrips + 1);
      expect(lines[0]).toContain('"fareSource"');
    },
  );

  it("keeps mixed and missing fares separate, escaping spreadsheet formulas without a total", async () => {
    const { controller, orders, tasks, audit, query } = setup();
    orders.push(
      buildOrderFixture({
        orderId: "missing",
        tenantId: '=X,"risk"',
        quotedFare: null,
      }),
    );
    tasks.push(
      trip("missing", { fare: null }),
      trip("other-day", { taskId: "later" }),
    );
    tasks[0]!.fare = { amountMinor: 560, currency: "USD" };
    const file = await controller.downloadOpsRevenueExport(manager, query());
    const csv = (await buffer(file.getStream())).toString();
    expect(csv.split("\r\n")).toHaveLength(4);
    expect(csv).toContain('"5.60","USD","actual"');
    expect(csv).toContain('"34.56","TWD","quoted"');
    expect(csv).toContain(
      `"'=X,""risk""","missing","task-missing","A","standard_taxi","platform","","",""`,
    );
    expect(audit.getAuditLogsSnapshot()[0]?.newValuesSummary).toMatchObject({
      isMixedCurrency: true,
      missingFareCount: 1,
      singleCurrency: null,
      rowCount: 3,
    });
  });

  it("rejects ambiguous filters, changed data and failed audit writes before sending a file", async () => {
    const { controller, tasks, audit, query, source } = setup();
    const original = query();
    for (const change of [
      { period: "365d" },
      { serviceBucket: "any" },
      { vehicleId: ["A", "B"] },
      { vehicleId: "" },
      { tenantId: "tenant-a" },
      { startMs: "0" },
      { endMs: original.startMs },
      { snapshot: "" },
    ]) {
      await expect(
        controller.downloadOpsRevenueExport(manager, {
          ...original,
          ...change,
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(source.listOrdersForRead).not.toHaveBeenCalled();
    tasks[0]!.fare = { currency: "TWD", amountMinor: 1 };
    await expect(
      controller.downloadOpsRevenueExport(manager, original),
    ).rejects.toMatchObject({ status: 409 });
    vi.spyOn(audit, "recordAuditLogAsync").mockRejectedValue(
      new Error("audit write failed"),
    );
    await expect(
      controller.downloadOpsRevenueExport(manager, query()),
    ).rejects.toThrow("audit write failed");
  });
});
