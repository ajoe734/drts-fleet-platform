import { EventEmitter2 } from "@nestjs/event-emitter";
import { describe, expect, it, vi } from "vitest";

import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import {
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
  ENTERPRISE_QUOTE_DAYTIME_RESERVATION_WINDOW_START,
  ENTERPRISE_QUOTE_FARE_TARIFF,
} from "../../../../tests/unit/enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";

// Constructor positional-arg count for OwnedMobilityService; see the NOTE
// comments on the class constructor explaining why new optional deps are
// always appended last to avoid silently shifting existing unit-test
// harnesses. Index 24 = passengerRouteGeoService, 25 = referralFareRepository
// (both @Optional, reused here -- not referral-specific -- as the published
// tariff + route source for enterprise/tenant booking fare quotes).
const CONSTRUCTOR_ARG_COUNT = 28;
const GEO_SERVICE_ARG_INDEX = 24;
const FARE_REPOSITORY_ARG_INDEX = 25;

function createHarness(deps: {
  geoService?: unknown;
  fareRepository?: unknown;
} = {}) {
  const regulatoryRegistryService = {
    getEligibleCandidates: vi.fn(() => []),
    getVehicleDispatchability: vi.fn(() => true),
    getDriverAvailability: vi.fn(() => true),
    prepareMatchingSuppressions: vi.fn(),
    assertCurrentMatchingSuppressionClear: vi.fn(),
  };
  const auditNotificationService = new AuditNotificationService();
  const callcenterService = {
    registerRecordingAttachmentListener: vi.fn(),
    registerRecordingStateChangeListener: vi.fn(),
    linkOrderToCallSession: vi.fn(),
  };
  const taskEventsService = new OwnedMobilityTaskEventsService(
    new EventEmitter2(),
  );
  const opsDispatchEventsService = new OpsDispatchEventsService(
    new EventEmitter2(),
  );
  const args: unknown[] = Array(CONSTRUCTOR_ARG_COUNT).fill(undefined);
  args[0] = regulatoryRegistryService;
  args[1] = auditNotificationService;
  args[2] = callcenterService;
  args[3] = taskEventsService;
  args[4] = opsDispatchEventsService;
  args[GEO_SERVICE_ARG_INDEX] = deps.geoService;
  args[FARE_REPOSITORY_ARG_INDEX] = deps.fareRepository;
  return Reflect.construct(OwnedMobilityService, args) as OwnedMobilityService;
}

const baseCommand = {
  businessDispatchSubtype: "enterprise_dispatch" as const,
  reservationWindowStart: ENTERPRISE_QUOTE_DAYTIME_RESERVATION_WINDOW_START,
  reservationWindowEnd: ENTERPRISE_QUOTE_DAYTIME_RESERVATION_WINDOW_START,
  pickup: { address: "Taipei HQ" },
  dropoff: { address: "Enterprise Client Site" },
  passenger: { name: "Enterprise Rider", phone: "0911222333" },
};

describe("OwnedMobilityService.createTenantBooking fare quote (ENTERPRISE-BOOKING-QUOTE-FROM-PRICING-20261209)", () => {
  it("fails closed with FARE_QUOTE_UNAVAILABLE instead of silently stamping the old 1500 TWD / enterprise_dispatch.default.v1 platform placeholder when no pricing infra is wired", () => {
    const service = createHarness();

    // The guard throws synchronously (no tariff/geo provider to await), so
    // createTenantBooking throws immediately instead of returning a Promise --
    // matching its pre-existing MaybePromise contract for callers that don't
    // wire pricing infra at all.
    expect(() =>
      service.createTenantBooking(baseCommand, "tenant-demo-001"),
    ).toThrowError(expect.objectContaining({ code: "FARE_QUOTE_UNAVAILABLE" }));
  });

  it("prices the booking from the published tariff + route instead of the hardcoded platform default", async () => {
    const fareRepository = createEnterpriseFareRepositoryStub();
    const geoService = createEnterpriseGeoServiceStub();
    const service = createHarness({ geoService, fareRepository });

    const booking = await service.createTenantBooking(
      baseCommand,
      "tenant-demo-001",
    );
    const order = service.getOrder(booking.orderId);

    expect(order.fixedPrice).toBe(true);
    expect(order.quotedFareSource).toBe("platform_pricing_rule");
    expect(order.quotedFareRuleVersion).toBe(
      ENTERPRISE_QUOTE_FARE_TARIFF.version,
    );
    expect(order.quotedFareRuleVersion).not.toBe(
      "enterprise_dispatch.default.v1",
    );
    // baseFare(100) + ceil(50_000m / 1_000m) * distanceRate(20) = 1,100 TWD,
    // daytime (no night surcharge) -> 110_000 minor units. Computed from the
    // real tariff/route fixture, not asserted as an opaque magic number.
    expect(order.quotedFare).toEqual({ currency: "TWD", amountMinor: 110_000 });
    expect(order.quotedFare.amountMinor).not.toBe(150_000);
    expect(fareRepository.publishedTariff).toHaveBeenCalledWith(
      baseCommand.reservationWindowStart,
    );
  });

  it("fails closed without defaulting to the platform placeholder when no tariff covers the pickup time", async () => {
    const fareRepository = createEnterpriseFareRepositoryStub(null);
    const geoService = createEnterpriseGeoServiceStub();
    const service = createHarness({ geoService, fareRepository });

    await expect(
      service.createTenantBooking(baseCommand, "tenant-demo-001"),
    ).rejects.toMatchObject({ code: "FARE_QUOTE_UNAVAILABLE" });
  });

  it("fails closed without defaulting to the platform placeholder when the route provider is unavailable", async () => {
    const fareRepository = createEnterpriseFareRepositoryStub();
    const geoService = createEnterpriseGeoServiceStub(null);
    const service = createHarness({ geoService, fareRepository });

    // GeoService.route() failures (e.g. provider outage) propagate as-is --
    // same as quoteReferralPassengerFare, which only wraps estimateFare's own
    // RangeError into FARE_QUOTE_UNAVAILABLE. The contract under test here is
    // simply "never silently falls back to a default fare".
    await expect(
      service.createTenantBooking(baseCommand, "tenant-demo-001"),
    ).rejects.toThrow("controlled route provider failure");
  });

  it("resolves coordinates via GeoService.resolve when pickup/dropoff only carry address text", async () => {
    const fareRepository = createEnterpriseFareRepositoryStub();
    const geoService = createEnterpriseGeoServiceStub();
    const service = createHarness({ geoService, fareRepository });

    await service.createTenantBooking(baseCommand, "tenant-demo-001");

    expect(geoService.resolve).toHaveBeenCalledTimes(2);
    expect(geoService.route).toHaveBeenCalledTimes(1);
  });

  it("skips geocoding and routes directly when pickup/dropoff already carry coordinates", async () => {
    const fareRepository = createEnterpriseFareRepositoryStub();
    const geoService = createEnterpriseGeoServiceStub();
    const service = createHarness({ geoService, fareRepository });

    await service.createTenantBooking(
      {
        ...baseCommand,
        pickup: { address: "Taipei HQ", lat: 25.03, lng: 121.56 },
        dropoff: { address: "Client Site", lat: 25.08, lng: 121.6 },
      },
      "tenant-demo-001",
    );

    expect(geoService.resolve).not.toHaveBeenCalled();
    expect(geoService.route).toHaveBeenCalledTimes(1);
  });
});
