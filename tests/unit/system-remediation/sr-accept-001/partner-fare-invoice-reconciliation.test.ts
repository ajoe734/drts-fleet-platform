import { afterEach, describe, expect, it, vi } from "vitest";

import { OpsDispatchEventsService } from "../../../../apps/api/src/common/ops-dispatch-events.service";
import { InMemoryDocumentArtifactStore } from "../../../../apps/api/src/common/document-artifacts";
import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementService } from "../../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { MultiTaxiRepository } from "../../../../apps/api/src/modules/multi-taxi/multi-taxi.repository";
import { OwnedMobilityRepository } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityTaskEventsService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { ServiceProductService } from "../../../../apps/api/src/modules/service-product/service-product.service";
import { TenantPartnerService } from "../../../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import {
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
  ENTERPRISE_QUOTE_FARE_TARIFF,
} from "../../enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";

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
//   the createTenantBooking command/readback below fails without it (old red
//   1/2), then preserves it with zero and null quote source/rule version.
// - F1/payment: getPartnerOrderReceipt -> readOwnedOrderReceipt ->
//   MultiTaxiRepository.findPassengerPayment. Missing dependency returned
//   unavailable (old probe red 1/2); configured empty synthetic DB ledger
//   returns not_recorded/null/null (new green); no payment write is simulated.
// - Fare/authority: real createTenantBooking + completeDriverTask yield two
//   110000 TWD fares, PRICING_AUTHORITY_FORBIDDEN and FARE_QUOTE_UNAVAILABLE.
// - Per-order invoice: generateTenantInvoice from completed task/order join,
//   exactly the three orderId keys once, amounts 110000+110000+0=220000.
// - Local checks: timed Vitest 4.1.4 root 3 files/49 tests, API 4 files/248
//   tests; TS 5.9.3 root/API, scoped ESLint/Prettier, diff --check.
//   API TS required building missing local contracts/control-plane-auth dist.
//   Not claimed: real PG/payment capture, hosted CI, external acceptance.
const TENANT = "tenant-demo-001";
// Asia/Taipei 11:00, outside the tariff's night surcharge window.
const START = "2026-09-15T03:00:00.000Z";
const END = "2026-09-15T04:00:00.000Z";
const PERIOD = {
  tenantId: TENANT,
  periodStart: "2026-09-15T00:00:00.000Z",
  periodEnd: "2026-09-15T23:59:59.000Z",
};
const admin = { actorType: "tenant_admin", actorId: "tenant-admin" } as never;

function harness(
  tariff = ENTERPRISE_QUOTE_FARE_TARIFF as
    | typeof ENTERPRISE_QUOTE_FARE_TARIFF
    | null,
) {
  const audit = new AuditNotificationService();
  const tenantPartner = new TenantPartnerService(audit as never);
  const products = new ServiceProductService(audit as never, undefined);
  // Travel seed is inactive. Activate a real product record with its existing
  // partner_settlement mode, rather than pretending an enterprise order is travel.
  products.createServiceProduct({
    serviceProductType: "travel_agency_transfer",
    displayName: "Synthetic travel package (partner pays directly)",
    timing: "reservation",
    active: true,
    allowedLicenseTypes: ["business_vehicle"],
    defaultBillingMode: "partner_settlement",
    defaultProofRequirements: ["photo"],
  });
  const registry = {
    prepareMatchingSuppressions: () => undefined,
    assertCurrentMatchingSuppressionClear: () => undefined,
    getEligibleCandidates: vi.fn(() => [
      {
        driverId: "driver-accept-001",
        vehicleId: "vehicle-accept-001",
        etaMinutes: 6,
        operatingArea: "taipei",
        serviceBuckets: ["business_dispatch"],
      },
    ]),
    getVehicleDispatchability: vi.fn(() => true),
    getDriverAvailability: vi.fn(() => true),
  };
  const emitter = { emit: () => {} } as never;
  const mobility = new OwnedMobilityService(
    registry as never,
    audit as never,
    {
      registerRecordingAttachmentListener: vi.fn(),
      registerRecordingStateChangeListener: vi.fn(),
      linkOrderToCallSession: vi.fn(),
    } as never,
    new OwnedMobilityTaskEventsService(emitter),
    new OpsDispatchEventsService(emitter),
    undefined,
    tenantPartner,
    // External vehicle-capability/eligibility boundary: travel's declared
    // group size requires a real capacity fact even in this offline harness.
    {
      resolveRuntimeVehicleCapability: () => ({
        active: true,
        seatCount: 4,
        luggageCapacity: 4,
      }),
      resolveServiceProductForOwnedOrder: (order: {
        businessDispatchSubtype: string;
      }) => order.businessDispatchSubtype,
      listEligibleSupply: () => registry.getEligibleCandidates(),
      assertDispatchAssignmentEligible: () => undefined,
    } as never,
    products,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    createEnterpriseGeoServiceStub(),
    createEnterpriseFareRepositoryStub(tariff),
  );
  tenantPartner.registerOrderFeedProvider(() => mobility.listOrders());
  // Mirrors BillingSettlementRepository.listLiveCompletedTenantTrips: join the
  // live completed tasks to their actual orders, with task.fare ?? quote ?? 0.
  // Never seed a successful invoice amount or inject a fake completed trip.
  const completedFeed = vi.fn(
    async (tenantId: string, periodStart: string, periodEnd: string) => {
      const byId = new Map(
        mobility
          .listOrders()
          .filter((o) => o.tenantId === tenantId)
          .map((o) => [o.orderId, o]),
      );
      return mobility
        .listDriverTasks()
        .filter(
          (t) =>
            t.status === "completed" &&
            t.completedAt &&
            t.completedAt >= periodStart &&
            t.completedAt <= periodEnd,
        )
        .flatMap((task) => {
          const order = byId.get(task.orderId);
          return order
            ? [
                {
                  tenantId,
                  driverId: task.driverId,
                  orderId: order.orderId,
                  completedAt: task.completedAt!,
                  grossEarning: task.fare ??
                    order.quotedFare ?? { currency: "TWD", amountMinor: 0 },
                  orderSource: order.orderSource,
                  serviceBucket: order.serviceBucket,
                  businessDispatchSubtype: order.businessDispatchSubtype,
                  costCenterCode: order.costCenter,
                  partnerId: order.partnerId,
                  partnerProgramId: order.partnerProgramId,
                  partnerEntrySlug: order.partnerEntrySlug,
                  eligibilityVerificationId: order.eligibilityVerificationId,
                  issuerAuthorizationRef: order.issuerAuthorizationRef,
                  benefitReference: order.benefitReference,
                },
              ]
            : [];
        });
    },
  );
  const billing = new BillingSettlementService(
    audit,
    {
      isEnabled: () => true,
      loadState: async () => ({
        tenantBillingProfiles: [],
        tenantInvoices: [],
        driverFeePlans: [],
        driverStatements: [],
        reimbursementBatches: [],
        reconciliationIssues: [],
      }),
      persistChanges: async () => {},
      reportPersistenceFailure: vi.fn(),
      listLiveCompletedTenantTrips: completedFeed,
      listLiveDriverTripsInPeriod: async () => [],
      listLiveDriverTripsInPeriodForDriver: async () => [],
    } as never,
    undefined,
    undefined,
    new InMemoryDocumentArtifactStore(),
  );
  return { mobility, billing, completedFeed, products };
}

function command(
  subtype:
    | "enterprise_dispatch"
    | "credit_card_airport_transfer"
    | "travel_agency_transfer",
) {
  return {
    businessDispatchSubtype: subtype,
    reservationWindowStart: START,
    reservationWindowEnd: END,
    pickup: { address: "Synthetic pickup" },
    dropoff: { address: "Synthetic dropoff" },
    passenger: { name: "Synthetic rider", phone: "0912345678" },
    ...(subtype === "credit_card_airport_transfer"
      ? { direction: "dropoff" }
      : {}),
    ...(subtype === "travel_agency_transfer"
      ? {
          partnerBookingDetails: {
            subtype: "travel_agency_transfer",
            groupCode: "synthetic-package",
            groupSize: 1,
            planFareBasis: "included_in_tour" as const,
            itineraryLink: "https://example.test/package",
            rosterPassengers: ["Synthetic rider"],
            meetingPoint: "Synthetic pickup",
          },
        }
      : {}),
  };
}

async function complete(
  mobility: OwnedMobilityService,
  orderId: string,
  index: number,
) {
  const job = mobility.dispatchOrder(
    orderId,
    { mode: "auto" },
    `dispatch-${index}`,
  );
  const assignment = await mobility.assignDispatch(
    {
      dispatchJobId: job.dispatchJobId,
      vehicleId: "vehicle-accept-001",
      driverId: "driver-accept-001",
    },
    `assign-${index}`,
  );
  const id = assignment.taskId;
  await mobility.acceptDriverTask(id, {
    acceptedAt: "2026-09-15T01:05:00.000Z",
  });
  await mobility.departDriverTask(id, {
    departedAt: "2026-09-15T01:10:00.000Z",
  });
  await mobility.arrivedPickup(id, { arrivedAt: "2026-09-15T01:20:00.000Z" });
  await mobility.startDriverTask(id, { startedAt: "2026-09-15T01:25:00.000Z" });
  await mobility.completeDriverTask(
    id,
    {
      completedAt: "2026-09-15T01:45:00.000Z",
      actualDistanceKm: 12.5,
      actualDurationSec: 1200,
      proof: { photos: ["cHJvb2Y="] },
    },
    `complete-${index}`,
  );
  const task = mobility.listDriverTasks().find((t) => t.taskId === id)!;
  expect(task).toMatchObject({ orderId, status: "completed" });
  expect(mobility.getOrder(orderId).status).toBe("completed");
  return task;
}

// Attach actual read repositories only after creation/completion: the DB stub
// simulates a persisted snapshot of those same live records and an empty
// payment table, not a payment capture or a replacement receipt projection.
async function readEmptyLedgerReceipt(
  mobility: OwnedMobilityService,
  orderId: string,
) {
  const order = mobility.getOrder(orderId);
  const tasks = mobility.getDriverTasksForOrder(orderId);
  const reads: string[] = [];
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    expect(values).toEqual([orderId]);
    const rows = (data: unknown[]) => ({
      rows: structuredClone(data),
      rowCount: data.length,
    });
    if (
      sql.replace(/\s+/g, " ").trim().startsWith("SELECT jsonb_build_object(")
    ) {
      reads.push("context");
      return rows([
        {
          record: {
            orders: [order],
            dispatchJobs: tasks.map((task) =>
              mobility.getDispatchJob(task.dispatchJobId),
            ),
            dispatchAssignments:
              mobility.getDispatchAssignmentsForOrder(orderId),
            driverTasks: tasks,
            dispatchAttempts: [],
            dispatchTraceLogs: [],
            passengerDisclosureSnapshots: [],
          },
        },
      ]);
    }
    if (sql.includes("FROM ops.phase1_owned_orders")) {
      reads.push("order");
      return rows([{ record: order }]);
    }
    if (sql.includes("FROM billing.multi_taxi_passenger_payments")) {
      reads.push("payment");
      return rows([]);
    }
    throw new Error(`Unexpected synthetic receipt DB read: ${sql}`);
  });
  const database = { isEnabled: () => true, query } as never;
  const payments = new MultiTaxiRepository(database);
  Reflect.set(
    mobility,
    "ownedMobilityRepository",
    new OwnedMobilityRepository(database, payments),
  );
  Reflect.set(mobility, "multiTaxiRepository", payments);
  const receipt = await mobility.getPartnerOrderReceipt(orderId);
  return { receipt, reads };
}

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
