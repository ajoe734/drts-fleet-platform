import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { vi } from "vitest";

import type { Phase1ServiceBucket } from "@drts/contracts";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";

const DISPATCHABLE_DEMO_VEHICLES: ReadonlyArray<{
  vehicleId: string;
  buckets: readonly Phase1ServiceBucket[];
}> = [
  {
    vehicleId: "veh-demo-001",
    buckets: ["standard_taxi", "business_dispatch"],
  },
  {
    vehicleId: "veh-demo-004",
    buckets: ["business_dispatch"],
  },
  {
    vehicleId: "veh-av-demo-001",
    buckets: ["business_dispatch"],
  },
];

const ACTIVE_DEMO_DRIVERS: ReadonlyArray<{
  driverId: string;
  buckets: readonly Phase1ServiceBucket[];
}> = [
  {
    driverId: "drv-demo-001",
    buckets: ["standard_taxi", "business_dispatch"],
  },
  {
    driverId: "drv-demo-004",
    buckets: ["business_dispatch"],
  },
  {
    driverId: "safety-op-001",
    buckets: ["business_dispatch"],
  },
];

const ACTIVE_CONTRACT_IDS = [
  "contract-demo-001",
  "contract-demo-004",
  "contract-av-demo-001",
] as const;

const ACTIVE_POLICY_IDS = [
  "policy-demo-001",
  "policy-demo-004",
  "policy-av-demo-001",
] as const;

const EXCLUSIVITY_VEHICLE_IDS = [
  "veh-demo-001",
  "veh-demo-002",
  "veh-demo-004",
  "veh-av-demo-001",
] as const;

const SEED_DRIVER_IDS = [
  "drv-demo-001",
  "drv-demo-002",
  "drv-demo-003",
  "drv-demo-004",
  "safety-op-001",
] as const;

function createServiceAt(isoTimestamp: string): RegulatoryRegistryService {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(isoTimestamp));
  const auditService = new AuditNotificationService();
  return new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter() as never),
    auditService,
    new DriverProfileService(auditService),
  );
}

function collectSeedExpiryTimestamps(
  service: RegulatoryRegistryService,
): string[] {
  const contracts = service.listContracts();
  const policies = service.listPolicies();
  const exclusivities = service.listExclusivities();
  const drivers = service.listDrivers();

  const contractExpiries = ACTIVE_CONTRACT_IDS.map((contractId) => {
    const record = contracts.find((item) => item.contractId === contractId);
    expect(record, `missing seed contract ${contractId}`).toBeDefined();
    return record!.endAt;
  });

  const policyExpiries = ACTIVE_POLICY_IDS.map((policyId) => {
    const record = policies.find((item) => item.policyId === policyId);
    expect(record, `missing seed policy ${policyId}`).toBeDefined();
    return record!.endAt;
  });

  const exclusivityExpiries = EXCLUSIVITY_VEHICLE_IDS.map((vehicleId) => {
    const record = exclusivities.find((item) => item.vehicleId === vehicleId);
    expect(record, `missing seed exclusivity ${vehicleId}`).toBeDefined();
    expect(record!.effectiveEnd).toBeTruthy();
    return record!.effectiveEnd!;
  });

  const driverExpiries = SEED_DRIVER_IDS.flatMap((driverId) => {
    const record = drivers.find((item) => item.driverId === driverId);
    expect(record, `missing seed driver ${driverId}`).toBeDefined();
    return [
      record!.licenseExpiry,
      record!.professionalDriverLicenseExpiry,
      record!.taxiDriverRegistrationExpiry,
    ].map((value) => {
      expect(value, `missing license expiry on ${driverId}`).toBeTruthy();
      return value!;
    });
  });

  return [
    ...contractExpiries,
    ...policyExpiries,
    ...exclusivityExpiries,
    ...driverExpiries,
  ];
}

function snapshotRegistrySeed(service: RegulatoryRegistryService) {
  return {
    vehicles: service.listVehicles(),
    drivers: service.listDrivers(),
    contracts: service.listContracts(),
    policies: service.listPolicies(),
    exclusivities: service.listExclusivities(),
    supplyPairs: service.listSupplyPairs(),
  };
}

describe("registry seed year-end expiry (DEV-FIX-FDD492CA42ACBD32)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const timestamp of [
    "2026-12-25T00:00:00.000Z",
    "2027-01-02T00:00:00.000Z",
  ]) {
    it(`keeps dispatchable demo vehicles and active demo drivers eligible at ${timestamp}`, () => {
      const service = createServiceAt(timestamp);

      const actualVehicles = DISPATCHABLE_DEMO_VEHICLES.map((spec) => {
        const vehicle = service
          .listVehicles()
          .find((candidate) => candidate.vehicleId === spec.vehicleId);
        const buckets = Object.fromEntries(
          spec.buckets.map((bucket) => [
            bucket,
            service.getVehicleDispatchability(spec.vehicleId, bucket),
          ]),
        );
        return {
          vehicleId: spec.vehicleId,
          exists: Boolean(vehicle),
          contract: vehicle?.supplyLifecycle.contract.lifecycleStatus,
          insurance: vehicle?.supplyLifecycle.insurance.lifecycleStatus,
          exclusivity: vehicle?.supplyLifecycle.exclusivity.lifecycleStatus,
          eligible: vehicle?.supplyLifecycle.dispatch.eligible,
          blockedReasons: vehicle?.supplyLifecycle.dispatch.blockedReasons,
          buckets,
        };
      });

      expect(actualVehicles).toEqual(
        DISPATCHABLE_DEMO_VEHICLES.map((spec) => ({
          vehicleId: spec.vehicleId,
          exists: true,
          contract: "active",
          insurance: "active",
          exclusivity: "active",
          eligible: true,
          blockedReasons: [],
          buckets: Object.fromEntries(
            spec.buckets.map((bucket) => [bucket, true]),
          ),
        })),
      );

      const actualDrivers = ACTIVE_DEMO_DRIVERS.map((spec) => {
        const driver = service
          .listDrivers()
          .find((candidate) => candidate.driverId === spec.driverId);
        const buckets = Object.fromEntries(
          spec.buckets.map((bucket) => [
            bucket,
            service.getDriverAvailability(spec.driverId, bucket),
          ]),
        );
        return {
          driverId: spec.driverId,
          exists: Boolean(driver),
          licensesValid: driver?.licensesValid,
          dispatchEligible: driver?.dispatchEligible,
          buckets,
        };
      });

      expect(actualDrivers).toEqual(
        ACTIVE_DEMO_DRIVERS.map((spec) => ({
          driverId: spec.driverId,
          exists: true,
          licensesValid: true,
          dispatchEligible: true,
          buckets: Object.fromEntries(
            spec.buckets.map((bucket) => [bucket, true]),
          ),
        })),
      );
    });

    it(`keeps veh-demo-003 expired and veh-demo-002 pending review at ${timestamp}`, () => {
      const service = createServiceAt(timestamp);

      const veh003 = service
        .listVehicles()
        .find((candidate) => candidate.vehicleId === "veh-demo-003");
      expect(veh003).toBeDefined();
      expect(veh003!.insuranceStatus).toBe("expired");
      expect(veh003!.supplyLifecycle.insurance.lifecycleStatus).toBe("expired");
      expect(veh003!.supplyLifecycle.dispatch.eligible).toBe(false);
      expect(veh003!.supplyLifecycle.dispatch.blockedReasons).toContain(
        "insurance_expired",
      );
      expect(
        service.getVehicleDispatchability("veh-demo-003", "standard_taxi"),
      ).toBe(false);

      const veh002 = service
        .listVehicles()
        .find((candidate) => candidate.vehicleId === "veh-demo-002");
      expect(veh002).toBeDefined();
      expect(veh002!.exclusivityApproved).toBe(false);
      expect(veh002!.supplyLifecycle.exclusivity.lifecycleStatus).toBe(
        "pending_review",
      );
      expect(veh002!.supplyLifecycle.dispatch.eligible).toBe(false);
      expect(veh002!.supplyLifecycle.dispatch.blockedReasons).toContain(
        "exclusivity_pending_review",
      );
      expect(
        service.getVehicleDispatchability("veh-demo-002", "standard_taxi"),
      ).toBe(false);
    });
  }

  it("uses a single fixed future expiry date identical across repeated startups", () => {
    const service2026 = createServiceAt("2026-12-25T00:00:00.000Z");
    const expiries2026 = collectSeedExpiryTimestamps(service2026);
    const snapshotA = snapshotRegistrySeed(service2026);
    const snapshotB = snapshotRegistrySeed(
      createServiceAt("2026-12-25T00:00:00.000Z"),
    );

    const service2027 = createServiceAt("2027-01-02T00:00:00.000Z");
    const expiries2027 = collectSeedExpiryTimestamps(service2027);

    const distinctExpiries = [...new Set(expiries2026)];
    expect(distinctExpiries).toEqual([expect.any(String)]);

    const sharedExpiry = distinctExpiries[0] as string;
    expect(Date.parse(sharedExpiry)).toBeGreaterThan(
      Date.parse("2027-01-02T00:00:00.000Z"),
    );
    expect(expiries2027).toEqual(expiries2026);
    expect(snapshotB).toEqual(snapshotA);
  });

  it("still marks demo vehicles and drivers expired once past the configured seed expiry date", () => {
    const baselineService = createServiceAt("2026-12-25T00:00:00.000Z");
    const expiries = collectSeedExpiryTimestamps(baselineService);
    const maxExpiryMs = Math.max(...expiries.map((value) => Date.parse(value)));
    expect(Number.isFinite(maxExpiryMs)).toBe(true);

    const expiredService = createServiceAt(
      new Date(maxExpiryMs + 1000).toISOString(),
    );

    for (const spec of DISPATCHABLE_DEMO_VEHICLES) {
      const vehicle = expiredService
        .listVehicles()
        .find((candidate) => candidate.vehicleId === spec.vehicleId);
      expect(vehicle).toBeDefined();
      expect(vehicle!.supplyLifecycle.dispatch.eligible).toBe(false);
      expect(vehicle!.supplyLifecycle.contract.lifecycleStatus).toBe("expired");
      expect(vehicle!.supplyLifecycle.insurance.lifecycleStatus).toBe(
        "expired",
      );
      expect(vehicle!.supplyLifecycle.exclusivity.lifecycleStatus).toBe(
        "expired",
      );
      expect(vehicle!.supplyLifecycle.dispatch.blockedReasons).toEqual([
        "contract_expired",
        "insurance_expired",
        "exclusivity_expired",
      ]);
      for (const bucket of spec.buckets) {
        expect(
          expiredService.getVehicleDispatchability(spec.vehicleId, bucket),
        ).toBe(false);
      }
    }

    for (const spec of ACTIVE_DEMO_DRIVERS) {
      for (const bucket of spec.buckets) {
        expect(
          expiredService.getDriverAvailability(spec.driverId, bucket),
        ).toBe(false);
      }
    }
  });
});
