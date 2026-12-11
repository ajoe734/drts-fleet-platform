import { vi } from "vitest";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import type { FareTariff } from "../../../apps/api/src/modules/passenger-app/fare/fare.types";
import type { PassengerFareRepository } from "../../../apps/api/src/modules/passenger-app/fare/passenger-fare.repository";

/**
 * Shared published-tariff + geo stubs for ENTERPRISE-BOOKING-QUOTE-FROM-PRICING-20261209.
 * Reused across the test files that construct OwnedMobilityService directly (not via
 * the referral domain-fixture) so every test exercising createTenantBooking's new
 * tariff-backed fare path prices trips consistently and can assert on a fare derived
 * from the real estimateFare formula instead of a magic number.
 *
 * Day-time, well above any 100_000-minor approval threshold used by existing
 * governance tests: baseFare(100) + ceil((50000-1)/1000)*20 = 1100 TWD => 110000 minor.
 */
export const ENTERPRISE_QUOTE_FARE_TARIFF: FareTariff = {
  version: "enterprise-quote-unit-v1",
  effectiveAt: "2020-01-01T00:00:00Z",
  effectiveUntil: null,
  baseFare: 100,
  // validateFareTariff requires baseDistanceMeters >= 1.
  baseDistanceMeters: 1,
  distanceRate: 20,
  distanceIncrementMeters: 1000,
  delayRate: 5,
  delayIncrementSeconds: 60,
  nightSurchargeAmount: 30,
  nightSurchargeWindowStart: "22:00",
  nightSurchargeWindowEnd: "06:00",
  additionalFees: {},
  distanceRounding: "ceil",
  delayRounding: "ceil",
  totalRounding: "ceil",
  totalIncrement: 1,
  nightApplication: "pickup",
  sourceReference: "unit-enterprise-quote-tariff",
};

export const ENTERPRISE_QUOTE_ROUTE = {
  distanceMeters: 50_000,
  durationSeconds: 3600,
  provider: "unit-test-route-provider",
  generatedAt: new Date().toISOString(),
};

/**
 * A fixed, far-future, daytime (Asia/Taipei 11:00, no DST) reservation instant:
 * outside the tariff's 22:00-06:00 night window, so estimateFare's night
 * surcharge never applies and tests can assert an exact fare deterministically.
 */
export const ENTERPRISE_QUOTE_DAYTIME_RESERVATION_WINDOW_START =
  "2099-06-15T03:00:00.000Z";

export function createEnterpriseFareRepositoryStub(
  tariff: FareTariff | null = ENTERPRISE_QUOTE_FARE_TARIFF,
): PassengerFareRepository {
  return {
    publishedTariff: vi.fn(async () => tariff),
  } as unknown as PassengerFareRepository;
}

export function createEnterpriseGeoServiceStub(
  route: typeof ENTERPRISE_QUOTE_ROUTE | null = ENTERPRISE_QUOTE_ROUTE,
): GeoService {
  return {
    resolve: vi.fn(
      async ({
        addressText,
        selectedByActorId,
      }: {
        addressText: string;
        selectedByActorId?: string | null;
      }) => ({
        address: {
          address: addressText,
          lat: 25.03,
          lng: 121.56,
          coordinateSource: "google_geocoding",
          selectedByActorId,
          resolvedAt: new Date().toISOString(),
        },
      }),
    ),
    route: vi.fn(async () => {
      if (!route) throw new Error("controlled route provider failure");
      return route;
    }),
  } as unknown as GeoService;
}
