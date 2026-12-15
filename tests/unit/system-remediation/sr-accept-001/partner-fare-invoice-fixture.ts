import { expect, vi } from "vitest";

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

// Synthetic external joins; production creation, completion and invoice service.
export const TENANT = "tenant-demo-001";
// Asia/Taipei 11:00, outside the tariff's night surcharge window.
export const START = "2026-09-15T03:00:00.000Z";
export const END = "2026-09-15T04:00:00.000Z";
export const PERIOD = {
  tenantId: TENANT,
  periodStart: "2026-09-15T00:00:00.000Z",
  periodEnd: "2026-09-15T23:59:59.000Z",
};
export const admin = {
  actorType: "tenant_admin",
  actorId: "tenant-admin",
} as never;

export function harness(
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
  const persistChanges = vi.fn(async () => {});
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
      persistChanges,
      reportPersistenceFailure: vi.fn(),
      listLiveCompletedTenantTrips: completedFeed,
      listLiveDriverTripsInPeriod: async () => [],
      listLiveDriverTripsInPeriodForDriver: async () => [],
    } as never,
    undefined,
    undefined,
    new InMemoryDocumentArtifactStore(),
  );
  return { mobility, billing, completedFeed, persistChanges, products };
}

export function command(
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

export async function complete(
  mobility: OwnedMobilityService,
  orderId: string,
  index: number,
  completedAt = "2026-09-15T01:45:00.000Z",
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
      completedAt,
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
export async function readEmptyLedgerReceipt(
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
