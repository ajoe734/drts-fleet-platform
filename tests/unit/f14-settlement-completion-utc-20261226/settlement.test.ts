import { describe, expect, it, vi } from "vitest";
import { PLATFORM_CURRENCY } from "@drts/contracts";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementService } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { BillingSettlementRepository } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.repository";
import { settlementChannelKeyForTrip } from "../../../apps/api/src/modules/billing-settlement/settlement-matrix";
import { FleetPartnerService } from "../../../apps/api/src/modules/fleet-partner/fleet-partner.service";
import type { OwnedMobilityTripCompletedEvent } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-events";

const issuer = "f14-issuer";
const driverId = "f14-driver";
function card(
  orderId: string,
  completedAt: string,
): OwnedMobilityTripCompletedEvent {
  return {
    tenantId: issuer,
    driverId,
    orderId,
    completedAt,
    bookingId: null,
    orderSource: "portal",
    serviceBucket: "business_dispatch",
    businessDispatchSubtype: "credit_card_airport_transfer",
    grossEarning: { currency: PLATFORM_CURRENCY, amountMinor: 113000 },
    costCenterCode: null,
    riderId: null,
    partnerId: "f14-bank",
    partnerProgramId: "f14-card",
    partnerEntrySlug: "f14-card",
    eligibilityVerificationId: "eligibility",
    issuerAuthorizationRef: "auth",
    benefitReference: "benefit",
  };
}

describe("completion is one UTC instant across statements", () => {
  it.each([
    ["2026-09-30T16:30:00Z", "2026-09", "2026-10"],
    ["2026-09-30T16:30:00.000Z", "2026-09", "2026-10"],
    ["2026-10-01T00:30:00+08:00", "2026-09", "2026-10"],
    ["2026-12-31T19:00:00-05:00", "2027-01", "2026-12"],
    ["2027-01-01T07:59:59.999+08:00", "2026-12", "2027-01"],
  ])(
    "lists the original ride exactly once for %s",
    async (at, included, excluded) => {
      const service = new BillingSettlementService(
        new AuditNotificationService(),
      );
      const event = card("once", at);
      await service.handleOwnedMobilityTripCompleted(event);
      await service.handleOwnedMobilityTripCompleted(event);
      await service.handleOwnedMobilityTripCompleted({
        ...event,
        orderId: "another",
        tenantId: "other-issuer",
        driverId: "other-driver",
      });
      const list = await service.listTenantSettlementStatements(issuer);
      expect(list.map((row) => row.period)).toEqual([included]);
      for (const row of [
        list[0]!,
        await service.getTenantSettlementStatement(issuer, included),
      ]) {
        expect(row.lines.map((line) => line.tripId)).toEqual(["once"]);
        expect(row.totals.fareTotal.amountMinor).toBe(113000);
      }
      expect(
        (await service.getTenantSettlementStatement(issuer, excluded)).lines,
      ).toEqual([]);
      expect(
        (
          await service.listSettlementTripsForPeriodMonth(included, driverId)
        ).map((t) => t.orderId),
      ).toEqual(["once"]);
      expect(
        await service.listSettlementTripsForPeriodMonth(excluded, driverId),
      ).toEqual([]);
    },
  );
  it("sorts actual instants with order ID tie-breaks and ignores invalid completion dates", async () => {
    const service = new BillingSettlementService(
      new AuditNotificationService(),
    );
    for (const [id, at] of Object.entries({
      first: "2026-09-30T12:00:00-05:00",
      last: "2026-10-01T00:15:00+08:00",
      middleB: "2026-09-30T16:30:00Z",
      middleA: "2026-10-01T00:30:00.000+08:00",
      invalid: "n/a",
      invalidYear: "0000-01-01T00:00:00Z",
      invalidMonth: "2026-13-21T11:00:00Z",
      shortMonth: "2026-04-31T10:00:00Z",
      impossible: "2026-02-30T12:30:00Z",
      badOffset: "2026-09-30T23:50:00+40:00",
    }))
      await service.handleOwnedMobilityTripCompleted(card(id, at));
    const expected = ["first", "middleA", "middleB", "last"];
    const statements = await service.listTenantSettlementStatements(issuer);
    expect(statements.map((s) => s.period)).toEqual(["2026-09"]);
    expect(statements[0]!.lines.map((l) => l.tripId)).toEqual(expected);
    expect(
      (
        await service.listSettlementTripsForPeriodMonth("2026-09", driverId)
      ).map((t) => t.orderId),
    ).toEqual(["first", "middleB", "middleA", "last"]);
  });

  it("preserves source order and amounts in a driver batch for simultaneous trips", async () => {
    const service = new BillingSettlementService(
      new AuditNotificationService(),
    );
    await service.publishDriverFeePlan({
      planName: "Same instant",
      version: "f14-simultaneous",
      serviceFeeBps: 1000,
      reimbursementMode: "platform_funded",
    });
    const pairs = [
      ["order-minor-12345", 12345],
      ["order-minor-00001", 1],
    ] as const;
    for (const [orderId, amountMinor] of pairs) {
      await service.handleOwnedMobilityTripCompleted({
        ...card(orderId, "2026-09-30T16:30:00.000Z"),
        grossEarning: { currency: PLATFORM_CURRENCY, amountMinor },
      });
    }
    await service.generateDriverStatements({
      periodMonth: "2026-09",
      driverId,
    });
    const batches = service.listReimbursementBatches({ driverId });
    expect(batches).toHaveLength(1);
    expect(
      batches[0]!.items.map((item) => [item.orderId, item.amount.amountMinor]),
    ).toEqual(pairs);
    expect(batches[0]!.totalAmount.amountMinor).toBe(12346);
  });

  it.each([
    ["2026-09", "2026-10-01T00:30:00+08:00", "2026-09-30T17:00:00Z", "2026-10"],
    // The fleet affiliation and rule start at midnight UTC on January 1.
    ["2026-01", "2025-12-31T19:00:00-05:00", "2026-01-01T00:01:00Z", "2025-12"],
  ])(
    "keeps fleet lines in the driver's UTC month %s on rebuild",
    async (period, earlier, later, excluded) => {
      const billing = new BillingSettlementService(
        new AuditNotificationService(),
      );
      await billing.publishDriverFeePlan({
        planName: "Fleet month",
        version: "f14-fleet",
        serviceFeeBps: 1500,
        reimbursementMode: "platform_funded",
      });
      const fleet = new FleetPartnerService(
        billing,
        { listOrders: () => [] } as never,
        {
          listDrivers: () => [],
          listVehicles: () => [],
          listSupplyPairs: () => [],
        } as never,
      );
      for (const event of [card("earlier", earlier), card("later", later)]) {
        await billing.handleOwnedMobilityTripCompleted({
          ...event,
          driverId: "drv-demo-001",
        });
      }
      const fleetId = "fleet-demo-001";
      const trips = await fleet.listPortalTrips(fleetId, period);
      const statements = await fleet.listFleetPartnerStatements(
        fleetId,
        period,
      );
      expect(statements).toHaveLength(1);
      expect(statements[0]!.lines.map((line) => line.orderId)).toEqual([
        "later",
        "earlier",
      ]);
      expect(trips.map((trip) => trip.orderId)).toEqual(["later", "earlier"]);
      expect(trips.every((trip) => trip.sponsorFunded)).toBe(true);
      // Read all rebuilt statements without asking the driver batch to open an empty month.
      const rebuilt = await fleet.listFleetPartnerStatements(fleetId);
      expect(rebuilt.map((row) => row.periodMonth)).toEqual([period]);
      expect(
        await billing.listSettlementTripsForPeriodMonth(
          excluded,
          "drv-demo-001",
        ),
      ).toEqual([]);
    },
  );
});

describe("referral attribution belongs to the booked order", () => {
  const referral = {
    orderSource: "portal",
    partnerId: "p",
    businessDispatchSubtype: "enterprise_dispatch",
    referralAttributed: true,
  };
  it("finds a replayed referral once in the UTC month and excludes other entries", async () => {
    const service = new BillingSettlementService(
      new AuditNotificationService(),
    );
    const slug = "referral-demo-community";
    const event: OwnedMobilityTripCompletedEvent = {
      ...card("referral-utc", "2026-10-01T00:30:00+08:00"),
      tenantId: "tenant-demo-001",
      businessDispatchSubtype: "enterprise_dispatch" as const,
      partnerId: "partner-referral-demo-001",
      partnerProgramId: null,
      partnerEntrySlug: slug,
      benefitReference: null,
      eligibilityVerificationId: null,
      issuerAuthorizationRef: null,
      grossEarning: { currency: PLATFORM_CURRENCY, amountMinor: 28000 },
    };
    await service.handleOwnedMobilityTripCompleted(event);
    await service.handleOwnedMobilityTripCompleted(event);
    await service.handleOwnedMobilityTripCompleted({
      ...event,
      orderId: "elsewhere",
      partnerEntrySlug: "other-entry",
    });
    const list = await service.listReferralStatements(slug);
    const september = await service.getReferralStatement(slug, "2026-09");
    expect(list.find((row) => row.period === "2026-09")).toMatchObject({
      lines: september.lines,
      totals: september.totals,
    });
    expect(september.lines.map((line) => line.tripId)).toEqual([event.orderId]);
    expect(september.totals.gmv.amountMinor).toBe(28000);
    expect(september.totals.shareTotal.amountMinor).toBe(4200);
    expect((await service.getReferralStatement(slug, "2026-10")).lines).toEqual(
      [],
    );
  });
  it("preserves issuer, legacy, forwarded, phone and enterprise classifications", () => {
    expect(settlementChannelKeyForTrip(referral)).toBe("partner_referral");
    expect(
      settlementChannelKeyForTrip({ ...referral, orderSource: "phone" }),
    ).toBe("phone_dispatch");
    expect(
      settlementChannelKeyForTrip({
        ...referral,
        orderSource: "external_platform",
      }),
    ).toBe("forwarded_shadow");
    expect(
      settlementChannelKeyForTrip({
        ...referral,
        businessDispatchSubtype: "credit_card_airport_transfer",
      }),
    ).toBe("partner_airport");
    expect(settlementChannelKeyForTrip({ partnerId: "legacy" })).toBe(
      "partner_airport",
    );
    expect(settlementChannelKeyForTrip({ orderSource: "portal" })).toBe(
      "tenant_enterprise",
    );
  });
  it.each([
    "tenantId",
    "partnerId",
    "partnerProgramId",
    "entrySlug",
    "businessDispatchSubtype",
    "missing",
    "matching",
  ])("checks original referral quote identity (%s)", async (field) => {
    const order = {
      ...card("referral", "2026-09-30T16:30:00Z"),
      businessDispatchSubtype: "enterprise_dispatch" as const,
      partnerId: "p",
      partnerProgramId: "program",
      partnerEntrySlug: "channel",
      benefitReference: null,
      issuerAuthorizationRef: null,
      eligibilityVerificationId: null,
    };
    const quote = {
      quoteId: "original",
      tenantId: issuer,
      partnerId: "p",
      partnerProgramId: "program",
      entrySlug: "channel",
      businessDispatchSubtype: "enterprise_dispatch",
      ...(field === "matching" ? {} : { [field]: "other" }),
    };
    const record = {
      ...order,
      referralPassengerLifecycle: field === "missing" ? undefined : { quote },
    };
    const query = vi.fn(async () => ({ rows: [{ record }] }));
    const repository = new BillingSettlementRepository({
      isEnabled: () => true,
      query,
    } as never);
    expect(await repository.hasReferralBooking(order)).toBe(
      field === "matching",
    );
    expect(query).toHaveBeenCalledWith(expect.any(String), [order.orderId]);
    if (field === "matching") {
      for (const mismatch of [
        { orderId: "different-order" },
        { tenantId: "different-issuer" },
        { partnerId: "another-partner" },
        { partnerEntrySlug: "another-entry" },
        { partnerProgramId: "another-program" },
      ]) {
        expect(
          await repository.hasReferralBooking({ ...order, ...mismatch }),
        ).toBe(false);
      }
    }
  });
});
