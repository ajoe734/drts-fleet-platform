import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TENANT,
  admin,
  command,
  complete,
  harness,
} from "./partner-fare-invoice-fixture";

// SR-ACCEPT-001-DEV-5 -> SR-ACCEPT-001. Synthetic offline evidence only:
// production booking/task/invoice methods, with geo/tariff, completed-task DB
// join, PDF storage and persistence at the external boundary. No PG, payment,
// live billing, external acceptance or cross-period settlement policy is mocked.
// Contract: phase1_service_contracts_v1.md §3.11 assigns invoice truth to billing;
// apps/api/src/modules/billing-settlement/billing-settlement.service.ts
// generateTenantInvoice checks closed dates and reuses an EXACT tenant/start/end
// match only; listTenantInvoiceTripsInPeriod dedupes orderIds INSIDE a period.
// billing-settlement.repository.ts listLiveCompletedTenantTrips uses inclusive
// completedAt bounds and tenant scope. The formal contract does not specify
// whether *different overlapping periods* may both be issued. We report the
// observed excess, not a new rule that approves duplicate economic billing.

type Invoice = Awaited<
  ReturnType<ReturnType<typeof harness>["billing"]["generateTenantInvoice"]>
>;
type Expected = { tenantId: string; orderId: string; amountMinor: number };
type Line = Invoice["lines"][number];

// Test-side audit, not a replacement for the production invoice generator.
// All amounts here are TWD integer minor units; issuance never proves payment.
function reconcileInvoice(invoice: Invoice, expected: readonly Expected[]) {
  const issues: string[] = [];
  const byId = new Map(expected.map((record) => [record.orderId, record]));
  const seen = new Set<string>();
  const lineIds = new Set<string>();
  for (const line of invoice.lines) {
    if (lineIds.has(line.lineId) || !line.lineId)
      issues.push("duplicate_line_id");
    lineIds.add(line.lineId);
    if (seen.has(line.orderId)) issues.push("duplicate_order_line");
    seen.add(line.orderId);
    const record = byId.get(line.orderId);
    if (!record) issues.push("unexpected_order");
    else if (record.tenantId !== invoice.tenantId) issues.push("wrong_tenant");
    else if (
      line.amount.currency !== "TWD" ||
      line.amount.amountMinor !== record.amountMinor
    )
      issues.push("wrong_amount");
  }
  if (expected.some((record) => !seen.has(record.orderId)))
    issues.push("missing_order");
  if (
    invoice.amount.currency !== "TWD" ||
    invoice.amount.amountMinor !==
      invoice.lines.reduce((sum, line) => sum + line.amount.amountMinor, 0)
  )
    issues.push("wrong_invoice_total");
  if (invoice.status !== "issued") issues.push("not_issued");
  return issues;
}

function crossPeriodExposure(invoices: readonly Invoice[]) {
  const byOrder = new Map<string, Array<{ invoiceId: string; line: Line }>>();
  for (const invoice of invoices) {
    for (const line of invoice.lines) {
      const rows = byOrder.get(line.orderId) ?? [];
      rows.push({ invoiceId: invoice.invoiceId, line });
      byOrder.set(line.orderId, rows);
    }
  }
  const repeated = [...byOrder.entries()].filter(
    ([, rows]) => new Set(rows.map((row) => row.invoiceId)).size > 1,
  );
  const uniqueAmountMinor = [...byOrder.values()].reduce(
    (sum, rows) => sum + rows[0]!.line.amount.amountMinor,
    0,
  );
  const issuedAmountMinor = invoices.reduce(
    (sum, invoice) => sum + invoice.amount.amountMinor,
    0,
  );
  return {
    repeated,
    uniqueAmountMinor,
    issuedAmountMinor,
    excessAmountMinor: issuedAmountMinor - uniqueAmountMinor,
  };
}

const A = {
  tenantId: TENANT,
  periodStart: "2026-09-15T04:00:00.000Z",
  periodEnd: "2026-09-15T05:15:00.000Z",
};
const B = {
  tenantId: TENANT,
  periodStart: "2026-09-15T04:45:00.000Z",
  periodEnd: "2026-09-15T06:00:00.000Z",
};

afterEach(() => vi.useRealTimers());

describe("SR-ACCEPT-001-DEV-5 overlapping closed-period invoice audit", () => {
  it("tracks real completed order/line identities, period membership and same-period reuse; reports cross-period excess separately", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-15T01:00:00.000Z"));
    const { mobility, billing, completedFeed, persistChanges } = harness();
    const cases = [
      [
        "a-only",
        "enterprise_dispatch",
        "2026-09-15T04:30:00.000Z",
        TENANT,
        110_000,
      ],
      [
        "intersection",
        "credit_card_airport_transfer",
        "2026-09-15T05:00:00.000Z",
        TENANT,
        110_000,
      ],
      [
        "b-only",
        "enterprise_dispatch",
        "2026-09-15T05:30:00.000Z",
        TENANT,
        110_000,
      ],
      [
        "zero-intersection",
        "travel_agency_transfer",
        "2026-09-15T05:05:00.000Z",
        TENANT,
        0,
      ],
      [
        "outside",
        "enterprise_dispatch",
        "2026-09-15T06:30:00.000Z",
        TENANT,
        110_000,
      ],
      [
        "other-tenant",
        "enterprise_dispatch",
        "2026-09-15T05:02:00.000Z",
        "tenant-other-001",
        110_000,
      ],
    ] as const;
    const records = new Map<string, Expected>();
    for (const [
      index,
      [key, subtype, completedAt, tenantId, amountMinor],
    ] of cases.entries()) {
      const booking = await mobility.createTenantBooking(
        command(subtype) as never,
        tenantId,
        admin,
        `overlap-create-${index}`,
      );
      const order = mobility.getOrder(booking.orderId);
      expect(order).toMatchObject({ tenantId, orderId: booking.orderId });
      expect(order.quotedFare).toEqual({ currency: "TWD", amountMinor });
      const task = await complete(
        mobility,
        booking.orderId,
        index + 100,
        completedAt,
      );
      expect(task).toMatchObject({ orderId: booking.orderId, completedAt });
      expect(task.fare).toEqual({ currency: "TWD", amountMinor });
      records.set(key, { tenantId, orderId: booking.orderId, amountMinor });
    }
    expect(
      new Set([...records.values()].map((record) => record.orderId)).size,
    ).toBe(cases.length);
    vi.setSystemTime(new Date("2026-09-16T12:00:00.000Z"));
    const invoiceA = await billing.generateTenantInvoice(TENANT, A, "period-a");
    const invoiceB = await billing.generateTenantInvoice(TENANT, B, "period-b");
    const retryA = await billing.generateTenantInvoice(
      TENANT,
      A,
      "period-a-retry",
    );
    expect(invoiceA.tenantId).toBe(TENANT);
    expect(invoiceB.tenantId).toBe(TENANT);
    expect(invoiceA.invoiceId).not.toBe(invoiceB.invoiceId);
    expect(retryA).toEqual(invoiceA);
    expect(retryA.lines.map((line) => line.lineId)).toEqual(
      invoiceA.lines.map((line) => line.lineId),
    );
    expect(completedFeed.mock.calls).toEqual([
      [TENANT, A.periodStart, A.periodEnd],
      [TENANT, B.periodStart, B.periodEnd],
    ]);
    expect(persistChanges).toHaveBeenCalledTimes(2);
    const select = (...keys: string[]) => keys.map((key) => records.get(key)!);
    const expectedA = select("a-only", "intersection", "zero-intersection");
    const expectedB = select("intersection", "b-only", "zero-intersection");
    expect(reconcileInvoice(invoiceA, expectedA)).toEqual([]);
    expect(reconcileInvoice(invoiceB, expectedB)).toEqual([]);
    expect(invoiceA.lines).toHaveLength(expectedA.length);
    expect(invoiceB.lines).toHaveLength(expectedB.length);
    for (const [invoice, expected] of [
      [invoiceA, expectedA],
      [invoiceB, expectedB],
    ] as const) {
      expect(invoice.lines.map((line) => line.orderId).sort()).toEqual(
        expected.map((record) => record.orderId).sort(),
      );
      expect(invoice.amount).toEqual({ currency: "TWD", amountMinor: 220_000 });
    }
    expect(billing.listTenantInvoices(TENANT)).toHaveLength(2);
    expect(
      invoiceA.lines.every((line) => line.lineId.startsWith("invoice-line-")),
    ).toBe(true);
    expect(
      invoiceB.lines.every((line) => line.lineId.startsWith("invoice-line-")),
    ).toBe(true);
    const exposure = crossPeriodExposure([invoiceA, invoiceB]);
    for (const [orderId, rows] of exposure.repeated) {
      expect(rows.map((row) => row.invoiceId)).toEqual([
        invoiceA.invoiceId,
        invoiceB.invoiceId,
      ]);
      expect(new Set(rows.map((row) => row.line.lineId)).size).toBe(
        rows.length,
      );
      expect(rows.map((row) => row.line.amount)).toEqual([
        {
          currency: "TWD",
          amountMinor:
            records.get("intersection")!.orderId === orderId ? 110_000 : 0,
        },
        {
          currency: "TWD",
          amountMinor:
            records.get("intersection")!.orderId === orderId ? 110_000 : 0,
        },
      ]);
    }
    // Diagnostic, NOT a success rule for double charging: with current code
    // issued=440000, unique=330000, excess=110000 TWD minor. No receipt or
    // ledger capture was generated; changing the product rule requires a
    // separately approved fix and real-PG/external acceptance on SR-ACCEPT-001.
    if (exposure.excessAmountMinor !== 0) {
      expect(
        exposure.repeated.some(
          ([orderId]) => orderId === records.get("intersection")!.orderId,
        ),
      ).toBe(true);
      console.warn(
        "SR-ACCEPT-001 cross-period billing exposure (synthetic TWD minor):",
        {
          issuedAmountMinor: exposure.issuedAmountMinor,
          uniqueAmountMinor: exposure.uniqueAmountMinor,
          excessAmountMinor: exposure.excessAmountMinor,
        },
      );
    }
    expect(exposure.issuedAmountMinor).toBe(
      invoiceA.amount.amountMinor + invoiceB.amount.amountMinor,
    );
    expect(exposure.uniqueAmountMinor).toBe(
      select("a-only", "intersection", "b-only", "zero-intersection").reduce(
        (sum, record) => sum + record.amountMinor,
        0,
      ),
    );
  });

  it("detects missing, duplicate, mispriced and zero-amount mixed lines without mistaking issued for paid", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-15T01:00:00.000Z"));
    const { mobility, billing } = harness();
    const records: Expected[] = [];
    for (const [index, subtype] of (
      ["enterprise_dispatch", "travel_agency_transfer"] as const
    ).entries()) {
      const order = await mobility.createTenantBooking(
        command(subtype) as never,
        TENANT,
        admin,
        `audit-create-${index}`,
      );
      const task = await complete(
        mobility,
        order.orderId,
        index + 200,
        "2026-09-15T05:00:00.000Z",
      );
      records.push({
        tenantId: TENANT,
        orderId: order.orderId,
        amountMinor: task.fare!.amountMinor,
      });
    }
    vi.setSystemTime(new Date("2026-09-16T12:00:00.000Z"));
    const invoice = await billing.generateTenantInvoice(TENANT, A);
    expect(reconcileInvoice(invoice, records)).toEqual([]);
    expect(invoice.status).toBe("issued"); // not a payment/capture assertion
    expect(records.map((record) => record.amountMinor)).toEqual([110_000, 0]);
    const [priced, zero] = invoice.lines;
    expect(priced).toBeDefined();
    expect(zero).toBeDefined();
    expect(
      reconcileInvoice({ ...invoice, lines: [priced!] }, records),
    ).toContain("missing_order");
    expect(
      reconcileInvoice(
        {
          ...invoice,
          lines: [...invoice.lines, { ...priced!, lineId: "another-line" }],
        },
        records,
      ),
    ).toContain("duplicate_order_line");
    expect(
      reconcileInvoice(
        {
          ...invoice,
          lines: [
            priced!,
            { ...zero!, amount: { currency: "TWD", amountMinor: 1 } },
          ],
        },
        records,
      ),
    ).toContain("wrong_amount");
    expect(
      reconcileInvoice(
        {
          ...invoice,
          lines: [
            priced!,
            { ...zero!, amount: { currency: "USD", amountMinor: 0 } },
          ],
        },
        records,
      ),
    ).toContain("wrong_amount");
  });
});
