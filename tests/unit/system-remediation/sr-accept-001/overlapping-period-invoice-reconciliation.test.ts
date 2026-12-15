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
//
// Evidence / hand-back for SR-ACCEPT-001 (base e7c5cccd, previous #3936):
// | Trigger / acceptance | Source / repair | Baseline -> new evidence | Not covered |
// | Same-period replay | generateTenantInvoice exact period reuse; shared
//   harness/complete/command extracted from DEV-2 into the fixture | previous
//   DEV-2 single-period 2/2 pass -> this suite checks same invoiceId/lineIds,
//   two persistence writes total and no third authoritative feed read | PG race |
// | A-only / A∩B / B-only / outside / other tenant | repository inclusive
//   task.completedAt and tenant predicate; production createTenantBooking,
//   completeDriverTask and generateTenantInvoice | old DEV-2 had only one
//   period; new synthetic A=220000 and B=220000 TWD minor, retry A identical;
//   tenant/outside excluded; real line/order identities checked | live PG |
// | Cross-period exposure | service checks only exact period, dedupes per
//   period, not across invoices | current invoice total 440000 vs unique
//   order amount 330000: +110000 on the intersection's nonzero order;
//   zero intersection appears twice but adds 0. Distinct lineIds do NOT
//   prevent duplicate economic exposure. No formal overlap policy found in
//   phase1_prd_detailed_v1.md §9.8 or service_contracts_v1.md §3.11;
//   escalate policy/defect decision to original card, NOT auto-approve overlap |
//   no hosted finance, authoritative PG invoice join or real payment |
// | Oracle mutations | test-side reconciliation, production invoice unmodified
//   | missing, duplicate, wrong minor units/currency, zero mix detected;
//   status issued is not a payment receipt | no capture/collection check |
// Runtime: Vitest 4.1.4 / Node 22.23.2, TS 5.9.3 / pnpm 10.33.0.
// Final local checks on DEV-5: timeout 85s pnpm exec vitest run
// partner-fare-invoice-reconciliation.test.ts
// overlapping-period-invoice-reconciliation.test.ts
// tenant-invoice-authoritative-read.test.ts --maxWorkers=1 --reporter=verbose
// exit 0: 3 files / 12 passed / 0 failed / 0 skipped (new 2, old 2,
// authoritative-read 8); output: /tmp/sr-accept-001-dev-5-final-tests.log.
// timeout 100s env NODE_OPTIONS=--max-old-space-size=4096 pnpm exec tsc
// -p /tmp/sr-accept-001-dev-5-tsconfig.json --noEmit (only these 3 files,
// imports transitive source) exit 0; scoped eslint and prettier --check exit 0;
// git diff --check exit 0. Root tsc -p tsconfig.json with default Node 2GB
// heap failed OOM (exit 1) after 77s; full workspace typecheck not claimed.
// /tmp logs are transient; durable delta with source paths, sha256 and sizes:
// /home/lupin/workspace/drts-fleet-platform/.local/sr-accept-001-dev-5-20261215/checks.txt.
// No PG, browser, services, payment transactions, external acceptance, hosted
// CI or review executed here. Historical DEV-2 checks in the original test
// belong to #3936, not this candidate.
// F1 follow-up to Codex2 #4007 review of a63fd0cc: old positional oracle
// passed even when the tie sorted zero before priced (reviewer's 1 pass /
// 1 unselected probe). Repaired oracle selects by completed orderId, verifies
// original amount and isolates missing zero, duplicate priced, altered zero
// minor units and currency-only USD across original and reversed line order.
// This fixes the test evidence, not the production overlap policy. Follow-up
// commands, versions, results and hashes in .local/sr-accept-001-dev-5-20261215/checks.txt.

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
    expect(invoiceA).toMatchObject(A);
    expect(invoiceB).toMatchObject(B);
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
    // No accepted cross-period allocation rule: B-only is mandatory, while
    // already-invoiced intersection orders may be excluded by a future fix.
    // For any intersection line actually present, verify its exact amount and
    // separately report its economic duplication; never require duplication.
    const expectedB = select(
      "intersection",
      "b-only",
      "zero-intersection",
    ).filter(
      (record) =>
        record.orderId === records.get("b-only")!.orderId ||
        invoiceB.lines.some((line) => line.orderId === record.orderId),
    );
    expect(reconcileInvoice(invoiceA, expectedA)).toEqual([]);
    expect(reconcileInvoice(invoiceB, expectedB)).toEqual([]);
    expect(invoiceA.lines).toHaveLength(expectedA.length);
    expect(invoiceB.lines).toHaveLength(expectedB.length);
    expect(invoiceA.amount.amountMinor).toBe(220_000);
    for (const [invoice, expected] of [
      [invoiceA, expectedA],
      [invoiceB, expectedB],
    ] as const) {
      expect(invoice.lines.map((line) => line.orderId).sort()).toEqual(
        expected.map((record) => record.orderId).sort(),
      );
      expect(invoice.amount).toEqual({
        currency: "TWD",
        amountMinor: expected.reduce(
          (sum, record) => sum + record.amountMinor,
          0,
        ),
      });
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
    // A=220000, B=220000, issued=440000, unique=330000,
    // excess=110000 TWD minor. No receipt or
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
    // F1 (Codex2 review of #4007 a63fd0cc): completedAt ties sort by
    // random orderId, not booking order. The old positional [priced, zero]
    // sometimes dropped the priced row, duplicated the zero row and changed
    // both amount and currency. Select by the actual completed orderIds and
    // run each isolated mutation in both invoice-line orders.
    const pricedRecord = records.find(
      (record) => record.amountMinor === 110_000,
    )!;
    const zeroRecord = records.find((record) => record.amountMinor === 0)!;
    expect(invoice.lines).toHaveLength(2);
    const priced = invoice.lines.find(
      (line) => line.orderId === pricedRecord.orderId,
    )!;
    const zero = invoice.lines.find(
      (line) => line.orderId === zeroRecord.orderId,
    )!;
    expect(priced.amount).toEqual({
      currency: "TWD",
      amountMinor: pricedRecord.amountMinor,
    });
    expect(zero.amount).toEqual({
      currency: "TWD",
      amountMinor: zeroRecord.amountMinor,
    });
    expect(priced.orderId).not.toBe(zero.orderId);
    for (const lines of [invoice.lines, [...invoice.lines].reverse()]) {
      const original = { ...invoice, lines };
      expect(reconcileInvoice(original, records)).toEqual([]);
      // Dropping the zero row preserves the invoice total, so only the
      // missing-order audit may flag it.
      expect(
        reconcileInvoice({ ...original, lines: [priced] }, records),
      ).toEqual(["missing_order"]);
      // Keep the total consistent so the duplicate is detected by orderId,
      // not accidentally by the invoice-total check.
      expect(
        reconcileInvoice(
          {
            ...original,
            amount: { currency: "TWD", amountMinor: 220_000 },
            lines: [...lines, { ...priced, lineId: "another-line" }],
          },
          records,
        ),
      ).toEqual(["duplicate_order_line"]);
      expect(
        reconcileInvoice(
          {
            ...original,
            lines: lines.map((line) =>
              line.orderId === zero.orderId
                ? { ...line, lineId: priced.lineId }
                : line,
            ),
          },
          records,
        ),
      ).toEqual(["duplicate_line_id"]);
      expect(
        reconcileInvoice(
          {
            ...original,
            amount: { currency: "TWD", amountMinor: 110_001 },
            lines: lines.map((line) =>
              line.orderId === zero.orderId
                ? { ...line, amount: { currency: "TWD", amountMinor: 1 } }
                : line,
            ),
          },
          records,
        ),
      ).toEqual(["wrong_amount"]);
      expect(
        reconcileInvoice(
          {
            ...original,
            lines: lines.map((line) =>
              line.orderId === zero.orderId
                ? { ...line, amount: { ...line.amount, currency: "USD" } }
                : line,
            ),
          },
          records,
        ),
      ).toEqual(["wrong_amount"]);
    }
  });
});
