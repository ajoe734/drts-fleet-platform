import { afterEach, describe, expect, it, vi } from "vitest";
import { ENTERPRISE_QUOTE_FARE_TARIFF } from "../../enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";
import {
  TENANT,
  PERIOD,
  admin,
  harness,
  command,
  complete,
  readEmptyLedgerReceipt,
} from "./partner-fare-invoice-fixture";

// SR-ACCEPT-001-DEV-2 -> SR-ACCEPT-001: synthetic offline reconciliation only.
// External geo/tariff, dispatch eligibility, PDF storage and the authoritative
// completed-order join are isolated; creation, task transitions, invoice mapping
// and aggregation remain production services. No payment or external acceptance.
// Evidence for SR-ACCEPT-001 hand-back (base 00e8c4d9c, PRs #3537/#3741
// merged): createTenantBooking/completeDriverTask -> three actual orderId keys,
// 110000 + 110000 + 0 = 220000 TWD minor; partner travel group is billed at
// zero, invoice stays issued; a successful empty ledger read is not_recorded,
// not captured. Negative paths reject forged fare and unavailable tariff.
// F1 (Codex2 review 27672583fa7c477eb9e98e96111ba61df23936f6):
// old command had only groupCode; adding the planFareBasis readback assertion
// alone failed (Vitest 4.1.4, 1 failed / 1 passed, line 304). The corrected
// command carries the selected included_in_tour declaration. An unconfigured
// payment dependency repro returned unavailable (1 failed/1 passed), not the
// required not_recorded. Receipt now uses the real service and repositories
// with only synthetic DB reads at the boundary.
// Not tested: production PG join, payment transactions, live acceptance,
// external geo/tariff, or hosted CI (candidate handoff triggers CI tracking).
// Acceptance / review evidence (F1 review of #3936, 27672583f -> this candidate):
// - F1/travel: buildPartnerTravelBookingDetails (partner-booking-form.ts) and
//   PartnerBookingDetails (contracts/index.ts) use planFareBasis=included_in_tour;
//   the createTenantBooking fixture command/readback fails without it (old red
//   1/2), then preserves it with zero and null quote source/rule version.
// - F1/payment: getPartnerOrderReceipt -> readOwnedOrderReceipt ->
//   MultiTaxiRepository.findPassengerPayment. Missing dependency returned
//   unavailable (old probe red 1/2); configured empty synthetic DB ledger
//   returns not_recorded/null/null (new green); no payment write is simulated.
// - Fare/authority: real createTenantBooking + completeDriverTask yield two
//   110000 TWD fares, PRICING_AUTHORITY_FORBIDDEN and FARE_QUOTE_UNAVAILABLE.
// - Per-order invoice: generateTenantInvoice from completed task/order join,
//   exactly the three orderId keys once, amounts 110000+110000+0=220000.
// - DEV-2 local checks: timed Vitest 4.1.4 root 3 files/49 tests, API 4
//   files/248 tests; TS 5.9.3 root/API, scoped ESLint/Prettier, diff --check.
//   DEV-5 moves the shared constructors into partner-fare-invoice-fixture.ts;
//   see overlapping-period-invoice-reconciliation.test.ts for this round's
//   check results and cross-period exposure. No real PG/payment/live acceptance.

afterEach(() => vi.useRealTimers());

describe("SR-ACCEPT-001 synthetic fixed fare / partner settlement invoice reconciliation", () => {
  it("reconciles each actual completed order once, including partner-paid zero, without treating zero as collected", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-15T01:00:00.000Z"));
    const { mobility, billing, completedFeed, products } = harness();
    const records = [] as Array<{ orderId: string; amountMinor: number }>;
    for (const [index, subtype] of (
      [
        "enterprise_dispatch",
        "credit_card_airport_transfer",
        "travel_agency_transfer",
      ] as const
    ).entries()) {
      const created = await mobility.createTenantBooking(
        command(subtype) as never,
        TENANT,
        admin,
        `create-${index}`,
      );
      const order = mobility.getOrder(created.orderId);
      expect(order.serviceProductCode).toBe(subtype);
      expect(
        products.getRuntimeServiceProductByType(subtype)?.defaultBillingMode,
      ).toBe(
        subtype === "travel_agency_transfer"
          ? "partner_settlement"
          : subtype === "credit_card_airport_transfer"
            ? "fixed_fare"
            : "tenant_invoice",
      );
      expect(order.fixedPrice).toBe(true);
      if (subtype === "travel_agency_transfer") {
        expect(order.quotedFare).toMatchObject({ amountMinor: 0 });
        expect(order.quotedFareSource).toBeNull();
        expect(order.quotedFareRuleVersion).toBeNull();
        expect(order.partnerBookingDetails).toMatchObject({
          subtype: "travel_agency_transfer",
          groupCode: "synthetic-package",
          planFareBasis: "included_in_tour",
        });
      } else {
        expect(order.quotedFare).toMatchObject({
          currency: "TWD",
          amountMinor: 110_000,
        });
        expect(order.quotedFareSource).toBe("platform_pricing_rule");
        expect(order.quotedFareRuleVersion).toBe(
          ENTERPRISE_QUOTE_FARE_TARIFF.version,
        );
      }
      const task = await complete(mobility, created.orderId, index);
      expect(task.fare).toEqual(order.quotedFare);
      records.push({
        orderId: created.orderId,
        amountMinor: task.fare!.amountMinor,
      });
    }
    expect(new Set(records.map((r) => r.orderId)).size).toBe(3);
    expect(records.map((r) => r.amountMinor)).toEqual([110_000, 110_000, 0]);
    vi.setSystemTime(new Date("2026-09-16T12:00:00.000Z"));
    const invoice = await billing.generateTenantInvoice(
      TENANT,
      PERIOD,
      "invoice-reconcile",
    );
    expect(completedFeed).toHaveBeenCalledWith(
      TENANT,
      PERIOD.periodStart,
      PERIOD.periodEnd,
    );
    const byId = new Map(records.map((r) => [r.orderId, r.amountMinor]));
    expect(invoice.tenantId).toBe(TENANT);
    expect(invoice.invoiceId).toMatch(/^invoice-/);
    expect(new Set(invoice.lines.map((line) => line.lineId)).size).toBe(
      byId.size,
    );
    expect(invoice.lines).toHaveLength(byId.size); // catches extra/duplicate lines
    expect(new Set(invoice.lines.map((l) => l.orderId))).toEqual(
      new Set(byId.keys()),
    ); // catches missing lines
    for (const line of invoice.lines) {
      expect(line.amount).toEqual({
        currency: "TWD",
        amountMinor: byId.get(line.orderId),
      });
    }
    expect(invoice.amount).toEqual({
      currency: "TWD",
      amountMinor: records.reduce((sum, r) => sum + r.amountMinor, 0),
    });
    expect(invoice.status).toBe("issued"); // invoice issuance is not payment evidence
    const travelOrderId = records[2]!.orderId;
    expect(
      invoice.lines.find((l) => l.orderId === travelOrderId)?.amount
        .amountMinor,
    ).toBe(0);
    // The formal read-only receipt separates zero quote/actual fare from an
    // absent payment row. The configured repository must read the empty ledger;
    // an unconfigured repository would return unavailable, not not_recorded.
    const { receipt, reads } = await readEmptyLedgerReceipt(
      mobility,
      travelOrderId,
    );
    expect(receipt).toMatchObject({
      orderId: travelOrderId,
      orderStatus: "completed",
      quotedFare: { currency: "TWD", amountMinor: 0 },
      completion: {
        taskId: mobility.getDriverTasksForOrder(travelOrderId)[0]!.taskId,
        actualFare: { currency: "TWD", amountMinor: 0 },
      },
    });
    expect(receipt.payment).toEqual({
      availability: "not_recorded",
      status: null,
      amount: null,
    });
    expect(reads).toEqual(["order", "context", "payment"]);
  });

  it("rejects tenant-supplied price and unavailable published tariff on the real creation path", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-15T01:00:00.000Z"));
    const { mobility } = harness(null);
    await expect(async () =>
      mobility.createTenantBooking(
        {
          ...command("enterprise_dispatch"),
          quotedFare: { currency: "TWD", amountMinor: 1 },
        } as never,
        TENANT,
        admin,
      ),
    ).rejects.toMatchObject({
      response: { error: { code: "PRICING_AUTHORITY_FORBIDDEN" } },
    });
    await expect(async () =>
      mobility.createTenantBooking(
        command("enterprise_dispatch") as never,
        TENANT,
        admin,
      ),
    ).rejects.toMatchObject({
      response: { error: { code: "FARE_QUOTE_UNAVAILABLE" } },
    });
    expect(
      mobility.listOrders().filter((o) => o.tenantId === TENANT),
    ).toHaveLength(0);
  });
});
