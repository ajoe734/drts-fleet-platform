import type { ComputeGeoRouteCommand } from "@drts/contracts";
import { GeoController } from "../../src/modules/geo/geo.controller";
import { GeoService } from "../../src/modules/geo/geo.service";
import { GeoProviderConfigService } from "../../src/modules/geo/geo-provider-config.service";
import { MockGeoProvider } from "../../src/modules/geo/mock-geo.provider";
import type { BootstrapRequestIdentity } from "../../src/common/auth";
import type {
  DispatchAssignmentRecord,
  DispatchJobRecord,
  DriverTaskRecord,
  DriverProfileRecord,
  OwnedOrderRecord,
} from "@drts/contracts";
import { OwnedMobilityController } from "../../src/modules/owned-mobility/owned-mobility.controller";
import { RegulatoryRegistryRepository } from "../../src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { DriverProfileRepository } from "../../src/modules/driver-profile/driver-profile.repository";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { PASSENGER_FEE_DISCLOSURE_VERSION } from "@drts/contracts";
import { domainFixture } from "../../../../tests/unit/referral-embed-verified-session-canonical-journey-20261015/domain-fixture";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { createHash } from "node:crypto";
import { buildOrderFixture } from "../integration/voice-order-fixture";

import { EventEmitter2 } from "@nestjs/event-emitter";
import { HttpStatus, Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  QUEUE_ENTRY_POLICY_MAP,
  ORDER_SOURCE_DISPATCH_SEMANTICS_MAP,
  RESERVATION_HOLD_VALID_TRANSITIONS,
  EXCEPTION_HOLD_REASON_CODES,
} from "@drts/contracts";
import type {
  DriverRatingSummary,
  ServiceAreaEvaluationResult,
} from "@drts/contracts";
import { ApiRequestError } from "../../src/common/api-envelope";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import {
  OwnedMobilityRepository,
  OwnedOrderDuplicateVoiceLinkError,
  OwnedOrderVersionConflictError,
} from "../../src/modules/owned-mobility/owned-mobility.repository";
import { FareAnomalyRepository } from "../../src/modules/product-rule/fare-anomaly.repository";
import { FareAnomalyService } from "../../src/modules/product-rule/fare-anomaly.service";
import { ServiceAreaService } from "../../src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../src/modules/service-product/service-product.service";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";
import { VehicleEligibilityService } from "../../src/modules/vehicle-eligibility/vehicle-eligibility.service";
import {
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
  ENTERPRISE_QUOTE_FARE_TARIFF,
} from "../../../../tests/unit/enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";

function defaultReservationWindowStart(offsetHours = 2): string {
  return new Date(Date.now() + offsetHours * 3600_000).toISOString();
}

function defaultReservationWindowEnd(offsetHours = 3): string {
  return new Date(Date.now() + offsetHours * 3600_000).toISOString();
}

const SAMPLE_PROOF_PHOTO = "cHJvb2YtcGhvdG8tMDAx";
const DEFAULT_VEHICLE_LICENSE_TYPES: Record<string, string> = {
  "veh-demo-001": "multi_purpose_taxi",
  "veh-demo-002": "taxi",
  "veh-demo-003": "taxi",
  "veh-demo-004": "business_vehicle",
  "veh-av-demo-001": "business_vehicle",
};

function buildExpectedDriverCompletionOutboxId(
  taskId: string,
  effectType: string,
) {
  const digest = createHash("sha256")
    .update(`driver-completion-outbox:${taskId}:${effectType}`)
    .digest("hex")
    .slice(0, 32)
    .split("");
  digest[12] = "5";
  digest[16] = ((parseInt(digest[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return [
    digest.slice(0, 8).join(""),
    digest.slice(8, 12).join(""),
    digest.slice(12, 16).join(""),
    digest.slice(16, 20).join(""),
    digest.slice(20, 32).join(""),
  ].join("-");
}

function createOwnedMobilityService(options?: {
  candidates?: Array<{
    driverId: string;
    vehicleId: string;
    etaMinutes: number;
    operatingArea: string;
    serviceBuckets: string[];
  }>;
  getEligibleCandidates?: (
    serviceBucket: string,
    destination?: { lat: number; lng: number } | null,
  ) => Array<{
    driverId: string;
    vehicleId: string;
    etaMinutes: number;
    operatingArea: string;
    serviceBuckets: string[];
  }>;
  vehicleDispatchable?: boolean;
  getVehicleDispatchability?: (
    vehicleId: string,
    serviceBucket: string,
  ) => boolean;
  vehicleLicenseTypes?: Record<string, string>;
  driverAvailable?: boolean;
  getDriverAvailability?: (driverId: string, serviceBucket: string) => boolean;
  enableVehicleEligibility?: boolean;
  tenantPartnerService?: TenantPartnerService;
  serviceProductOverrides?: Record<string, unknown>;
  runtimeEligibilityEvaluator?: {
    evaluate: ReturnType<typeof vi.fn>;
  };
  serviceAreaService?: ServiceAreaService;
  fareAnomalyService?: FareAnomalyService;
  vehicleDisclosureProfile?: Record<string, unknown> | null;
  driverRegistrationCredential?: Record<string, unknown> | null;
  repository?: {
    isEnabled: () => boolean;
    persistChanges: (...args: any[]) => Promise<unknown>;
    persistOrderWorkflow: (...args: any[]) => Promise<unknown>;
    persistDriverCompletionOutbox?: (...args: any[]) => Promise<unknown>;
    withTransaction: <T>(work: (tx: unknown) => Promise<T>) => Promise<T>;
    loadState?: (...args: any[]) => Promise<unknown>;
    loadOrderCancellationForUpdate?: (...args: any[]) => Promise<unknown>;
    loadDriverTaskCompletionBundleForUpdate?: (
      ...args: any[]
    ) => Promise<unknown>;
    hasDriverTaskTraceRequestId?: (...args: any[]) => Promise<boolean>;
    claimNextRecoverableDriverCompletionOutbox?: (
      ...args: any[]
    ) => Promise<unknown>;
    markDriverCompletionOutboxDelivered?: (...args: any[]) => Promise<unknown>;
    releaseDriverCompletionOutbox?: (...args: any[]) => Promise<unknown>;
    reportPersistenceFailure: (...args: any[]) => void;
    findOrderById?: (...args: any[]) => Promise<unknown>;
    findOrderByBookingId?: (...args: any[]) => Promise<unknown>;
    // Only the transactional assignment path reaches these, so stubs that never
    // enable a repository can keep omitting them.
    isActiveMultiTaxiAuthorizedVehicle?: (...args: any[]) => Promise<boolean>;
    getOrInitializeDriverRatingSummary?: (
      ...args: any[]
    ) => Promise<DriverRatingSummary>;
  };
  // createTenantBooking prices non-referral bookings from a published tariff
  // (ENTERPRISE-BOOKING-QUOTE-FROM-PRICING-20261209): default-wire working
  // stubs so the ~80 existing tests that use createTenantBooking as setup
  // (not to assert on the quoted fare itself) keep getting a priced booking
  // back instead of a FARE_QUOTE_UNAVAILABLE throw. Pass `null` explicitly to
  // test the no-pricing-infra fail-closed path instead.
  geoService?: unknown | null;
  fareRepository?: unknown | null;
}) {
  const regulatoryRegistryService = {
    assertCurrentMatchingSuppressionClear: vi.fn(() => undefined),
    prepareMatchingSuppressions: vi.fn(() => undefined),
    getEligibleCandidates: vi.fn(
      (
        serviceBucket: string,
        destination?: { lat: number; lng: number } | null,
      ) =>
        options?.getEligibleCandidates?.(serviceBucket, destination) ??
        options?.candidates ??
        [],
    ),
    getVehicleDispatchability: vi.fn(
      (vehicleId: string, serviceBucket: string) =>
        options?.getVehicleDispatchability?.(vehicleId, serviceBucket) ??
        options?.vehicleDispatchable ??
        true,
    ),
    getDriverAvailability: vi.fn(
      (driverId: string, serviceBucket: string) =>
        options?.getDriverAvailability?.(driverId, serviceBucket) ??
        options?.driverAvailable ??
        true,
    ),
    getVehicleLicenseType: vi.fn(
      (vehicleId: string) =>
        options?.vehicleLicenseTypes?.[vehicleId] ??
        DEFAULT_VEHICLE_LICENSE_TYPES[vehicleId] ??
        null,
    ),
    getVehiclePassengerDisclosureProfile: vi.fn(
      () => options?.vehicleDisclosureProfile ?? null,
    ),
    getDriverPublicRegistrationCredential: vi.fn(
      () => options?.driverRegistrationCredential ?? null,
    ),
    listVehicles: vi.fn(() => [
      {
        vehicleId: "veh-demo-001",
        plateNo: "TAXI-001",
        operatingArea: "TPE",
      },
    ]),
    listDrivers: vi.fn(() => [
      {
        driverId: "drv-demo-001",
        name: "Driver One",
      },
    ]),
    listSupplyPairs: vi.fn(() => [
      {
        vehicleId: "veh-demo-001",
        driverId: "drv-demo-001",
        etaMinutes: 8,
      },
    ]),
  };
  const auditNotificationService = {
    recordNotification: vi.fn(),
    recordAuditLog: vi.fn(),
  };
  const serviceProductService = new ServiceProductService(
    auditNotificationService as never,
    undefined,
  );
  if (options?.serviceProductOverrides) {
    serviceProductService.createServiceProduct(
      options.serviceProductOverrides as never,
    );
  }
  const callcenterService = new CallcenterService(
    auditNotificationService as never,
  );
  const taskEventsService = new OwnedMobilityTaskEventsService(
    new EventEmitter2(),
  );
  const opsDispatchEventsService = new OpsDispatchEventsService(
    new EventEmitter2(),
  );
  const vehicleEligibilityService = options?.enableVehicleEligibility
    ? new VehicleEligibilityService(
        regulatoryRegistryService as never,
        undefined,
        undefined,
        serviceProductService,
      )
    : undefined;

  const service = new OwnedMobilityService(
    regulatoryRegistryService as never,
    auditNotificationService as never,
    callcenterService,
    taskEventsService,
    opsDispatchEventsService,
    options?.repository as never,
    options?.tenantPartnerService,
    vehicleEligibilityService,
    serviceProductService,
    undefined,
    (options?.runtimeEligibilityEvaluator
      ? {
          // These pre-existing decoration fixtures model available, trained
          // drivers; SR-WIRE-001 tests exercise blocked/recovered authorities.
          assessDriverRequirements: vi.fn().mockResolvedValue({
            onLeave: false,
            trainingIncomplete: false,
            trainingSatisfied: true,
          }),
          ...options.runtimeEligibilityEvaluator,
        }
      : undefined) as never,
    undefined,
    undefined,
    options?.serviceAreaService,
    options?.fareAnomalyService,
    undefined, // idempotencyService
    undefined, // voiceBookingRepository
    undefined, // autonomousDispatchExecutor
    undefined, // platformPresenceService
    undefined, // partnerUserIdentityLinkRepository
    undefined, // receiptFleetRepository
    undefined, // receiptRegistryRepository
    undefined, // receiptPaymentMethods
    undefined, // tenantMaskedCallPort
    options?.geoService === null
      ? undefined
      : (options?.geoService ?? createEnterpriseGeoServiceStub()),
    options?.fareRepository === null
      ? undefined
      : (options?.fareRepository ?? createEnterpriseFareRepositoryStub()),
  );

  if (
    options?.repository &&
    !options.repository.loadOrderCancellationForUpdate
  ) {
    options.repository.loadOrderCancellationForUpdate = vi.fn(
      async (_tx, orderId) => {
        const snapshot = service.getReportingSnapshot();
        const order = service.getOrder(orderId);
        const aggregateVersion = order.aggregateVersion ?? 1;
        return {
          order: { ...order, aggregateVersion },
          aggregateVersion,
          assignment:
            snapshot.dispatchAssignments.find(
              (assignment) =>
                assignment.orderId === orderId &&
                ["assigned", "accepted"].includes(assignment.status),
            ) ?? null,
          dispatchJobs: snapshot.dispatchJobs.filter(
            (job) => job.orderId === orderId,
          ),
        };
      },
    );
  }

  return {
    service,
    regulatoryRegistryService,
    auditNotificationService,
    vehicleEligibilityService,
  };
}

async function createFareAnomalyAuthority(databaseService?: {
  isEnabled: () => boolean;
  query: ReturnType<typeof vi.fn>;
}) {
  const repository = new FareAnomalyRepository(databaseService as never);
  const service = new FareAnomalyService(
    repository,
    { recordAuditLog: vi.fn() } as never,
    {
      isAvailable: vi.fn(() => false),
      recover: vi.fn(),
    } as never,
  );
  await service.onModuleInit();
  return service;
}

function createMultiTaxiFareProducerService(
  fareAnomalyService: FareAnomalyService,
) {
  return createOwnedMobilityService({
    candidates: [
      {
        driverId: "drv-demo-001",
        vehicleId: "veh-demo-001",
        etaMinutes: 4,
        operatingArea: "TPE",
        serviceBuckets: ["standard_taxi"],
      },
    ],
    serviceProductOverrides: {
      serviceProductType: "taxi_reservation",
      displayName: "Multi-taxi reservation",
      timing: "reservation",
      active: true,
      defaultBillingMode: "meter",
      defaultProofRequirements: [],
    },
    vehicleDisclosureProfile: {
      vehicleId: "veh-demo-001",
      make: "Toyota",
      model: "Sienta",
      modelYear: 2024,
      doorCount: 5,
      color: "Silver",
      status: "complete",
      missingFieldCodes: [],
      version: 2,
    },
    driverRegistrationCredential: {
      driverId: "drv-demo-001",
      effectiveUntil: "2027-01-01",
      status: "verified_active",
      maskedDisplay: "RE***01",
      version: 3,
    },
    fareAnomalyService,
  }).service;
}

function createFareProducerOrder(
  service: OwnedMobilityService,
  options: {
    activeFareVersionId?: string;
    resolvedRoute?: boolean;
  } = {},
) {
  return service.createMultiTaxiRide(
    {
      pickup:
        options.resolvedRoute === false
          ? { address: "台北車站" }
          : { address: "台北車站", lat: 25.0478, lng: 121.517 },
      dropoff:
        options.resolvedRoute === false
          ? { address: "松山機場" }
          : { address: "松山機場", lat: 25.0697, lng: 121.5525 },
      passenger: {
        passengerId: "passenger-fare-producer-001",
        name: "測試乘客",
        phone: "0911222333",
      },
      requestedPickupAt: new Date().toISOString(),
      timingMode: "on_demand",
      paymentMethodTokenRef: null,
    },
    {
      authorizationId: "auth-mtx-fare-producer-001",
      operatorId: "operator-001",
      authorityCode: "TPE-MTX-001",
      businessPlanVersion: "2026.1",
      status: "approved",
      serviceAreaCodes: ["TPE"],
      activeFareVersionId: options.activeFareVersionId ?? "fare-2026-001",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: "2027-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  );
}

describe("OwnedMobilityService queue and reservation orchestration", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("hard-blocks coordinate-bearing phone orders in no-pickup service-area policies", () => {
    const { service } = createOwnedMobilityService({
      serviceAreaService: new ServiceAreaService(),
    });

    expect(() =>
      service.createCallCenterOrder({
        callId: "call-map-block-001",
        agentId: "ops-agent-001",
        recordingId: "recording-map-block-001",
        pickup: {
          address: "台北車站禁止上車區",
          lat: 25.0478,
          lng: 121.517,
        },
        dropoff: {
          address: "信義區",
          lat: 25.06,
          lng: 121.58,
        },
        passenger: { name: "Map Rider", phone: "0912000000" },
      }),
    ).toThrowError(ApiRequestError);

    try {
      service.createCallCenterOrder({
        callId: "call-map-block-002",
        agentId: "ops-agent-001",
        recordingId: "recording-map-block-002",
        pickup: {
          address: "台北車站禁止上車區",
          lat: 25.0478,
          lng: 121.517,
        },
        dropoff: {
          address: "信義區",
          lat: 25.06,
          lng: 121.58,
        },
        passenger: { name: "Map Rider", phone: "0912000000" },
      });
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "PICKUP_NOT_ALLOWED",
          details: {
            decision: "not_serviceable",
            reasonCodes: ["PICKUP_NOT_ALLOWED"],
            geometryVersionRefs: [
              "service_area:TAIPEI_CORE@1",
              "stop_policy:TPE_STATION_PICKUP_BLOCK@1",
            ],
          },
        },
      });
    }
  });

  it("routes manual-review service-area stops away from normal dispatch", async () => {
    const { service } = createOwnedMobilityService({
      serviceAreaService: new ServiceAreaService(),
      candidates: [
        {
          driverId: "driver-map-001",
          vehicleId: "vehicle-map-001",
          etaMinutes: 4,
          operatingArea: "taipei",
          serviceBuckets: ["standard_taxi"],
        },
      ],
    });

    const order = await service.createCallCenterOrder({
      callId: "call-map-review-001",
      agentId: "ops-agent-001",
      recordingId: "recording-map-review-001",
      pickup: {
        address: "信義醫院管制入口",
        lat: 25.0338,
        lng: 121.5645,
      },
      dropoff: {
        address: "市府轉運站",
        lat: 25.041,
        lng: 121.55,
      },
      passenger: { name: "Map Rider", phone: "0912000000" },
    });

    const detail = service.getOrder(order.orderId);
    const serviceAreaGate = detail.complianceGates?.find(
      (gate) => gate.gateType === "service_area",
    );

    expect(detail.complianceFlags).toContain("service_area_manual_review");
    expect(detail.queueFamily).toBe("manual_review_queue");
    expect(detail.queueEntryReason).toBe("dispatch_manual_review_required");
    expect(serviceAreaGate).toMatchObject({
      state: "review_required",
      blocking: false,
      evidenceRefs: expect.arrayContaining([
        "stop_policy:XINYI_HOSPITAL_MANUAL_REVIEW@1",
        "STOP_REQUIRES_MANUAL_REVIEW",
      ]),
    });
    expect(() =>
      service.dispatchOrder(order.orderId, { mode: "auto" }),
    ).toThrowError(ApiRequestError);
    try {
      service.dispatchOrder(order.orderId, { mode: "auto" });
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "DISPATCH_REQUIRES_MANUAL_REVIEW",
          details: {
            gateTypes: ["service_area"],
            reasonCodes: expect.arrayContaining([
              "STOP_REQUIRES_MANUAL_REVIEW",
            ]),
          },
        },
      });
    }
  });

  it("keeps provider-outage call-center capture in manual review instead of normal ready", async () => {
    const { service } = createOwnedMobilityService({
      serviceAreaService: new ServiceAreaService(),
      candidates: [
        {
          driverId: "driver-map-provider-001",
          vehicleId: "vehicle-map-provider-001",
          etaMinutes: 4,
          operatingArea: "taipei",
          serviceBuckets: ["standard_taxi"],
        },
      ],
    });

    const order = await service.createCallCenterOrder({
      callId: "call-map-provider-001",
      agentId: "ops-agent-001",
      recordingId: "recording-map-provider-001",
      pickup: {
        address: "台北市政府",
        lat: 25.0375,
        lng: 121.5637,
      },
      dropoff: {
        address: "松山文創園區",
        lat: 25.0438,
        lng: 121.5601,
      },
      passenger: { name: "Fallback Rider", phone: "0912000000" },
      mapFallbackReview: {
        reasonCode: "map_provider_unavailable",
        providerAvailable: false,
        providerDegraded: true,
        providerReasonCode: "request_failed",
      },
    });

    const detail = service.getOrder(order.orderId);
    const addressCaptureGate = detail.complianceGates?.find(
      (gate) => gate.gateType === "address_capture",
    );

    expect(detail.queueFamily).toBe("manual_review_queue");
    expect(detail.queueEntryReason).toBe("dispatch_manual_review_required");
    expect(detail.mapFallbackReview).toMatchObject({
      reasonCode: "map_provider_unavailable",
      providerAvailable: false,
      providerDegraded: true,
      providerReasonCode: "request_failed",
    });
    expect(addressCaptureGate).toMatchObject({
      state: "review_required",
      blocking: false,
      evidenceRefs: expect.arrayContaining([
        "map_provider_unavailable",
        "request_failed",
      ]),
    });
    expect(() =>
      service.dispatchOrder(order.orderId, { mode: "auto" }),
    ).toThrowError(ApiRequestError);
    try {
      service.dispatchOrder(order.orderId, { mode: "auto" });
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "DISPATCH_REQUIRES_MANUAL_REVIEW",
          details: {
            gateTypes: expect.arrayContaining(["address_capture"]),
            reasonCodes: expect.arrayContaining([
              "map_provider_unavailable",
              "request_failed",
            ]),
          },
        },
      });
    }
  });

  it("persists service-area snapshots and emits spatial audit events for coordinate-bearing phone orders", async () => {
    const { service, auditNotificationService } = createOwnedMobilityService({
      serviceAreaService: new ServiceAreaService(),
    });

    const order = await service.createCallCenterOrder(
      {
        callId: "call-map-audit-001",
        agentId: "ops-agent-geo-001",
        recordingId: "recording-map-audit-001",
        pickup: {
          address: "台北市政府",
          lat: 25.0375,
          lng: 121.5637,
          coordinateSource: "provider_candidate",
          geocodeProvider: "mock_geo",
          geocodeConfidence: "exact",
          providerCandidateId: "mock-candidate-city-hall",
          selectedByActorId: "ops-agent-geo-001",
          selectedAt: "2026-06-30T10:00:00.000Z",
          surface: "callcenter",
        },
        dropoff: {
          address: "信義區松仁路",
          lat: 25.034,
          lng: 121.568,
          coordinateSource: "manual_pin",
          geocodeProvider: "mock_geo",
          geocodeConfidence: "manual",
          pinnedByActorId: "ops-agent-geo-001",
          pinnedAt: "2026-06-30T10:01:00.000Z",
          surface: "callcenter",
        },
        passenger: { name: "Map Audit Rider", phone: "0912000000" },
      },
      "req-map-audit-001",
    );

    const detail = service.getOrder(order.orderId);
    const spatialAudit = detail.spatialAudit;

    expect(spatialAudit).toMatchObject({
      capturedReason: "booking_creation",
      actorId: "ops-agent-geo-001",
      actorType: "ops_user",
      surface: "callcenter",
      serviceProductType: "taxi_realtime",
      decision: "serviceable",
      serviceAreaCodes: ["TAIPEI_CORE"],
      geometryVersionRefs: ["service_area:TAIPEI_CORE@1"],
      missingItems: [],
    });
    expect(spatialAudit?.stops).toEqual([
      expect.objectContaining({
        kind: "pickup",
        addressText: "台北市政府",
        location: { lat: 25.0375, lng: 121.5637 },
        provenanceComplete: true,
        missingItems: [],
        coordinateProvenance: expect.objectContaining({
          coordinateSource: "provider_candidate",
          geocodeProvider: "mock_geo",
          selectedByActorId: "ops-agent-geo-001",
          surface: "callcenter",
        }),
      }),
      expect.objectContaining({
        kind: "dropoff",
        addressText: "信義區松仁路",
        location: { lat: 25.034, lng: 121.568 },
        provenanceComplete: true,
        missingItems: [],
        coordinateProvenance: expect.objectContaining({
          coordinateSource: "manual_pin",
          pinnedByActorId: "ops-agent-geo-001",
          surface: "callcenter",
        }),
      }),
    ]);
    expect(detail.complianceFlags).toEqual(
      expect.arrayContaining(["recording_bound", "service_area_serviceable"]),
    );
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: "ops-agent-geo-001",
        actorType: "ops_user",
        moduleName: "order",
        actionName: "order.spatial_audit.snapshot_created",
        resourceType: "order",
        resourceId: order.orderId,
        requestId: "req-map-audit-001",
        newValuesSummary: expect.objectContaining({
          decision: "serviceable",
          surface: "callcenter",
          serviceProductType: "taxi_realtime",
          provenanceComplete: true,
        }),
      }),
    );
  });

  it("keeps text-only legacy orders in explicit service-area manual review", () => {
    const { service } = createOwnedMobilityService({
      serviceAreaService: new ServiceAreaService(),
      candidates: [
        {
          driverId: "driver-map-legacy-001",
          vehicleId: "vehicle-map-legacy-001",
          etaMinutes: 5,
          operatingArea: "taipei",
          serviceBuckets: ["standard_taxi"],
        },
      ],
    });

    const order = service.createPassengerOrder({
      pickup: { address: "Caller only gave a landmark" },
      dropoff: { address: "Caller only gave another landmark" },
      passenger: { name: "Legacy Rider", phone: "0912000000" },
    });
    const detail = service.getOrder(order.orderId);
    const serviceAreaGate = detail.complianceGates?.find(
      (gate) => gate.gateType === "service_area",
    );

    expect(detail.complianceFlags).toContain(
      "service_area_legacy_text_manual_review",
    );
    expect(serviceAreaGate).toMatchObject({
      state: "review_required",
      evidenceState: "missing",
      missingItems: ["pickup_coordinates", "dropoff_coordinates"],
    });
    expect(detail.spatialAudit).toMatchObject({
      capturedReason: "booking_creation",
      surface: "passenger_entry",
      decision: "manual_review",
      missingItems: ["pickup_coordinates", "dropoff_coordinates"],
      stops: [
        expect.objectContaining({
          kind: "pickup",
          location: null,
          provenanceComplete: false,
          coordinateProvenance: expect.objectContaining({
            coordinateSource: "legacy_text",
            surface: "passenger_entry",
          }),
        }),
        expect.objectContaining({
          kind: "dropoff",
          location: null,
          provenanceComplete: false,
          coordinateProvenance: expect.objectContaining({
            coordinateSource: "legacy_text",
            surface: "passenger_entry",
          }),
        }),
      ],
    });
    expect(detail.queueFamily).toBe("manual_review_queue");
    expect(() =>
      service.dispatchOrder(order.orderId, { mode: "auto" }),
    ).toThrowError(ApiRequestError);
  });

  it("exempts products with no active service area defined (e.g. insurance_replacement_vehicle) from service-area check", async () => {
    const { service } = createOwnedMobilityService({
      serviceAreaService: new ServiceAreaService(),
      serviceProductOverrides: {
        serviceProductType: "insurance_replacement_vehicle",
        displayName: "Insurance Replacement",
        timing: "reservation",
        active: true,
        defaultBillingMode: "partner_settlement",
        defaultProofRequirements: ["photo"],
      },
      candidates: [
        {
          driverId: "driver-map-exempt-001",
          vehicleId: "vehicle-map-exempt-001",
          etaMinutes: 5,
          operatingArea: "taipei",
          serviceBuckets: ["business_dispatch"],
        },
      ],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "insurance_replacement_vehicle",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: {
          address: "Some place outside any service area",
          lat: 24.15,
          lng: 120.67,
        },
        dropoff: {
          address: "Another place outside any service area",
          lat: 24.25,
          lng: 120.77,
        },
        passenger: { name: "Exempt Rider", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    const detail = service.getOrder(booking.orderId);
    expect(detail.complianceFlags).toContain("service_area_serviceable");
    // Partner-settlement bookings (partner pays/prices directly) keep a
    // populated quotedFare for existing fixed-price tooling, but it must
    // never be stamped with a platform-rule quote they never received.
    expect(detail.quotedFare).toMatchObject({ amountMinor: 0 });
    expect(detail.quotedFareSource).toBeNull();
    expect(detail.quotedFareRuleVersion).toBeNull();
  });

  it("uses immutable spatial snapshots instead of re-evaluating created orders", () => {
    const serviceableEvaluation: ServiceAreaEvaluationResult = {
      decision: "serviceable",
      serviceProductType: "taxi_realtime",
      evaluatedAt: "2026-06-30T10:02:00.000Z",
      stops: [
        {
          kind: "pickup",
          location: { lat: 25.0375, lng: 121.5637 },
          serviceAreaCodes: ["TAIPEI_CORE"],
          policyCodes: [],
          geometryVersionRefs: ["service_area:TAIPEI_CORE@1"],
          decision: "serviceable",
          reasonCodes: [],
          reasonMessages: [],
        },
        {
          kind: "dropoff",
          location: { lat: 25.041, lng: 121.55 },
          serviceAreaCodes: ["TAIPEI_CORE"],
          policyCodes: [],
          geometryVersionRefs: ["service_area:TAIPEI_CORE@1"],
          decision: "serviceable",
          reasonCodes: [],
          reasonMessages: [],
        },
      ],
      serviceAreaCodes: ["TAIPEI_CORE"],
      geometryVersionRefs: ["service_area:TAIPEI_CORE@1"],
      reasonCodes: [],
      reasonMessages: [],
    };
    const changedEvaluation: ServiceAreaEvaluationResult = {
      ...serviceableEvaluation,
      decision: "not_serviceable",
      reasonCodes: ["PICKUP_AREA_NOT_SERVICEABLE"],
      reasonMessages: ["pickup is outside the service area."],
      stops: serviceableEvaluation.stops.map((stop) => ({
        ...stop,
        decision: "not_serviceable",
        reasonCodes: ["PICKUP_AREA_NOT_SERVICEABLE"],
        reasonMessages: ["pickup is outside the service area."],
      })),
    };
    const evaluate = vi
      .fn()
      .mockReturnValueOnce(serviceableEvaluation)
      .mockReturnValue(changedEvaluation);
    const { service } = createOwnedMobilityService({
      serviceAreaService: { evaluate } as unknown as ServiceAreaService,
    });

    const order = service.createPassengerOrder({
      pickup: {
        address: "台北市政府",
        lat: 25.0375,
        lng: 121.5637,
        coordinateSource: "provider_candidate",
        geocodeProvider: "mock_geo",
        geocodeConfidence: "exact",
        selectedByActorId: "passenger-001",
        selectedAt: "2026-06-30T10:02:00.000Z",
      },
      dropoff: {
        address: "市府轉運站",
        lat: 25.041,
        lng: 121.55,
        coordinateSource: "provider_candidate",
        geocodeProvider: "mock_geo",
        geocodeConfidence: "exact",
        selectedByActorId: "passenger-001",
        selectedAt: "2026-06-30T10:02:30.000Z",
      },
      passenger: { name: "Immutable Rider", phone: "0912000000" },
    });
    const firstDetail = service.getOrder(order.orderId);
    firstDetail.spatialAudit?.reasonCodes.push("MUTATED_REASON");
    if (firstDetail.spatialAudit?.stops[0]?.location) {
      firstDetail.spatialAudit.stops[0].location.lat = 0;
    }

    const freshDetail = service.getOrder(order.orderId);
    const serviceAreaGate = freshDetail.complianceGates?.find(
      (gate) => gate.gateType === "service_area",
    );

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(freshDetail.spatialAudit).toMatchObject({
      decision: "serviceable",
      reasonCodes: [],
      stops: [
        expect.objectContaining({
          location: { lat: 25.0375, lng: 121.5637 },
        }),
        expect.objectContaining({
          location: { lat: 25.041, lng: 121.55 },
        }),
      ],
    });
    expect(serviceAreaGate).toMatchObject({
      state: "clear",
      evidenceRefs: ["service_area:TAIPEI_CORE@1"],
    });
  });

  it("enforces queue check-in eligibility and keeps stable queue positions", async () => {
    const { service } = createOwnedMobilityService({
      vehicleDispatchable: true,
    });

    const firstEntry = await service.queueCheckIn({
      vehicleId: "vehicle-001",
      siteId: "north-station",
    });
    const duplicateEntry = await service.queueCheckIn({
      vehicleId: "vehicle-001",
      siteId: "north-station",
    });
    const secondEntry = await service.queueCheckIn({
      vehicleId: "vehicle-002",
      siteId: "north-station",
    });

    expect(firstEntry.position).toBe(1);
    expect(duplicateEntry).toEqual(firstEntry);
    expect(secondEntry.position).toBe(2);
  });

  it("rejects queue check-in when the vehicle is not dispatchable", async () => {
    const { service } = createOwnedMobilityService({
      vehicleDispatchable: false,
    });

    await expect(
      Promise.resolve().then(() =>
        service.queueCheckIn({
          vehicleId: "vehicle-blocked",
          siteId: "north-station",
        }),
      ),
    ).rejects.toThrowError(ApiRequestError);

    try {
      await service.queueCheckIn({
        vehicleId: "vehicle-blocked",
        siteId: "north-station",
      });
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "VEHICLE_NOT_DISPATCHABLE",
        },
      });
    }
  });

  it("projects queue reads from registry authority and fails closed when eligibility changes", async () => {
    let vehicleDispatchable = true;
    const { service } = createOwnedMobilityService({
      getVehicleDispatchability: () => vehicleDispatchable,
    });
    const checkedIn = await service.queueCheckIn({
      vehicleId: "veh-demo-001",
      siteId: "north-station",
      queueMode: "physical_rank",
    });

    expect(await service.listQueueEntries()).toEqual([
      expect.objectContaining({
        queueEntryId: checkedIn.queueEntryId,
        runtimeProfileCode: "ordinary_taxi",
        queueMode: "physical_rank",
        driverId: "drv-demo-001",
        driverName: "Driver One",
        vehiclePlateNo: "TAXI-001",
        serviceAreaCode: "TPE",
        eligibility: expect.objectContaining({
          decision: "eligible",
          reasonCode: null,
        }),
        availableActions: expect.arrayContaining([
          expect.objectContaining({ action: "open_vehicle", enabled: true }),
          expect.objectContaining({ action: "open_driver", enabled: true }),
        ]),
      }),
    ]);

    vehicleDispatchable = false;
    expect(await service.getQueueEntry(checkedIn.queueEntryId)).toMatchObject({
      eligibility: {
        decision: "denied",
        reasonCode: "VEHICLE_NOT_DISPATCHABLE",
      },
    });
  });

  it("fails queue reads closed when registry authority is unavailable", async () => {
    const { service, regulatoryRegistryService } = createOwnedMobilityService();
    const checkedIn = await service.queueCheckIn({
      vehicleId: "veh-demo-001",
      siteId: "north-station",
    });
    regulatoryRegistryService.listVehicles.mockImplementation(() => {
      throw new Error("registry unavailable");
    });

    expect(await service.getQueueEntry(checkedIn.queueEntryId)).toMatchObject({
      driverId: null,
      vehiclePlateNo: null,
      serviceAreaCode: null,
      eligibility: {
        decision: "denied",
        reasonCode: "QUEUE_ELIGIBILITY_AUTHORITY_UNAVAILABLE",
      },
      availableActions: [
        expect.objectContaining({ action: "back_to_queue_overview" }),
      ],
    });
  });

  it("returns a canonical not-found error for unknown queue entry details", async () => {
    const { service } = createOwnedMobilityService();

    await expect(
      Promise.resolve().then(() =>
        service.getQueueEntry("queue-entry-missing"),
      ),
    ).rejects.toThrowError(ApiRequestError);
    try {
      await service.getQueueEntry("queue-entry-missing");
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "QUEUE_ENTRY_NOT_FOUND",
        },
      });
    }
  });

  it("returns ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT when assignment recheck fails", async () => {
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "drv-demo-001",
          vehicleId: "veh-demo-001",
          etaMinutes: 6,
          operatingArea: "taichung-port",
          serviceBuckets: ["standard_taxi", "business_dispatch"],
        },
      ],
      vehicleDispatchable: true,
      enableVehicleEligibility: true,
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "台中市西屯區台灣大道 1 號" },
        dropoff: { address: "台中市南屯區公益路 2 號" },
        passenger: { name: "測試乘客", phone: "0911222333" },
      },
      "tenant-demo-001",
    );

    const dispatchJob = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });

    expect(() =>
      service.assignDispatch({
        dispatchJobId: dispatchJob.dispatchJobId,
        vehicleId: "veh-demo-002",
        driverId: "drv-demo-001",
      }),
    ).toThrowError(ApiRequestError);

    try {
      service.assignDispatch({
        dispatchJobId: dispatchJob.dispatchJobId,
        vehicleId: "veh-demo-002",
        driverId: "drv-demo-001",
      });
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
          details: {
            dispatchJobId: dispatchJob.dispatchJobId,
            vehicleId: "veh-demo-002",
            driverId: "drv-demo-001",
            serviceProductCode: "enterprise_dispatch",
            reasonCodes: ["VEHICLE_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT"],
          },
        },
      });
    }
  });

  it("resolves sandbox fallback billing treatment from partner and tenant policy", async () => {
    const { service } = createOwnedMobilityService();

    const booking = (await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "台中市西屯區台灣大道 1 號" },
        dropoff: { address: "台中市南屯區公益路 2 號" },
        passenger: { name: "測試乘客", phone: "0911222333" },
      },
      "tenant-demo-001",
    )) as { orderId: string };
    const order = service
      .listOrders()
      .find((item) => item.orderId === booking.orderId);
    expect(order).toBeDefined();

    const completedTask = {
      taskId: "task-human-fallback-001",
      vehicleId: "veh-human-demo-001",
      completedAt: "2026-06-27T12:00:00.000Z",
    };
    const grossEarning = { currency: "NTD", amountMinor: 150000 };
    const fulfillmentSegments = [
      {
        fulfillmentSegmentId: "segment-av-attempt-001",
        bookingId: order!.bookingId ?? order!.orderId,
        orderId: order!.orderId,
        sandboxTripId: order!.orderId,
        segmentType: "tesla_av",
        segmentReason: "sandbox_av_attempt",
        startedAt: "2026-06-27T11:30:00.000Z",
        endedAt: "2026-06-27T11:45:00.000Z",
        vehicleId: "veh-av-demo-001",
        vin: null,
        driverId: "safety-op-001",
        safetyOperatorId: "safety-op-001",
        sourcePlatform: "portal",
        distanceKm: null,
        durationSeconds: null,
        cost: null,
        evidenceReference: null,
        createdAt: "2026-06-27T11:30:00.000Z",
      },
    ];

    const partnerTreatment = (service as any).buildSandboxBillingTreatment(
      {
        ...order,
        partnerProgramId: "program-airport-alpha",
      },
      completedTask,
      grossEarning,
      fulfillmentSegments,
    );
    expect(partnerTreatment).toMatchObject({
      treatmentType: "partner_program_adjusted",
      fallbackCostAbsorber: "partner",
      fallbackPolicyId: "fallback-policy-partner-airport-001",
      policyResolution: "partner_policy",
      partnerCharge: grossEarning,
      tenantCharge: null,
      platformAbsorbed: null,
    });

    const tenantTreatment = (service as any).buildSandboxBillingTreatment(
      order,
      completedTask,
      grossEarning,
      fulfillmentSegments,
    );
    expect(tenantTreatment).toMatchObject({
      treatmentType: "tenant_contract_adjusted",
      fallbackCostAbsorber: "tenant_contract",
      fallbackPolicyId: "fallback-policy-tenant-demo-001",
      policyResolution: "tenant_policy",
      partnerCharge: null,
      tenantCharge: grossEarning,
      platformAbsorbed: null,
    });

    const defaultPlatformTreatment = (
      service as any
    ).buildSandboxBillingTreatment(
      {
        ...order,
        tenantId: "tenant-no-policy-001",
        partnerProgramId: null,
      },
      completedTask,
      grossEarning,
      fulfillmentSegments,
    );
    expect(defaultPlatformTreatment).toMatchObject({
      treatmentType: "fallback_human",
      fallbackCostAbsorber: "platform",
      fallbackPolicyId: null,
      policyResolution: "default_platform_no_contract",
      partnerCharge: null,
      tenantCharge: null,
      platformAbsorbed: grossEarning,
    });
  });

  it("persists exact service product on the driver task created by assignment", async () => {
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        direction: "dropoff",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    const dispatchResult = await service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = await service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });

    expect(service.getDriverTask(assignment.taskId)).toMatchObject({
      taskId: assignment.taskId,
      serviceProductCode: "credit_card_airport_transfer",
    });
  });

  it("stamps serviceProductCode at booking intake and carries it through assignment + task", async () => {
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        direction: "dropoff",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    // Booking-origin: the precise code is on the order the moment it is created,
    // before any dispatch/derivation downstream.
    expect(service.getOrder(booking.orderId)?.serviceProductCode).toBe(
      "credit_card_airport_transfer",
    );

    const dispatchResult = await service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = await service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });

    // Same value flows to the driver task (carried from the order, not re-derived).
    expect(service.getDriverTask(assignment.taskId)?.serviceProductCode).toBe(
      "credit_card_airport_transfer",
    );
  });

  it("uses repository transactions for assignment-time recheck when persistence is enabled", async () => {
    let vehicleDispatchable = true;
    let finishPendingWrites!: () => void;
    const pendingWrites = new Promise<void>((resolve) => {
      finishPendingWrites = resolve;
    });
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn((changes?: { dispatchJobs?: unknown[] }) =>
        changes?.dispatchJobs?.length ? pendingWrites : Promise.resolve(),
      ),
      persistOrderWorkflow: vi.fn(async () => undefined),
      withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
        work({}),
      ),
      reportPersistenceFailure: vi.fn(),
      reserveDispatchResources: vi.fn(async () => []),
      releaseDispatchResourceReservations: vi.fn(async () => 0),
      occupyDispatchResourceReservations: vi.fn(async () => 0),
    };
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 4,
          operatingArea: "north",
          serviceBuckets: ["standard_taxi"],
        },
      ],
      repository,
      getVehicleDispatchability: () => vehicleDispatchable,
    });

    const order = await service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Test", phone: "0912345678" },
    });
    expect(repository.withTransaction).toHaveBeenCalledTimes(1);
    expect(repository.persistOrderWorkflow).toHaveBeenCalledTimes(1);
    repository.withTransaction.mockClear();
    repository.persistOrderWorkflow.mockClear();
    const dispatchResult = service.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    vehicleDispatchable = false;

    const assignment = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await Promise.resolve();
    expect(repository.withTransaction).not.toHaveBeenCalled();
    finishPendingWrites();
    await expect(assignment).rejects.toMatchObject({
      response: {
        error: {
          code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
          details: {
            reasonCodes: ["VEHICLE_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT"],
          },
        },
      },
    });
    expect(repository.withTransaction).toHaveBeenCalledTimes(1);
    expect(repository.persistOrderWorkflow).not.toHaveBeenCalled();
  });

  it("keeps owned-mobility dispatch candidates order-specific when vehicle eligibility is enabled", async () => {
    const { service } = createOwnedMobilityService({
      enableVehicleEligibility: true,
      getEligibleCandidates: (_serviceBucket, destination) => {
        if (destination?.lat === 25.0478 && destination.lng === 121.5319) {
          return [
            {
              driverId: "driver-nearby",
              vehicleId: "veh-demo-001",
              etaMinutes: 3,
              operatingArea: "taipei",
              serviceBuckets: ["standard_taxi"],
            },
          ];
        }

        return [
          {
            driverId: "driver-fallback",
            vehicleId: "veh-demo-001",
            etaMinutes: 14,
            operatingArea: "taipei",
            serviceBuckets: ["standard_taxi"],
          },
        ];
      },
    });

    const order = service.createPassengerOrder({
      pickup: {
        address: "Taipei Main Station",
        lat: 25.0478,
        lng: 121.5319,
      },
      dropoff: {
        address: "Songshan Airport",
      },
      passenger: {
        name: "Rider One",
        phone: "0912000000",
      },
    });

    const dispatchJob = service.dispatchOrder(order.orderId, { mode: "auto" });

    await expect(
      service.listDispatchCandidates(dispatchJob.dispatchJobId),
    ).resolves.toEqual([
      expect.objectContaining({
        driverId: "driver-nearby",
        etaMinutes: 3,
      }),
    ]);
    expect(service.listDispatchJobs()).toEqual([
      expect.objectContaining({
        dispatchJobId: dispatchJob.dispatchJobId,
        latestEtaMinutes: 3,
      }),
    ]);
  });

  it("decorates candidate decisions and hides ineligible rows by default", async () => {
    const runtimeEligibilityEvaluator = {
      evaluate: vi
        .fn()
        .mockResolvedValueOnce({
          serviceProductId: "svc-enterprise",
          serviceProductCode: "enterprise_dispatch",
          policyVersion:
            "service:svc-enterprise@2026-06-20T00:00:00.000Z|capability:cap-1@2026-06-20T00:00:00.000Z",
          decision: "conditionally_eligible",
          hardReasonCodes: [],
          softReasonCodes: ["STALE_LOCATION"],
          missingRequirements: ["photo"],
          locationState: "stale",
          evaluatedAt: "2026-06-20T12:00:00.000Z",
        })
        .mockResolvedValueOnce({
          serviceProductId: "svc-enterprise",
          serviceProductCode: "enterprise_dispatch",
          policyVersion:
            "service:svc-enterprise@2026-06-20T00:00:00.000Z|capability:cap-2@2026-06-20T00:00:00.000Z",
          decision: "ineligible",
          hardReasonCodes: ["VEHICLE_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT"],
          softReasonCodes: [],
          missingRequirements: [],
          locationState: "fresh",
          evaluatedAt: "2026-06-20T12:00:01.000Z",
        }),
    };
    const { service } = createOwnedMobilityService({
      enableVehicleEligibility: true,
      candidates: [
        {
          driverId: "drv-eligible",
          vehicleId: "veh-demo-001",
          etaMinutes: 5,
          operatingArea: "taipei",
          serviceBuckets: ["business_dispatch"],
        },
        {
          driverId: "drv-ineligible",
          vehicleId: "veh-demo-002",
          etaMinutes: 8,
          operatingArea: "taipei",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      runtimeEligibilityEvaluator,
    });
    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "HQ", lat: 25.033, lng: 121.5654 },
        dropoff: { address: "Airport" },
        passenger: { name: "Rider", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const dispatchJob = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });

    const candidates = await service.listDispatchCandidates(
      dispatchJob.dispatchJobId,
    );

    expect(candidates).toEqual([
      expect.objectContaining({
        driverId: "drv-eligible",
        eligibilityDecision: "conditionally_eligible",
        softReasonCodes: ["STALE_LOCATION"],
        missingRequirements: ["photo"],
        locationState: "stale",
        serviceProductContext: {
          serviceProductId: "svc-enterprise",
          serviceProductCode: "enterprise_dispatch",
          policyVersion:
            "service:svc-enterprise@2026-06-20T00:00:00.000Z|capability:cap-1@2026-06-20T00:00:00.000Z",
          evaluatedAt: "2026-06-20T12:00:00.000Z",
        },
      }),
    ]);
    expect(runtimeEligibilityEvaluator.evaluate).toHaveBeenCalledTimes(2);
  });

  it("falls back to decorated ineligible rows instead of returning a bare empty list", async () => {
    const runtimeEligibilityEvaluator = {
      evaluate: vi.fn().mockResolvedValue({
        serviceProductId: "svc-enterprise",
        serviceProductCode: "enterprise_dispatch",
        policyVersion:
          "service:svc-enterprise@2026-06-20T00:00:00.000Z|capability:cap-2@2026-06-20T00:00:00.000Z",
        decision: "ineligible",
        hardReasonCodes: ["VEHICLE_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT"],
        softReasonCodes: [],
        missingRequirements: [],
        locationState: "fresh",
        evaluatedAt: "2026-06-20T12:00:01.000Z",
      }),
    };
    const { service } = createOwnedMobilityService({
      enableVehicleEligibility: true,
      candidates: [
        {
          driverId: "drv-ineligible",
          vehicleId: "veh-demo-002",
          etaMinutes: 8,
          operatingArea: "taipei",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      runtimeEligibilityEvaluator,
    });
    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "HQ", lat: 25.033, lng: 121.5654 },
        dropoff: { address: "Airport" },
        passenger: { name: "Rider", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const dispatchJob = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });

    const fallbackCandidates = await service.listDispatchCandidates(
      dispatchJob.dispatchJobId,
    );
    const allCandidates = await service.listDispatchCandidates(
      dispatchJob.dispatchJobId,
      true,
    );

    expect(fallbackCandidates).toHaveLength(1);
    expect(fallbackCandidates[0]?.eligibilityDecision).toBe("ineligible");
    expect(allCandidates).toHaveLength(1);
    expect(allCandidates[0]?.hardReasonCodes).toEqual([
      "VEHICLE_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT",
    ]);
  });

  it("never offers an airport-permit-failing vehicle even under scarcity", async () => {
    const runtimeEligibilityEvaluator = {
      evaluate: vi.fn().mockResolvedValue({
        serviceProductId: "svc-airport",
        serviceProductCode: "credit_card_airport_transfer",
        policyVersion:
          "service:svc-airport@2026-06-20T00:00:00.000Z|capability:cap-3@2026-06-20T00:00:00.000Z",
        decision: "ineligible",
        hardReasonCodes: ["MISSING_AIRPORT_ELIGIBILITY"],
        softReasonCodes: [],
        missingRequirements: [],
        locationState: "fresh",
        evaluatedAt: "2026-06-20T12:00:01.000Z",
      }),
    };
    const { service } = createOwnedMobilityService({
      enableVehicleEligibility: true,
      candidates: [
        {
          driverId: "drv-no-airport",
          vehicleId: "veh-demo-002",
          etaMinutes: 8,
          operatingArea: "taipei",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      runtimeEligibilityEvaluator,
    });
    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        direction: "dropoff",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "HQ", lat: 25.033, lng: 121.5654 },
        dropoff: { address: "Taoyuan Airport" },
        passenger: { name: "Rider", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const dispatchJob = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });

    // Default dispatch must NOT re-admit the airport-ineligible vehicle: the
    // broad business_dispatch candidate cannot satisfy the airport transfer.
    const fallbackCandidates = await service.listDispatchCandidates(
      dispatchJob.dispatchJobId,
    );
    expect(fallbackCandidates).toHaveLength(0);

    // It still appears in the diagnostic includeIneligible view.
    const allCandidates = await service.listDispatchCandidates(
      dispatchJob.dispatchJobId,
      true,
    );
    expect(allCandidates).toHaveLength(1);
    expect(allCandidates[0]?.hardReasonCodes).toEqual([
      "MISSING_AIRPORT_ELIGIBILITY",
    ]);
  });

  it("resolves tenant booking passenger and addresses from governed master data", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const passenger = await tenantPartnerService.upsertPassenger(
      "tenant-demo-001",
      {
        passengerId: "passenger-master-001",
        fullName: "王小美",
        mobile: "0911222333",
        roles: ["employee", "passenger"],
        employeeNo: "EMP-001",
      },
    );
    const pickupAddress = await tenantPartnerService.upsertAddress(
      "tenant-demo-001",
      {
        addressId: "address-master-pickup-001",
        ownerPassengerId: passenger.passengerId,
        addressName: "Acme HQ",
        addressText: "台北市信義區市府路 1 號",
        geocodeSource: "provider",
        lat: 25.0375,
        lng: 121.5637,
      },
    );
    const dropoffAddress = await tenantPartnerService.upsertAddress(
      "tenant-demo-001",
      {
        addressId: "address-master-dropoff-001",
        ownerPassengerId: passenger.passengerId,
        addressName: "Airport T1",
        addressText: "桃園市大園區航站南路 9 號",
        sensitiveFlag: true,
        geocodeSource: "manual",
        lat: 25.0777,
        lng: 121.2328,
      },
    );
    const { service } = createOwnedMobilityService({
      candidates: [],
      tenantPartnerService,
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        passengerId: passenger.passengerId,
        pickupAddressId: pickupAddress.addressId,
        dropoffAddressId: dropoffAddress.addressId,
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "ignored pickup" },
        dropoff: { address: "ignored dropoff" },
        passenger: { name: "ignored passenger", phone: "0900000000" },
      },
      "tenant-demo-001",
    );

    const created = service.getTenantBooking(
      "tenant-demo-001",
      booking.bookingId,
    );
    expect(created.passenger).toMatchObject({
      passengerId: passenger.passengerId,
      name: passenger.fullName,
      phone: passenger.mobile,
      roles: passenger.roles,
    });
    expect(created.quotedFareSource).toBe("platform_pricing_rule");
    expect(created.quotedFareRuleVersion).toBe(
      ENTERPRISE_QUOTE_FARE_TARIFF.version,
    );
    expect(created.pickup).toMatchObject({
      addressId: pickupAddress.addressId,
      addressName: pickupAddress.addressName,
      address: pickupAddress.addressText,
      normalizedAddress: pickupAddress.normalizedAddressText,
      maskedAddress: pickupAddress.maskedAddressText,
    });
    expect(created.dropoff).toMatchObject({
      addressId: dropoffAddress.addressId,
      sensitive: true,
      maskedAddress: dropoffAddress.maskedAddressText,
    });

    const updatedPassenger = await tenantPartnerService.upsertPassenger(
      "tenant-demo-001",
      {
        passengerId: "passenger-master-002",
        fullName: "李大華",
        mobile: "0922333444",
        roles: ["vip", "passenger"],
      },
    );
    const updated = await service.updateTenantBooking(
      "tenant-demo-001",
      booking.bookingId,
      {
        passengerId: updatedPassenger.passengerId,
        pickup: {
          address: "台北市中山區南京東路 100 號",
          addressName: "Manual Override",
        },
      },
    );
    expect(updated.passenger).toMatchObject({
      passengerId: updatedPassenger.passengerId,
      name: updatedPassenger.fullName,
      phone: updatedPassenger.mobile,
    });
    expect(updated.pickup).toMatchObject({
      addressId: null,
      addressName: "Manual Override",
      address: "台北市中山區南京東路 100 號",
    });
  });

  it("resolves partner booking and order records persisted by another API instance", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const producer = createOwnedMobilityService({
      candidates: [],
      tenantPartnerService,
    }).service;
    const booking = await producer.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2099-06-05T10:00:00.000Z",
        reservationWindowEnd: "2099-06-05T11:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const persistedOrder = producer.getOrder(booking.orderId);
    const parallelProducer = createOwnedMobilityService({
      candidates: [],
      tenantPartnerService,
    }).service;
    const parallelBooking = await parallelProducer.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2099-06-05T10:00:00.000Z",
        reservationWindowEnd: "2099-06-05T11:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider Two", phone: "0912000001" },
      },
      "tenant-demo-001",
    );
    const parallelOrder = parallelProducer.getOrder(parallelBooking.orderId);
    expect(parallelBooking.bookingId).not.toBe(booking.bookingId);
    expect(parallelOrder.orderNo).not.toBe(persistedOrder.orderNo);

    let authorityOrder = persistedOrder;
    const repository = {
      isEnabled: vi.fn(() => true),
      findOrderById: vi.fn(async () => authorityOrder),
      findOrderByBookingId: vi.fn().mockResolvedValue(persistedOrder),
    };
    const orderConsumer = createOwnedMobilityService({
      candidates: [],
      repository: repository as never,
    }).service;
    const bookingConsumer = createOwnedMobilityService({
      candidates: [],
      repository: repository as never,
    }).service;

    await expect(
      orderConsumer.resolvePersistedOrder(persistedOrder.orderId),
    ).resolves.toEqual(persistedOrder);
    authorityOrder = {
      ...persistedOrder,
      status: "cancelled",
      updatedAt: new Date(
        Date.parse(persistedOrder.updatedAt) + 1_000,
      ).toISOString(),
    };
    await expect(
      orderConsumer.resolvePersistedOrder(persistedOrder.orderId),
    ).resolves.toMatchObject({
      status: "cancelled",
      updatedAt: authorityOrder.updatedAt,
    });
    await expect(
      bookingConsumer.resolvePersistedTenantBooking(
        "tenant-demo-001",
        booking.bookingId,
      ),
    ).resolves.toMatchObject({
      orderId: persistedOrder.orderId,
      bookingId: booking.bookingId,
    });
    expect(repository.findOrderById).toHaveBeenCalledWith(
      persistedOrder.orderId,
    );
    expect(repository.findOrderByBookingId).toHaveBeenCalledWith(
      booking.bookingId,
      "tenant-demo-001",
    );
  });

  it("allows unscoped partner_api_key callers to create partner-entry bookings", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const verification = await tenantPartnerService.verifyPartnerEligibility({
      entrySlug: "bank-demo-alpha-airport",
      cardLast4: "2468",
    });
    const { service } = createOwnedMobilityService({
      candidates: [],
      tenantPartnerService,
    });

    const created = await service.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        partnerEntrySlug: "bank-demo-alpha-airport",
        eligibilityVerificationId: verification.eligibilityVerificationId,
        direction: "pickup",
        pickup: { address: "桃園機場第二航廈" },
        dropoff: { address: "台北市信義區松高路11號" },
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        passenger: { name: "測試乘客", phone: "0911222333" },
        flightNo: "CI-001",
      },
      "tenant-demo-001",
      {
        authMode: "bootstrap_headers",
        actorType: "partner_api_key",
        actorId: "partner-key-alpha-demo",
        realm: "partner",
        roleFamilies: ["partner"],
        roles: ["partner"],
        scopes: ["partner:book"],
      } as never,
    );

    expect(service.getOrder(created.orderId)).toMatchObject({
      tenantId: "tenant-demo-001",
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
      eligibilityVerificationId: verification.eligibilityVerificationId,
    });
  });

  it("validates costCenter against the tenant cost-center directory on create and update", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-13T12:00:00.000Z"));
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    const { service } = createOwnedMobilityService({
      candidates: [],
      tenantPartnerService,
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
        costCenter: "cc-fin-04",
      },
      "tenant-demo-001",
    );
    expect(
      service.getTenantBooking("tenant-demo-001", booking.bookingId).costCenter,
    ).toBe("CC-FIN-04");

    try {
      service.createTenantBooking(
        {
          businessDispatchSubtype: "enterprise_dispatch",
          reservationWindowStart: "2026-05-13T14:00:00.000Z",
          reservationWindowEnd: "2026-05-13T15:00:00.000Z",
          pickup: { address: "Pickup" },
          dropoff: { address: "Dropoff" },
          passenger: { name: "Rider One", phone: "0912000000" },
          costCenter: "CC-DOES-NOT-EXIST",
        },
        "tenant-demo-001",
      );
      throw new Error("Expected booking create to reject unknown cost center.");
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: { code: "BOOKING_COST_CENTER_UNKNOWN" },
      });
    }

    await tenantPartnerService.disableCostCenter("tenant-demo-001", {
      code: "CC-FIN-04",
      reason: "sunset",
    });
    try {
      service.updateTenantBooking("tenant-demo-001", booking.bookingId, {
        costCenter: "CC-FIN-04",
      });
      throw new Error(
        "Expected booking update to reject disabled cost center.",
      );
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: { code: "BOOKING_COST_CENTER_DISABLED" },
      });
    }

    // Clearing the cost center is always allowed.
    const cleared = await service.updateTenantBooking(
      "tenant-demo-001",
      booking.bookingId,
      { costCenter: null },
    );
    expect(cleared.costCenter).toBeNull();
  });

  it("creates and resolves any_of approval requests on the first approval", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    tenantPartnerService.upsertApprovalRule("tenant-demo-001", {
      ruleName: "High-value approval",
      priority: 10,
      conditions: [
        {
          field: "booking.amount_minor",
          op: "gte",
          value: 100_000,
        },
      ],
      action: "require_approval",
      approvalMode: "any_of",
      approvers: [{ kind: "tenant_admin" }, { kind: "tenant_finance_admin" }],
    });
    const { service } = createOwnedMobilityService({
      candidates: [],
      tenantPartnerService,
    });

    const created = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const pendingBooking = service.getTenantBooking(
      "tenant-demo-001",
      created.bookingId,
    );
    const request = tenantPartnerService.listApprovalRequests(
      "tenant-demo-001",
      {
        bookingId: created.bookingId,
      },
    )[0]!;

    expect(pendingBooking.approvalState).toBe("pending");
    expect(request.resolvedApproverUserIds).toEqual([
      "tenant-user-demo-001",
      "tenant-user-demo-003",
    ]);

    const approved = await service.approveTenantBookingApprovalRequest(
      "tenant-demo-001",
      request.approvalRequestId,
      "tenant-user-demo-003",
      null,
      {},
    );
    const approvedBooking = service.getTenantBooking(
      "tenant-demo-001",
      created.bookingId,
    );

    expect(approved.status).toBe("approved");
    expect(approvedBooking.approvalState).toBe("approved");
    expect(approvedBooking.approvalRequestIds).toEqual([]);
  });

  it("enforces approver authorization and all_of_parallel rejection semantics", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    tenantPartnerService.upsertApprovalRule("tenant-demo-001", {
      ruleName: "Dual control",
      priority: 10,
      conditions: [
        {
          field: "booking.amount_minor",
          op: "gte",
          value: 100_000,
        },
      ],
      action: "require_approval",
      approvalMode: "all_of_parallel",
      approvers: [{ kind: "tenant_admin" }, { kind: "tenant_finance_admin" }],
    });
    const { service } = createOwnedMobilityService({
      candidates: [],
      tenantPartnerService,
    });

    const created = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider Two", phone: "0912000001" },
      },
      "tenant-demo-001",
    );
    const request = tenantPartnerService.listApprovalRequests(
      "tenant-demo-001",
      {
        bookingId: created.bookingId,
      },
    )[0]!;

    await expect(
      service.approveTenantBookingApprovalRequest(
        "tenant-demo-001",
        request.approvalRequestId,
        "tenant-user-demo-004",
        null,
        {},
      ),
    ).rejects.toMatchObject({
      response: {
        error: {
          code: "APPROVAL_NOT_AUTHORIZED",
        },
      },
    });

    const pending = await service.approveTenantBookingApprovalRequest(
      "tenant-demo-001",
      request.approvalRequestId,
      "tenant-user-demo-001",
      null,
      {},
    );
    expect(pending.status).toBe("pending");
    expect(
      service.getTenantBooking("tenant-demo-001", created.bookingId)
        .approvalState,
    ).toBe("pending");

    const rejected = await service.rejectTenantBookingApprovalRequest(
      "tenant-demo-001",
      request.approvalRequestId,
      "tenant-user-demo-003",
      null,
      {
        reasonCode: "finance_reject",
      },
    );
    const rejectedBooking = service.getTenantBooking(
      "tenant-demo-001",
      created.bookingId,
    );

    expect(rejected.status).toBe("rejected");
    expect(rejectedBooking.approvalState).toBe("rejected");
    expect(rejectedBooking.orderStatus).toBe("cancelled");
  });

  it("falls back from cost-center owner to tenant_admin and audits the fallback", async () => {
    const approvalAudit = {
      recordAuditLog: vi.fn(),
      recordNotification: vi.fn(),
      dispatchApprovalNotification: vi.fn(async () => ({
        deduplicated: false,
        deliveredToUserIds: [],
        skippedUserIds: [],
      })),
    };
    const tenantPartnerService = new TenantPartnerService(
      approvalAudit as never,
    );
    tenantPartnerService.upsertApprovalRule("tenant-demo-001", {
      ruleName: "Exec office approval",
      priority: 10,
      conditions: [
        {
          field: "cost_center.code",
          op: "eq",
          value: "CC-EXEC-01",
        },
      ],
      action: "require_approval",
      approvers: [{ kind: "cost_center_owner" }],
    });
    const { service } = createOwnedMobilityService({
      candidates: [],
      tenantPartnerService,
    });

    const created = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Exec Rider", phone: "0912000002" },
        costCenter: "CC-EXEC-01",
      },
      "tenant-demo-001",
    );
    const request = tenantPartnerService.listApprovalRequests(
      "tenant-demo-001",
      {
        bookingId: created.bookingId,
      },
    )[0]!;

    expect(request.resolvedApproverUserIds).toEqual(["tenant-user-demo-001"]);
    expect(approvalAudit.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionName: "approver_fallback_used",
      }),
    );
  });

  it("cancels pending approvals on re-evaluation, but ignores note-only updates", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-13T18:00:00.000Z"));
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    tenantPartnerService.upsertApprovalRule("tenant-demo-001", {
      ruleName: "Cost-center approval",
      priority: 10,
      conditions: [
        {
          field: "cost_center.code",
          op: "eq",
          value: "CC-FIN-04",
        },
      ],
      action: "require_approval",
      approvers: [{ kind: "tenant_admin" }],
    });
    const { service } = createOwnedMobilityService({
      candidates: [],
      tenantPartnerService,
    });

    const created = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider Three", phone: "0912000003" },
        costCenter: "CC-FIN-04",
      },
      "tenant-demo-001",
    );
    const initialBooking = service.getTenantBooking(
      "tenant-demo-001",
      created.bookingId,
    );
    const initialRequestId = initialBooking.approvalRequestIds[0]!;

    const notesOnly = await service.updateTenantBooking(
      "tenant-demo-001",
      created.bookingId,
      { notes: "Driver prefers gate B" },
    );
    expect(notesOnly.approvalRequestIds).toEqual([initialRequestId]);

    const reevaluated = await service.updateTenantBooking(
      "tenant-demo-001",
      created.bookingId,
      { costCenter: null },
    );
    const requests = tenantPartnerService.listApprovalRequests(
      "tenant-demo-001",
      {
        bookingId: created.bookingId,
      },
    );

    expect(reevaluated.approvalState).toBe("not_required");
    expect(reevaluated.approvalRequestIds).toEqual([]);
    expect(requests[0]!.status).toBe("cancelled_by_re_evaluation");
  });

  it("supports manual escalate and fails closed when no approvers are resolvable", async () => {
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
    );
    tenantPartnerService.upsertApprovalRule("tenant-demo-001", {
      ruleName: "Missing approver rule",
      priority: 10,
      conditions: [
        {
          field: "booking.amount_minor",
          op: "gte",
          value: 100_000,
        },
      ],
      action: "require_approval",
      approvers: [{ kind: "tenant_role", roleCode: "tenant_missing_role" }],
    });
    const { service } = createOwnedMobilityService({
      candidates: [],
      tenantPartnerService,
    });

    await expect(
      service.createTenantBooking(
        {
          businessDispatchSubtype: "enterprise_dispatch",
          reservationWindowStart: defaultReservationWindowStart(),
          reservationWindowEnd: defaultReservationWindowEnd(),
          pickup: { address: "Pickup" },
          dropoff: { address: "Dropoff" },
          passenger: { name: "Blocked Rider", phone: "0912000004" },
        },
        "tenant-demo-001",
      ),
    ).rejects.toMatchObject({
      response: {
        error: {
          code: "APPROVAL_NO_RESOLVABLE_APPROVERS",
        },
      },
    });
    expect(service.listTenantBookings("tenant-demo-001").items).toHaveLength(0);

    tenantPartnerService.disableApprovalRule(
      "tenant-demo-001",
      tenantPartnerService.listApprovalRules("tenant-demo-001")[0]!.ruleId,
    );
    tenantPartnerService.upsertApprovalRule("tenant-demo-001", {
      ruleName: "Escalate me",
      priority: 10,
      conditions: [
        {
          field: "booking.amount_minor",
          op: "gte",
          value: 100_000,
        },
      ],
      action: "require_approval",
      approvers: [{ kind: "tenant_admin" }],
    });

    const created = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Escalation Rider", phone: "0912000005" },
      },
      "tenant-demo-001",
    );
    const request = tenantPartnerService.listApprovalRequests(
      "tenant-demo-001",
      {
        bookingId: created.bookingId,
      },
    )[0]!;

    const escalated = await service.escalateTenantBookingApprovalRequest(
      "tenant-demo-001",
      request.approvalRequestId,
      "tenant-user-demo-001",
      "tenant_admin",
      {},
    );

    expect(escalated.status).toBe("pending");
    expect(escalated.escalatedAt).not.toBeNull();
    expect(escalated.previousApprovers).toEqual(request.approvers);
    expect(escalated.resolvedApproverUserIds).toContain("tenant-user-demo-001");
    const escalatedBooking = service.getTenantBooking(
      "tenant-demo-001",
      created.bookingId,
    );
    expect(escalatedBooking.approvalState).toBe("pending");
    expect(escalatedBooking.approvalRequestIds).toEqual([
      request.approvalRequestId,
    ]);
  });

  it("rejects tenant attempts to set quoted fare through booking channels", () => {
    const { service } = createOwnedMobilityService({
      candidates: [],
    });

    expect(() =>
      service.createTenantBooking(
        {
          businessDispatchSubtype: "enterprise_dispatch",
          reservationWindowStart: defaultReservationWindowStart(),
          reservationWindowEnd: defaultReservationWindowEnd(),
          pickup: { address: "Pickup" },
          dropoff: { address: "Dropoff" },
          passenger: { name: "Rider One", phone: "0912000000" },
          quotedFare: {
            currency: "NTD",
            amountMinor: 99000,
          },
        },
        "tenant-demo-001",
        {
          actorType: "tenant_admin",
        } as never,
      ),
    ).toThrowError(ApiRequestError);

    try {
      service.createTenantBooking(
        {
          businessDispatchSubtype: "enterprise_dispatch",
          reservationWindowStart: defaultReservationWindowStart(),
          reservationWindowEnd: defaultReservationWindowEnd(),
          pickup: { address: "Pickup" },
          dropoff: { address: "Dropoff" },
          passenger: { name: "Rider One", phone: "0912000000" },
          quotedFare: {
            currency: "NTD",
            amountMinor: 99000,
          },
        },
        "tenant-demo-001",
        {
          actorType: "tenant_admin",
        } as never,
      );
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "PRICING_AUTHORITY_FORBIDDEN",
        },
      });
    }
  });

  it("requires actor, reason, and trace for manual fare override and writes trace evidence", async () => {
    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [],
    });
    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
      {
        actorType: "tenant_admin",
      } as never,
    );

    const overridden = service.applyManualFareOverride(
      booking.orderId,
      {
        fare: {
          currency: "NTD",
          amountMinor: 188000,
        },
        reason: "Airport surge approval",
        traceId: "trace-fare-override-001",
      },
      {
        actorType: "ops_user",
        actorId: "ops-007",
      } as never,
      "req-override-001",
    );

    expect(overridden.quotedFare).toEqual({
      currency: "NTD",
      amountMinor: 188000,
    });
    expect(overridden.quotedFareSource).toBe("ops_manual_override");
    expect(overridden.manualFareOverride).toMatchObject({
      actorType: "ops_user",
      actorId: "ops-007",
      reason: "Airport surge approval",
      traceId: "trace-fare-override-001",
      previousQuotedFareSource: "platform_pricing_rule",
    });
    expect(service.listDispatchTrace(booking.orderId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "pricing.manual_override",
          details: expect.objectContaining({
            actorId: "ops-007",
            traceId: "trace-fare-override-001",
          }),
        }),
      ]),
    );
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionName: "manual_fare_override",
        actorId: "ops-007",
        requestId: "req-override-001",
      }),
    );
  });

  it("rejects manual fare override after a fixed-price order is completed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    const dispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await service.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    await service.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    await service.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    await service.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });
    await service.completeDriverTask(assignment.taskId, {
      completedAt: "2026-04-29T12:45:00.000Z",
      actualDistanceKm: 14.2,
      actualDurationSec: 1200,
      proof: {
        photos: [SAMPLE_PROOF_PHOTO],
      },
    });

    expect(() =>
      service.applyManualFareOverride(
        booking.orderId,
        {
          fare: {
            currency: "NTD",
            amountMinor: 188000,
          },
          reason: "Late override after close",
          traceId: "trace-fare-override-closed-001",
        },
        {
          actorType: "ops_user",
          actorId: "ops-007",
        } as never,
      ),
    ).toThrowError(ApiRequestError);

    try {
      service.applyManualFareOverride(
        booking.orderId,
        {
          fare: {
            currency: "NTD",
            amountMinor: 188000,
          },
          reason: "Late override after close",
          traceId: "trace-fare-override-closed-001",
        },
        {
          actorType: "ops_user",
          actorId: "ops-007",
        } as never,
      );
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "MANUAL_FARE_OVERRIDE_CLOSED_ORDER",
        },
      });
    }
  });

  it("keeps reservation orders in redispatch queue before the confirmation window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    const dispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const order = service.getOrder(booking.orderId);
    const trace = service.listDispatchTrace(booking.orderId);

    expect(booking.dispatchSemantics).toBe("reservation");
    expect(order.status).toBe("redispatch_required");
    expect(order.reservationHoldStatus).toBe("redispatch_queue");
    expect(dispatchResult.status).toBe("queued");
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "queue.entry.created",
          details: expect.objectContaining({
            queueType: "redispatch",
            reasonCode: "no_eligible_supply",
          }),
        }),
      ]),
    );
    expect(auditNotificationService.recordNotification).toHaveBeenCalledTimes(
      2,
    );
  });

  it("escalates reservation orders to exception hold inside the confirmation window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    const dispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const order = service.getOrder(booking.orderId);
    const trace = service.listDispatchTrace(booking.orderId);

    expect(order.status).toBe("exception_hold");
    expect(order.reservationHoldStatus).toBe("exception_hold");
    expect(dispatchResult.status).toBe("failed");
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "order.exception_hold",
          details: expect.objectContaining({
            reasonCode: "no_eligible_supply",
            exceptionHoldCriteria: expect.objectContaining({
              isReservation: true,
              isWithinConfirmationWindow: true,
              hasEligibleSupply: false,
            }),
          }),
        }),
      ]),
    );
  });

  it("escalates redispatch queue with confirmation_window_expired once the window opens", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T13:00:00.000Z",
        reservationWindowEnd: "2026-04-29T14:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    const firstAttempt = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    expect(firstAttempt.status).toBe("queued");

    vi.setSystemTime(new Date("2026-04-29T12:35:00.000Z"));
    const secondAttempt = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const order = service.getOrder(booking.orderId);
    const trace = service.listDispatchTrace(booking.orderId);

    expect(secondAttempt.status).toBe("failed");
    expect(order.status).toBe("exception_hold");
    expect(order.reservationHoldStatus).toBe("exception_hold");
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "order.exception_hold",
          details: expect.objectContaining({
            reasonCode: "confirmation_window_expired",
          }),
        }),
      ]),
    );
  });

  it("resolves exception hold by releasing order to dispatch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });
    const heldOrder = service.getOrder(booking.orderId);
    expect(heldOrder.status).toBe("exception_hold");
    expect(heldOrder.exceptionHold).toMatchObject({
      reasonCode: "no_eligible_supply",
      overrideAllowed: true,
      overrideActors: ["ops_user", "platform_admin"],
    });
    expect(heldOrder.queueFamily).toBe("exception_hold_queue");
    expect(heldOrder.queueEntryReason).toBe(
      "exception_hold_no_eligible_supply",
    );

    const resolvedOrder = service.resolveExceptionHold(
      booking.orderId,
      {
        resolution: "release_to_dispatch",
        operatorId: "ops-user-001",
        reason: "Supply confirmed manually",
        traceId: "trace-exception-release-001",
      },
      {
        actorType: "ops_user",
        actorId: "ops-user-001",
      } as never,
    );

    expect(resolvedOrder.status).toBe("ready_for_dispatch");
    expect(resolvedOrder.reservationHoldStatus).toBe("requested");
    expect(resolvedOrder.exceptionHold?.resolution).toMatchObject({
      resolution: "release_to_dispatch",
      actorId: "ops-user-001",
      traceId: "trace-exception-release-001",
    });
    expect(resolvedOrder.queueFamily).toBe("reservation_confirmation_queue");
    expect(resolvedOrder.queueEntryReason).toBe(
      "reservation_confirmation_window_open",
    );

    const trace = service.listDispatchTrace(booking.orderId);
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "exception_hold.resolved.release",
          details: expect.objectContaining({
            operatorId: "ops-user-001",
            resolution: "release_to_dispatch",
            traceId: "trace-exception-release-001",
          }),
        }),
      ]),
    );
  });

  it("re-enters requested hold before redispatch after exception hold release", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });
    service.resolveExceptionHold(
      booking.orderId,
      {
        resolution: "release_to_dispatch",
        operatorId: "ops-user-001",
        reason: "Retry dispatch",
        traceId: "trace-exception-release-002",
      },
      {
        actorType: "ops_user",
        actorId: "ops-user-001",
      } as never,
    );

    const redispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const order = service.getOrder(booking.orderId);

    expect(redispatchResult.status).toBe("failed");
    expect(order.status).toBe("exception_hold");
    expect(order.reservationHoldStatus).toBe("exception_hold");
  });

  it("creates an auditable pending exception override request", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });

    const requestedOrder = service.requestExceptionOverride(
      booking.orderId,
      {
        operatorId: "ops-request-001",
        reason: "Supervisor requested manual release review",
        overrideType: "release_to_dispatch",
        expiresInMinutes: 45,
      },
      {
        actorType: "ops_user",
        actorId: "ops-request-001",
      } as never,
      "req-override-request-001",
    );

    expect(requestedOrder.status).toBe("exception_hold");
    expect(requestedOrder.exceptionHold?.overrideRequest).toMatchObject({
      orderId: booking.orderId,
      overrideType: "release_to_dispatch",
      status: "pending_approval",
      reason: "Supervisor requested manual release review",
      requestedBy: {
        actorType: "ops_user",
        actorId: "ops-request-001",
      },
      approval: null,
      rejection: null,
      expiredAt: null,
    });

    const trace = service.listDispatchTrace(booking.orderId);
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "exception_hold.override_requested",
          details: expect.objectContaining({
            actorId: "ops-request-001",
            actorType: "ops_user",
            overrideType: "release_to_dispatch",
            reason: "Supervisor requested manual release review",
          }),
        }),
      ]),
    );
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionName: "request_exception_override",
        requestId: "req-override-request-001",
        newValuesSummary: expect.objectContaining({
          overrideType: "release_to_dispatch",
          reason: "Supervisor requested manual release review",
        }),
      }),
    );
  });

  it("approves exception override with a second actor and resolves the hold", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });
    service.requestExceptionOverride(
      booking.orderId,
      {
        operatorId: "ops-request-002",
        reason: "Approved manual fallback review completed",
        overrideType: "release_to_dispatch",
        expiresInMinutes: 30,
      },
      {
        actorType: "ops_user",
        actorId: "ops-request-002",
      } as never,
    );

    const approvedOrder = service.approveExceptionOverride(
      booking.orderId,
      {
        operatorId: "ops-approve-002",
        approvalNote: "Dual-control check complete",
      },
      {
        actorType: "platform_admin",
        actorId: "ops-approve-002",
      } as never,
      "req-override-approve-002",
    );

    expect(approvedOrder.status).toBe("ready_for_dispatch");
    expect(approvedOrder.reservationHoldStatus).toBe("requested");
    expect(approvedOrder.exceptionHold?.overrideRequest).toMatchObject({
      status: "approved",
      approval: {
        actorType: "platform_admin",
        actorId: "ops-approve-002",
        approvalNote: "Dual-control check complete",
      },
    });
    expect(approvedOrder.exceptionHold?.resolution).toMatchObject({
      resolution: "release_to_dispatch",
      actorId: "ops-approve-002",
    });

    const trace = service.listDispatchTrace(booking.orderId);
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "exception_hold.override_approved",
          details: expect.objectContaining({
            approverActorId: "ops-approve-002",
            approverActorType: "platform_admin",
            approvalNote: "Dual-control check complete",
          }),
        }),
        expect.objectContaining({
          eventType: "exception_hold.resolved.release",
          details: expect.objectContaining({
            operatorId: "ops-approve-002",
            traceId:
              approvedOrder.exceptionHold?.overrideRequest?.overrideRequestId,
          }),
        }),
      ]),
    );
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionName: "approve_exception_override",
        requestId: "req-override-approve-002",
        newValuesSummary: expect.objectContaining({
          requestedBy: "ops-request-002",
        }),
      }),
    );
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionName: "resolve_exception_hold",
        requestId: "req-override-approve-002",
        newValuesSummary: expect.objectContaining({
          resolution: "release_to_dispatch",
        }),
      }),
    );
  });

  it("rejects exception override while preserving the hold and audit trail", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });
    service.requestExceptionOverride(
      booking.orderId,
      {
        operatorId: "ops-request-003",
        reason: "Ops wants cancellation review",
        overrideType: "cancel_order",
      },
      {
        actorType: "ops_user",
        actorId: "ops-request-003",
      } as never,
    );

    const rejectedOrder = service.rejectExceptionOverride(
      booking.orderId,
      {
        operatorId: "ops-approve-003",
        rejectionReason: "Downstream compliance review still pending",
      },
      {
        actorType: "platform_admin",
        actorId: "ops-approve-003",
      } as never,
      "req-override-reject-003",
    );

    expect(rejectedOrder.status).toBe("exception_hold");
    expect(rejectedOrder.reservationHoldStatus).toBe("exception_hold");
    expect(rejectedOrder.exceptionHold?.overrideRequest).toMatchObject({
      overrideType: "cancel_order",
      status: "rejected",
      rejection: {
        actorType: "platform_admin",
        actorId: "ops-approve-003",
        rejectionReason: "Downstream compliance review still pending",
      },
    });
    expect(rejectedOrder.exceptionHold?.resolution).toBeNull();

    const trace = service.listDispatchTrace(booking.orderId);
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "exception_hold.override_rejected",
          details: expect.objectContaining({
            rejectorActorId: "ops-approve-003",
            overrideType: "cancel_order",
            rejectionReason: "Downstream compliance review still pending",
          }),
        }),
      ]),
    );
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionName: "reject_exception_override",
        requestId: "req-override-reject-003",
        newValuesSummary: expect.objectContaining({
          requestedBy: "ops-request-003",
        }),
      }),
    );
  });

  it("expires pending exception overrides explicitly before approval", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });
    service.requestExceptionOverride(
      booking.orderId,
      {
        operatorId: "ops-request-004",
        reason: "Short-lived emergency approval window",
        overrideType: "release_to_dispatch",
        expiresInMinutes: 5,
      },
      {
        actorType: "ops_user",
        actorId: "ops-request-004",
      } as never,
    );

    vi.setSystemTime(new Date("2026-04-29T12:06:00.000Z"));

    try {
      service.approveExceptionOverride(
        booking.orderId,
        {
          operatorId: "ops-approve-004",
          approvalNote: "Too late",
        },
        {
          actorType: "platform_admin",
          actorId: "ops-approve-004",
        } as never,
        "req-override-expire-004",
      );
      throw new Error("Expected approval to fail after expiry");
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "OVERRIDE_REQUEST_EXPIRED",
        },
      });
    }

    const expiredOrder = service.getOrder(booking.orderId);
    expect(expiredOrder.status).toBe("exception_hold");
    expect(expiredOrder.exceptionHold?.overrideRequest).toMatchObject({
      status: "expired",
    });
    expect(
      expiredOrder.exceptionHold?.overrideRequest?.expiredAt,
    ).not.toBeNull();

    const trace = service.listDispatchTrace(booking.orderId);
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "exception_hold.override_expired",
          details: expect.objectContaining({
            overrideRequestId:
              expiredOrder.exceptionHold?.overrideRequest?.overrideRequestId,
          }),
        }),
      ]),
    );
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionName: "expire_exception_override",
        requestId: "req-override-expire-004",
        newValuesSummary: expect.objectContaining({
          requestedBy: "ops-request-004",
        }),
      }),
    );
  });

  it("forbids self-approval on exception override requests", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });
    service.requestExceptionOverride(
      booking.orderId,
      {
        operatorId: "ops-request-005",
        reason: "Requester cannot approve",
        overrideType: "release_to_dispatch",
      },
      {
        actorType: "ops_user",
        actorId: "ops-request-005",
      } as never,
    );

    expect(() =>
      service.approveExceptionOverride(
        booking.orderId,
        {
          operatorId: "ops-request-005",
          approvalNote: "Trying to self-approve",
        },
        {
          actorType: "ops_user",
          actorId: "ops-request-005",
        } as never,
      ),
    ).toThrowError(ApiRequestError);

    try {
      service.approveExceptionOverride(
        booking.orderId,
        {
          operatorId: "ops-request-005",
          approvalNote: "Trying to self-approve",
        },
        {
          actorType: "ops_user",
          actorId: "ops-request-005",
        } as never,
      );
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "OVERRIDE_SELF_APPROVAL_FORBIDDEN",
        },
      });
    }

    const order = service.getOrder(booking.orderId);
    expect(order.exceptionHold?.overrideRequest?.status).toBe(
      "pending_approval",
    );
    expect(order.status).toBe("exception_hold");
  });

  it("allows dispatch assignment after release_to_dispatch without invalid hold transitions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const candidates = [
      {
        driverId: "driver-009",
        vehicleId: "vehicle-009",
        etaMinutes: 4,
        operatingArea: "north",
        serviceBuckets: ["business_dispatch"],
      },
    ];
    const { service, regulatoryRegistryService } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });
    service.resolveExceptionHold(
      booking.orderId,
      {
        resolution: "release_to_dispatch",
        operatorId: "ops-user-001",
        reason: "Retry dispatch after manual confirmation",
        traceId: "trace-exception-release-003",
      },
      {
        actorType: "ops_user",
        actorId: "ops-user-001",
      } as never,
    );

    regulatoryRegistryService.getEligibleCandidates.mockReturnValue(candidates);

    const redispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    expect(redispatchResult.status).toBe("reserved");

    const assignment = service.assignDispatch({
      dispatchJobId: redispatchResult.dispatchJobId,
      vehicleId: "vehicle-009",
      driverId: "driver-009",
    });
    const order = service.getOrder(booking.orderId);

    expect(assignment.status).toBe("assigned");
    expect(order.status).toBe("assigned");
    expect(order.reservationHoldStatus).toBe("released");
  });

  it("resolves exception hold by cancelling the order", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });

    const cancelledOrder = service.resolveExceptionHold(
      booking.orderId,
      {
        resolution: "cancel_order",
        operatorId: "ops-user-002",
        reason: "No supply available, rider notified",
        traceId: "trace-exception-cancel-001",
      },
      {
        actorType: "ops_user",
        actorId: "ops-user-002",
      } as never,
    );

    expect(cancelledOrder.status).toBe("cancelled");
    expect(cancelledOrder.reservationHoldStatus).toBe("released");
    expect(cancelledOrder.exceptionHold?.resolution).toMatchObject({
      resolution: "cancel_order",
      actorId: "ops-user-002",
      traceId: "trace-exception-cancel-001",
    });
    expect(cancelledOrder.queueFamily).toBeNull();
    expect(cancelledOrder.queueEntryReason).toBeNull();
  });

  it("surfaces queue family and entry reason for realtime, recording, redispatch, and manual-review queues", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));

    const { service } = createOwnedMobilityService();

    const realtimeOrder = service.createPassengerOrder({
      pickup: { address: "Realtime A" },
      dropoff: { address: "Realtime B" },
      passenger: { name: "Realtime Rider", phone: "0911111111" },
    });
    expect(realtimeOrder.queueFamily).toBe("realtime_ready_queue");
    expect(realtimeOrder.queueEntryReason).toBe("realtime_ready_for_dispatch");

    const recordingOrder = service.createCallCenterOrder({
      callId: "call-queue-001",
      agentId: "agent-001",
      pickup: { address: "Phone A" },
      dropoff: { address: "Phone B" },
      passenger: { name: "Phone Rider", phone: "0922000000" },
    });
    expect(recordingOrder.queueFamily).toBe("recording_gate_queue");
    expect(recordingOrder.queueEntryReason).toBe(
      "recording_missing_for_dispatch",
    );

    const reservationBooking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Reservation A" },
        dropoff: { address: "Reservation B" },
        passenger: { name: "Reservation Rider", phone: "0933000000" },
      },
      "tenant-demo-001",
    );
    service.dispatchOrder(reservationBooking.orderId, { mode: "auto" });
    const redispatchOrder = service.getOrder(reservationBooking.orderId);
    expect(redispatchOrder.queueFamily).toBe("redispatch_priority_queue");
    expect(redispatchOrder.queueEntryReason).toBe("redispatch_retry_required");

    const tenantPartnerService = {
      getPartnerEntry: vi.fn(() => ({
        partnerId: "partner-demo-001",
        programId: "program-demo-001",
        entrySlug: "partner-entry-manual-review",
        tenantId: "tenant-demo-001",
        businessDispatchSubtype: "enterprise_dispatch",
        eligibilityMode: "bank_card_inline",
      })),
      getPartnerEligibilityVerification: vi.fn(() => ({
        eligibilityVerificationId: "elig-review-001",
        tenantId: "tenant-demo-001",
        partnerId: "partner-demo-001",
        partnerProgramId: "program-demo-001",
        partnerEntrySlug: "partner-entry-manual-review",
        verificationStatus: "manual_review",
        expiresAt: null,
      })),
    } as unknown as TenantPartnerService;
    const { service: manualReviewService } = createOwnedMobilityService({
      tenantPartnerService,
    });
    const manualReviewOrder = manualReviewService.createPassengerOrder({
      pickup: { address: "Manual Review A" },
      dropoff: { address: "Manual Review B" },
      passenger: { name: "Manual Review Rider", phone: "0944000000" },
    });
    const rawManualReviewOrder = (
      manualReviewService as unknown as {
        orders: Array<Record<string, unknown>>;
      }
    ).orders[0];
    rawManualReviewOrder.serviceBucket = "business_dispatch";
    rawManualReviewOrder.tenantId = "tenant-demo-001";
    rawManualReviewOrder.partnerEntrySlug = "partner-entry-manual-review";
    rawManualReviewOrder.eligibilityVerificationId = "elig-review-001";

    const queueTaggedManualReviewOrder = manualReviewService.getOrder(
      manualReviewOrder.orderId,
    );
    expect(queueTaggedManualReviewOrder.queueFamily).toBe(
      "manual_review_queue",
    );
    expect(queueTaggedManualReviewOrder.queueEntryReason).toBe(
      "dispatch_manual_review_required",
    );
  });

  it("rejects resolveExceptionHold on orders not in exception hold", () => {
    const { service } = createOwnedMobilityService();

    const order = service.createPassengerOrder({
      pickup: { address: "A" },
      dropoff: { address: "B" },
      passenger: { name: "Test", phone: "0911111111" },
    });

    expect(() =>
      service.resolveExceptionHold(
        order.orderId,
        {
          resolution: "release_to_dispatch",
          operatorId: "ops-001",
          reason: "test",
          traceId: "trace-exception-invalid-001",
        },
        {
          actorType: "ops_user",
          actorId: "ops-001",
        } as never,
      ),
    ).toThrowError(ApiRequestError);

    try {
      service.resolveExceptionHold(
        order.orderId,
        {
          resolution: "release_to_dispatch",
          operatorId: "ops-001",
          reason: "test",
          traceId: "trace-exception-invalid-001",
        },
        {
          actorType: "ops_user",
          actorId: "ops-001",
        } as never,
      );
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "ORDER_NOT_IN_EXCEPTION_HOLD",
        },
      });
    }
  });

  it("rejects resolveExceptionHold without authenticated identity even when operatorId is provided", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });

    expect(() =>
      service.resolveExceptionHold(booking.orderId, {
        resolution: "release_to_dispatch",
        operatorId: "ops-user-001",
        reason: "Attempt without identity",
        traceId: "trace-exception-forbidden-001",
      }),
    ).toThrowError(ApiRequestError);

    try {
      service.resolveExceptionHold(booking.orderId, {
        resolution: "release_to_dispatch",
        operatorId: "ops-user-001",
        reason: "Attempt without identity",
        traceId: "trace-exception-forbidden-001",
      });
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "EXCEPTION_HOLD_OVERRIDE_FORBIDDEN",
        },
      });
    }
  });

  it("releases reservation hold on assignment and traces it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const candidates = [
      {
        driverId: "driver-001",
        vehicleId: "vehicle-001",
        etaMinutes: 5,
        operatingArea: "north",
        serviceBuckets: ["business_dispatch"],
      },
    ];
    const { service } = createOwnedMobilityService({ candidates });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    const dispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    expect(dispatchResult.status).toBe("reserved");

    const assignResult = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    expect(assignResult.status).toBe("assigned");

    const orderAfterAssign = service.getOrder(booking.orderId);
    expect(orderAfterAssign.reservationHoldStatus).toBe("released");

    const trace = service.listDispatchTrace(booking.orderId);
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "reservation.hold.released",
          details: expect.objectContaining({
            reason: "assignment_confirmed",
          }),
        }),
      ]),
    );
  });

  it("allows reservation reassignment after the assignment release already finalized the hold", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const candidates = [
      {
        driverId: "driver-001",
        vehicleId: "vehicle-001",
        etaMinutes: 5,
        operatingArea: "north",
        serviceBuckets: ["business_dispatch"],
      },
    ];
    const { service } = createOwnedMobilityService({ candidates });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const dispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const firstAssignment = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });

    expect(service.getOrder(booking.orderId).reservationHoldStatus).toBe(
      "released",
    );

    const reassignResult = service.reassignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-002",
      driverId: "driver-002",
      reasonCode: "roc_human_fallback",
      reasonNote: "Recorder unhealthy, rotating to human driver",
    });
    const order = service.getOrder(booking.orderId);
    const trace = service.listDispatchTrace(booking.orderId);

    expect(reassignResult.assignmentId).not.toBe(firstAssignment.assignmentId);
    expect(order.status).toBe("assigned");
    expect(order.reservationHoldStatus).toBe("released");
    expect(
      trace.filter((entry) => entry.eventType === "reservation.hold.released"),
    ).toHaveLength(1);
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "dispatch.reassigned",
          details: expect.objectContaining({
            reasonCode: "roc_human_fallback",
            nextVehicleId: "vehicle-002",
            nextDriverId: "driver-002",
          }),
        }),
      ]),
    );
  });

  it("keeps reassign distinct from redispatch by rotating assignment inside the same dispatch job", () => {
    const candidates = [
      {
        driverId: "driver-001",
        vehicleId: "vehicle-001",
        etaMinutes: 5,
        operatingArea: "north",
        serviceBuckets: ["standard_taxi"],
      },
    ];
    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates,
    });

    const order = service.createPassengerOrder({
      pickup: { address: "A" },
      dropoff: { address: "B" },
      passenger: { name: "Test", phone: "0911111111" },
    });
    const dispatchResult = service.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    const firstAssignment = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });

    const reassignResult = service.reassignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-002",
      driverId: "driver-002",
      reasonCode: "operator_reassign",
      reasonNote: "Closer vehicle picked by ops",
    });

    expect(reassignResult.assignmentId).not.toBe(firstAssignment.assignmentId);
    const trace = service.listDispatchTrace(order.orderId);
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "dispatch.reassigned",
          details: expect.objectContaining({
            dispatchJobId: dispatchResult.dispatchJobId,
            previousAssignmentId: firstAssignment.assignmentId,
            nextVehicleId: "vehicle-002",
            nextDriverId: "driver-002",
            reasonCode: "operator_reassign",
          }),
        }),
      ]),
    );
    const tasks = service
      .listDriverTasks()
      .filter((task) => task.orderId === order.orderId);
    expect(tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: firstAssignment.taskId,
          status: "cancelled",
        }),
        expect.objectContaining({
          taskId: reassignResult.taskId,
          status: "pending_acceptance",
          dispatchJobId: dispatchResult.dispatchJobId,
          driverId: "driver-002",
          vehicleId: "vehicle-002",
        }),
      ]),
    );
    expect(auditNotificationService.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionName: "reassign_dispatch",
      }),
    );
  });

  it("restores the active assignment when reassign eligibility changes before reassignment completes", async () => {
    let backupVehicleDispatchable = true;
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => undefined),
      persistOrderWorkflow: vi.fn(async () => undefined),
      withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
        work({}),
      ),
      reportPersistenceFailure: vi.fn(),
      reserveDispatchResources: vi.fn(async () => []),
      releaseDispatchResourceReservations: vi.fn(async () => 0),
      occupyDispatchResourceReservations: vi.fn(async () => 0),
    };
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["standard_taxi"],
        },
      ],
      repository,
      getVehicleDispatchability: (vehicleId: string) =>
        vehicleId === "vehicle-001" ? true : backupVehicleDispatchable,
    });

    const order = await service.createPassengerOrder({
      pickup: { address: "A" },
      dropoff: { address: "B" },
      passenger: { name: "Test", phone: "0911111111" },
    });
    const dispatchResult = service.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    const firstAssignment = await service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });

    repository.persistChanges.mockClear();
    repository.persistOrderWorkflow.mockClear();
    backupVehicleDispatchable = false;

    await expect(
      service.reassignDispatch({
        dispatchJobId: dispatchResult.dispatchJobId,
        vehicleId: "vehicle-002",
        driverId: "driver-002",
        reasonCode: "operator_reassign",
      }),
    ).rejects.toMatchObject({
      response: {
        error: {
          code: "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
        },
      },
    });

    const snapshot = service.getReportingSnapshot();
    expect(
      snapshot.dispatchAssignments.filter(
        (assignment) =>
          assignment.dispatchJobId === dispatchResult.dispatchJobId,
      ),
    ).toEqual([
      expect.objectContaining({
        assignmentId: firstAssignment.assignmentId,
        status: "assigned",
        vehicleId: "vehicle-001",
        driverId: "driver-001",
      }),
    ]);
    expect(
      snapshot.driverTasks.filter(
        (task) => task.dispatchJobId === dispatchResult.dispatchJobId,
      ),
    ).toEqual([
      expect.objectContaining({
        taskId: firstAssignment.taskId,
        status: "pending_acceptance",
        vehicleId: "vehicle-001",
        driverId: "driver-001",
      }),
    ]);
    expect(service.listDispatchTrace(order.orderId)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "dispatch.reassigned",
        }),
      ]),
    );
    expect(repository.persistChanges).not.toHaveBeenCalled();
    expect(repository.persistOrderWorkflow).not.toHaveBeenCalled();
  });

  it("keeps redispatch distinct from reassign by opening a new dispatch job", () => {
    const candidates = [
      {
        driverId: "driver-001",
        vehicleId: "vehicle-001",
        etaMinutes: 5,
        operatingArea: "north",
        serviceBuckets: ["standard_taxi"],
      },
    ];
    const { service } = createOwnedMobilityService({ candidates });

    const order = service.createPassengerOrder({
      pickup: { address: "A" },
      dropoff: { address: "B" },
      passenger: { name: "Test", phone: "0911111111" },
    });
    const firstDispatch = service.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    const firstAssignment = service.assignDispatch({
      dispatchJobId: firstDispatch.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });

    const secondDispatch = service.redispatchOrder(order.orderId, {
      reasonCode: "operator_redispatch",
    });

    expect(secondDispatch.dispatchJobId).not.toBe(firstDispatch.dispatchJobId);
    const jobs = service
      .listDispatchJobs()
      .filter((job) => job.orderId === order.orderId);
    expect(jobs).toHaveLength(2);
    const tasks = service
      .listDriverTasks()
      .filter((task) => task.orderId === order.orderId);
    expect(tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: firstAssignment.taskId,
          status: "cancelled",
          dispatchJobId: firstDispatch.dispatchJobId,
        }),
      ]),
    );
    const trace = service.listDispatchTrace(order.orderId);
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "dispatch.redispatch_required",
          details: expect.objectContaining({
            reasonCode: "operator_redispatch",
          }),
        }),
      ]),
    );
  });

  it("releases reservation hold when cancelling from redispatch queue", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });
    const cancelledOrder = await service.cancelOwnedOrder(booking.orderId, {
      reason: "Rider cancelled",
    });

    expect(cancelledOrder.status).toBe("cancelled");
    expect(cancelledOrder.reservationHoldStatus).toBe("released");

    const trace = service.listDispatchTrace(booking.orderId);
    expect(trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "reservation.hold.released",
          details: expect.objectContaining({
            reason: "order_cancelled",
          }),
        }),
      ]),
    );
  });

  it.each([false, true])(
    "generates one trip_cancelled outbox only for multi_taxi_direct (persistence=%s)",
    async (persisted) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
      const tx = {};
      const orderVersions = new Map<string, number>();
      const repository = {
        isEnabled: () => true,
        persistChanges: vi.fn(async () => undefined),
        persistOrderWorkflow: vi.fn(async () => undefined),
        updateOrderWithCas: vi.fn(
          async (
            _tx: unknown,
            order: OwnedOrderRecord,
            expectedVersion: number,
          ) => {
            const currentVersion = orderVersions.get(order.orderId) ?? 1;
            if (currentVersion !== expectedVersion) {
              throw new OwnedOrderVersionConflictError(
                order.orderId,
                expectedVersion,
              );
            }
            const nextVersion = expectedVersion + 1;
            orderVersions.set(order.orderId, nextVersion);
            return nextVersion;
          },
        ),
        withTransaction: vi.fn(
          async (work: (tx: unknown) => Promise<unknown>) => work(tx),
        ),
        reportPersistenceFailure: vi.fn(),
      };
      const { service } = createOwnedMobilityService({
        repository: persisted ? repository : undefined,
        candidates: [],
        serviceProductOverrides: {
          serviceProductType: "taxi_reservation",
          displayName: "Multi-taxi reservation",
          timing: "reservation",
          active: true,
          defaultBillingMode: "meter",
          defaultProofRequirements: [],
        },
      });

      const tenantBooking = await service.createTenantBooking(
        {
          businessDispatchSubtype: "enterprise_dispatch",
          reservationWindowStart: defaultReservationWindowStart(),
          reservationWindowEnd: defaultReservationWindowEnd(),
          pickup: { address: "Pickup" },
          dropoff: { address: "Dropoff" },
          passenger: { name: "Rider Tenant", phone: "0912000000" },
        },
        "tenant-demo-001",
      );
      await service.cancelOwnedOrder(tenantBooking.orderId, {
        reason: "Cancel tenant",
      });

      // Ensure no outbox was created for tenant booking cancellation
      const outboxAfterTenant = (service as any).consumerNotificationOutbox;
      expect(outboxAfterTenant).toHaveLength(0);
      if (persisted) {
        expect(repository.updateOrderWithCas).toHaveBeenNthCalledWith(
          1,
          tx,
          expect.objectContaining({
            orderId: tenantBooking.orderId,
            status: "cancelled",
          }),
          1,
        );
        expect(repository.persistOrderWorkflow).toHaveBeenLastCalledWith(
          tx,
          expect.objectContaining({ consumerNotificationOutbox: [] }),
        );
      }

      const authorization = {
        authorizationId: "auth-mtx-001",
        operatorId: "operator-001",
        authorityCode: "TPE-MTX-001",
        businessPlanVersion: "2026.1",
        status: "approved" as const,
        serviceAreaCodes: ["TPE"],
        activeFareVersionId: "fare-001",
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveUntil: "2027-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      const partnerBooking = await service.createMultiTaxiRide(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          requestedPickupAt: new Date().toISOString(),
          timingMode: "on_demand",
          paymentMethodTokenRef: "pm-token-001",
        },
        authorization,
      );
      await service.cancelOwnedOrder(partnerBooking.orderId, {
        reason: "Cancel partner",
      });
      const outboxAfterPartner = (service as any).consumerNotificationOutbox;
      expect(outboxAfterPartner).toHaveLength(1);
      expect(outboxAfterPartner[0].eventType).toBe("trip_cancelled");
      expect(outboxAfterPartner[0].payload).toEqual({
        cancelReason: "passenger_cancelled",
      });
      expect(service.getOrder(partnerBooking.orderId).cancelReason).toBe(
        "Cancel partner",
      );
      if (persisted) {
        expect(repository.updateOrderWithCas).toHaveBeenNthCalledWith(
          2,
          tx,
          expect.objectContaining({
            orderId: partnerBooking.orderId,
            status: "cancelled",
          }),
          1,
        );
        expect(service.getOrder(partnerBooking.orderId).aggregateVersion).toBe(
          2,
        );
        expect(repository.persistOrderWorkflow).toHaveBeenLastCalledWith(
          tx,
          expect.objectContaining({
            consumerNotificationOutbox: [outboxAfterPartner[0]],
          }),
        );
      }
      await expect(
        service.cancelOwnedOrder(partnerBooking.orderId, {
          reason: "Retry cancellation",
        }),
      ).rejects.toMatchObject({ code: "ORDER_NOT_CANCELABLE" });
      if (persisted) {
        expect(repository.updateOrderWithCas).toHaveBeenCalledTimes(2);
      }
      expect((service as any).consumerNotificationOutbox).toEqual(
        outboxAfterPartner,
      );
    },
  );

  it("moves trips into proof_pending when signoff is missing", async () => {
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
        signoffRequired: true,
      },
      "tenant-demo-001",
    );

    const dispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await service.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    await service.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    await service.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    await service.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });

    try {
      await service.completeDriverTask(assignment.taskId, {
        completedAt: "2026-04-29T12:45:00.000Z",
        actualDistanceKm: 14.2,
        actualDurationSec: 1200,
        proof: {
          photos: [SAMPLE_PROOF_PHOTO],
        },
      });
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "PROOF_REQUIRED",
          details: {
            requirement: "signature",
          },
        },
      });
    }

    expect(service.getOrder(booking.orderId)).toMatchObject({
      status: "proof_pending",
    });
    expect(service.listDriverTasks()[0]).toMatchObject({
      status: "proof_pending",
      proof: {
        photos: [SAMPLE_PROOF_PHOTO],
        signatureId: null,
        expenseItems: [],
      },
    });
  });

  it("returns EXPENSE_PROOF_REQUIRED and preserves partial proof evidence", async () => {
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        direction: "dropoff",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
        expenseProofRequired: true,
      },
      "tenant-demo-001",
    );

    const dispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await service.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    await service.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    await service.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    await service.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });

    try {
      await service.completeDriverTask(assignment.taskId, {
        completedAt: "2026-04-29T12:45:00.000Z",
        actualDistanceKm: 14.2,
        actualDurationSec: 1200,
        proof: {
          photos: [SAMPLE_PROOF_PHOTO],
        },
      });
      throw new Error("Expected completion to fail");
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "EXPENSE_PROOF_REQUIRED",
          details: {
            requirement: "expense_items",
          },
        },
      });
    }

    expect(service.getOrder(booking.orderId)).toMatchObject({
      status: "proof_pending",
    });
    expect(service.listDriverTasks()[0]).toMatchObject({
      status: "proof_pending",
      proof: {
        photos: [SAMPLE_PROOF_PHOTO],
        signatureId: null,
        expenseItems: [],
      },
    });
  });

  it("replays duplicate completion requests idempotently when the request id matches", async () => {
    const tenantPartnerService = {
      previewBookingQuotaImpact: vi.fn(() => ({
        impacts: [],
      })),
      evaluateApprovalRules: vi.fn(() => ({
        outcome: {
          blocked: false,
          approvalRequired: false,
        },
      })),
      reserveTenantQuota: vi.fn(() => ({
        ledgerEntries: [],
        impacts: [],
      })),
      publishWebhookEvent: vi.fn(async () => undefined),
    } as unknown as TenantPartnerService;
    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    const dispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await service.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    await service.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    await service.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    await service.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });

    const command = {
      completedAt: "2026-04-29T12:45:00.000Z",
      actualDistanceKm: 14.2,
      actualDurationSec: 1200,
      proof: {
        photos: [SAMPLE_PROOF_PHOTO],
      },
    };

    const completed = await service.completeDriverTask(
      assignment.taskId,
      command,
      "req-complete-001",
    );
    const replayed = await service.completeDriverTask(
      assignment.taskId,
      command,
      "req-complete-001",
    );

    expect(replayed).toEqual(completed);
    expect(
      service
        .listDispatchTrace(booking.orderId)
        .filter((trace) => trace.eventType === "driver.completed_trip"),
    ).toHaveLength(1);
    expect(
      auditNotificationService.recordAuditLog.mock.calls.filter(
        ([input]) => input.actionName === "complete_trip",
      ),
    ).toHaveLength(1);
    expect(
      (
        tenantPartnerService.publishWebhookEvent as ReturnType<typeof vi.fn>
      ).mock.calls.filter(
        ([, payload]) => payload.eventType === "order.completed",
      ),
    ).toHaveLength(1);
  });

  it("defers task completion side effects until the database transaction commits", async () => {
    const sequence: string[] = [];
    const tenantPartnerService = {
      isPersistenceEnabled: vi.fn(() => false),
      previewBookingQuotaImpact: vi.fn(() => ({ impacts: [] })),
      evaluateApprovalRules: vi.fn(() => ({
        outcome: { blocked: false, approvalRequired: false },
      })),
      reserveTenantQuota: vi.fn(() => ({ ledgerEntries: [], impacts: [] })),
      prepareTenantQuotaConsumption: vi.fn(async () => {
        sequence.push("quota");
        return {
          tenantId: "tenant-demo-001",
          ledgerEntries: [],
          updatedSnapshots: [],
        };
      }),
      applyCommittedQuotaConsumption: vi.fn(() => {
        sequence.push("quota_apply");
      }),
      publishWebhookEvent: vi.fn(async () => {
        sequence.push("webhook");
      }),
    } as unknown as TenantPartnerService;

    const state = new Map<string, any>();
    const outboxQueue: any[] = [];
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async (_tx, changes) => {
        sequence.push("persist");
        if (changes.orders?.[0]) {
          state.set("order", changes.orders[0]);
        }
        if (changes.dispatchAssignments?.[0]) {
          state.set("assignment", changes.dispatchAssignments[0]);
        }
        if (changes.driverTasks?.[0]) {
          state.set("task", changes.driverTasks[0]);
        }
        if (changes.dispatchTraceLogs?.[0]) {
          state.set("trace", changes.dispatchTraceLogs[0]);
        }
      }),
      persistDriverCompletionOutbox: vi.fn(async (_tx, records) => {
        sequence.push("persist_outbox");
        outboxQueue.push(...records);
      }),
      markDriverCompletionOutboxDelivered: vi.fn(async () => true),
      releaseDriverCompletionOutbox: vi.fn(async () => true),
      withTransaction: vi.fn(async (work) => {
        sequence.push("begin");
        const result = await work({} as never);
        sequence.push("commit");
        return result;
      }),
      loadDriverTaskCompletionBundleForUpdate: vi.fn(async () => ({
        order: state.get("order"),
        dispatchJob: state.get("dispatchJob"),
        assignment: state.get("assignment"),
        task: state.get("task"),
      })),
      hasDriverTaskTraceRequestId: vi.fn(async () => false),
      claimNextRecoverableDriverCompletionOutbox: vi.fn(async () => {
        const record = outboxQueue.shift();
        return record ? { action: "dispatch", record } : null;
      }),
      reportPersistenceFailure: vi.fn(),
      releaseDispatchResourceReservations: vi.fn(async () => 0),
    };

    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
      repository,
    });
    const { service: seedService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
    });

    const booking = await seedService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const dispatchResult = seedService.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = seedService.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await seedService.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    await seedService.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    await seedService.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    await seedService.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });

    (service as any).orders = (seedService as any).orders.map((order: any) => ({
      ...order,
    }));
    (service as any).dispatchJobs = (seedService as any).dispatchJobs.map(
      (job: any) => ({ ...job }),
    );
    (service as any).dispatchAssignments = (
      seedService as any
    ).dispatchAssignments.map((item: any) => ({ ...item }));
    (service as any).driverTasks = (seedService as any).driverTasks.map(
      (task: any) => ({
        ...task,
        fare: task.fare ? { ...task.fare } : null,
        proof: task.proof
          ? {
              photos: [...task.proof.photos],
              signatureId: task.proof.signatureId ?? null,
              expenseItems: [...(task.proof.expenseItems ?? [])],
            }
          : null,
      }),
    );
    (service as any).dispatchTraceLogs = (
      seedService as any
    ).dispatchTraceLogs.map((trace: any) => ({
      ...trace,
      details: trace.details ? { ...trace.details } : undefined,
    }));

    state.set("order", service.getOrder(booking.orderId));
    state.set("dispatchJob", (service as any).dispatchJobs[0]);
    state.set("assignment", (service as any).dispatchAssignments[0]);
    state.set("task", service.listDriverTasks()[0]);
    sequence.length = 0;
    auditNotificationService.recordAuditLog.mockClear();
    (
      tenantPartnerService.publishWebhookEvent as ReturnType<typeof vi.fn>
    ).mockClear();

    await service.completeDriverTask(
      assignment.taskId,
      {
        completedAt: "2026-04-29T12:45:00.000Z",
        actualDistanceKm: 14.2,
        actualDurationSec: 1200,
        proof: { photos: [SAMPLE_PROOF_PHOTO] },
      },
      "req-complete-db-001",
    );

    expect(sequence.slice(0, 6)).toEqual([
      "begin",
      "quota",
      "persist",
      "persist_outbox",
      "commit",
      "quota_apply",
    ]);

    await new Promise((resolve) => setImmediate(resolve));
    expect(
      auditNotificationService.recordAuditLog.mock.calls.filter(
        ([input]) => input.actionName === "complete_trip",
      ),
    ).toHaveLength(1);
    expect(tenantPartnerService.publishWebhookEvent).toHaveBeenCalledWith(
      "tenant-demo-001",
      expect.objectContaining({
        eventType: "order.completed",
        outboxKey: expect.any(String),
      }),
    );
    expect(service.listDriverTasks()[0]).toMatchObject({ status: "completed" });
  });

  it("uses the locked database completion bundle even when local task state is stale or missing", async () => {
    const tenantPartnerService = {
      isPersistenceEnabled: vi.fn(() => false),
      previewBookingQuotaImpact: vi.fn(() => ({ impacts: [] })),
      evaluateApprovalRules: vi.fn(() => ({
        outcome: { blocked: false, approvalRequired: false },
      })),
      reserveTenantQuota: vi.fn(() => ({ ledgerEntries: [], impacts: [] })),
      prepareTenantQuotaConsumption: vi.fn(async () => ({
        tenantId: "tenant-demo-001",
        ledgerEntries: [],
        updatedSnapshots: [],
      })),
      applyCommittedQuotaConsumption: vi.fn(() => undefined),
      publishWebhookEvent: vi.fn(async () => undefined),
    } as unknown as TenantPartnerService;

    const state = new Map<string, any>();
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async (_tx, changes) => {
        if (changes.orders?.[0]) {
          state.set("order", changes.orders[0]);
        }
        if (changes.dispatchAssignments?.[0]) {
          state.set("assignment", changes.dispatchAssignments[0]);
        }
        if (changes.driverTasks?.[0]) {
          state.set("task", changes.driverTasks[0]);
        }
        if (changes.dispatchTraceLogs?.[0]) {
          state.set("trace", changes.dispatchTraceLogs[0]);
        }
      }),
      persistDriverCompletionOutbox: vi.fn(async () => {}),
      withTransaction: vi.fn(async (work) => work({} as never)),
      loadDriverTaskCompletionBundleForUpdate: vi.fn(async () => ({
        order: state.get("order"),
        dispatchJob: state.get("dispatchJob"),
        assignment: state.get("assignment"),
        task: state.get("task"),
      })),
      hasDriverTaskTraceRequestId: vi.fn(async () => false),
      reportPersistenceFailure: vi.fn(),
      releaseDispatchResourceReservations: vi.fn(async () => 0),
    };

    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
      repository,
    });
    const { service: seedService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
    });

    const booking = await seedService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const dispatchResult = seedService.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = seedService.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await seedService.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    await seedService.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    await seedService.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    await seedService.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });

    state.set("order", seedService.getOrder(booking.orderId));
    state.set("dispatchJob", (seedService as any).dispatchJobs[0]);
    state.set("assignment", (seedService as any).dispatchAssignments[0]);
    state.set("task", seedService.listDriverTasks()[0]);

    await expect(
      service.completeDriverTask(
        assignment.taskId,
        {
          completedAt: "2026-04-29T12:45:00.000Z",
          actualDistanceKm: 14.2,
          actualDurationSec: 1200,
          proof: { photos: [SAMPLE_PROOF_PHOTO] },
        },
        "req-complete-db-stale-local-001",
      ),
    ).resolves.toMatchObject({
      taskId: assignment.taskId,
      status: "completed",
    });

    expect(service.getOrder(booking.orderId)).toMatchObject({
      status: "completed",
    });
    expect(service.listDriverTasks()[0]).toMatchObject({
      taskId: assignment.taskId,
      status: "completed",
    });
  });

  it("persists deterministic outbox ids for driver-completion effects", async () => {
    const tenantPartnerService = {
      isPersistenceEnabled: vi.fn(() => false),
      previewBookingQuotaImpact: vi.fn(() => ({ impacts: [] })),
      evaluateApprovalRules: vi.fn(() => ({
        outcome: { blocked: false, approvalRequired: false },
      })),
      reserveTenantQuota: vi.fn(() => ({ ledgerEntries: [], impacts: [] })),
      prepareTenantQuotaConsumption: vi.fn(async () => ({
        tenantId: "tenant-demo-001",
        ledgerEntries: [],
        updatedSnapshots: [],
      })),
      applyCommittedQuotaConsumption: vi.fn(() => undefined),
      publishWebhookEvent: vi.fn(async () => undefined),
    } as unknown as TenantPartnerService;

    const state = new Map<string, any>();
    const persistDriverCompletionOutbox = vi.fn(async () => {});
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async (_tx, changes) => {
        if (changes.orders?.[0]) {
          state.set("order", changes.orders[0]);
        }
        if (changes.dispatchAssignments?.[0]) {
          state.set("assignment", changes.dispatchAssignments[0]);
        }
        if (changes.driverTasks?.[0]) {
          state.set("task", changes.driverTasks[0]);
        }
      }),
      persistDriverCompletionOutbox,
      withTransaction: vi.fn(async (work) => work({} as never)),
      loadDriverTaskCompletionBundleForUpdate: vi.fn(async () => ({
        order: state.get("order"),
        dispatchJob: state.get("dispatchJob"),
        assignment: state.get("assignment"),
        task: state.get("task"),
      })),
      hasDriverTaskTraceRequestId: vi.fn(async () => false),
      claimNextRecoverableDriverCompletionOutbox: vi.fn(async () => null),
      reportPersistenceFailure: vi.fn(),
      releaseDispatchResourceReservations: vi.fn(async () => 0),
    };

    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
      repository,
    });
    const { service: seedService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
    });

    const booking = await seedService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const dispatchResult = seedService.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = seedService.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    seedService.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    seedService.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    seedService.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    seedService.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });

    state.set("order", seedService.getOrder(booking.orderId));
    state.set("dispatchJob", (seedService as any).dispatchJobs[0]);
    state.set("assignment", (seedService as any).dispatchAssignments[0]);
    state.set("task", seedService.listDriverTasks()[0]);

    await service.completeDriverTask(
      assignment.taskId,
      {
        completedAt: "2026-04-29T12:45:00.000Z",
        actualDistanceKm: 14.2,
        actualDurationSec: 1200,
        proof: { photos: [SAMPLE_PROOF_PHOTO] },
      },
      "req-complete-db-deterministic-001",
    );

    const persistedRecords = persistDriverCompletionOutbox.mock.calls[0]?.[1];
    expect(persistedRecords).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: assignment.taskId,
          effectType: "tenant_order_completed_webhook",
          outboxId: buildExpectedDriverCompletionOutboxId(
            assignment.taskId,
            "tenant_order_completed_webhook",
          ),
        }),
        expect.objectContaining({
          taskId: assignment.taskId,
          effectType: "owned_mobility_trip_completed",
          outboxId: buildExpectedDriverCompletionOutboxId(
            assignment.taskId,
            "owned_mobility_trip_completed",
          ),
        }),
      ]),
    );
  });

  it("hydrates local state from the locked database bundle when replaying a duplicate completion request", async () => {
    const tenantPartnerService = {
      isPersistenceEnabled: vi.fn(() => false),
      previewBookingQuotaImpact: vi.fn(() => ({ impacts: [] })),
      evaluateApprovalRules: vi.fn(() => ({
        outcome: { blocked: false, approvalRequired: false },
      })),
      reserveTenantQuota: vi.fn(() => ({ ledgerEntries: [], impacts: [] })),
      prepareTenantQuotaConsumption: vi.fn(async () => ({
        tenantId: "tenant-demo-001",
        ledgerEntries: [],
        updatedSnapshots: [],
      })),
      applyCommittedQuotaConsumption: vi.fn(() => undefined),
      publishWebhookEvent: vi.fn(async () => undefined),
    } as unknown as TenantPartnerService;

    const state = new Map<string, any>();
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async () => {}),
      persistDriverCompletionOutbox: vi.fn(async () => {}),
      withTransaction: vi.fn(async (work) => work({} as never)),
      loadDriverTaskCompletionBundleForUpdate: vi.fn(async () => ({
        order: state.get("order"),
        dispatchJob: state.get("dispatchJob"),
        assignment: state.get("assignment"),
        task: state.get("task"),
      })),
      hasDriverTaskTraceRequestId: vi.fn(async () => true),
      reportPersistenceFailure: vi.fn(),
    };

    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
      repository,
    });
    const { service: seedService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
    });

    const booking = await seedService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const dispatchResult = seedService.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = seedService.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await seedService.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    await seedService.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    await seedService.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    await seedService.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });
    await seedService.completeDriverTask(
      assignment.taskId,
      {
        completedAt: "2026-04-29T12:45:00.000Z",
        actualDistanceKm: 14.2,
        actualDurationSec: 1200,
        proof: { photos: [SAMPLE_PROOF_PHOTO] },
      },
      "req-complete-db-replay-001",
    );

    const completedOrder = seedService.getOrder(booking.orderId);
    const completedAssignment = (seedService as any).dispatchAssignments[0];
    const completedTask = seedService.listDriverTasks()[0];
    state.set("order", completedOrder);
    state.set("dispatchJob", (seedService as any).dispatchJobs[0]);
    state.set("assignment", completedAssignment);
    state.set("task", completedTask);

    (service as any).orders = [{ ...completedOrder, status: "on_trip" }];
    (service as any).dispatchAssignments = [
      { ...completedAssignment, status: "accepted" },
    ];
    (service as any).driverTasks = [
      { ...completedTask, status: "on_trip", completedAt: null },
    ];
    auditNotificationService.recordAuditLog.mockClear();
    (
      tenantPartnerService.publishWebhookEvent as ReturnType<typeof vi.fn>
    ).mockClear();

    await expect(
      service.completeDriverTask(
        assignment.taskId,
        {
          completedAt: "2026-04-29T12:45:00.000Z",
          actualDistanceKm: 14.2,
          actualDurationSec: 1200,
          proof: { photos: [SAMPLE_PROOF_PHOTO] },
        },
        "req-complete-db-replay-001",
      ),
    ).resolves.toMatchObject({
      taskId: assignment.taskId,
      status: "completed",
    });

    expect(service.getOrder(booking.orderId)).toMatchObject({
      status: "completed",
    });
    expect(service.listDriverTasks()[0]).toMatchObject({
      taskId: assignment.taskId,
      status: "completed",
      completedAt: "2026-04-29T12:45:00.000Z",
    });
    expect(
      auditNotificationService.recordAuditLog.mock.calls.filter(
        ([input]) => input.actionName === "complete_trip",
      ),
    ).toHaveLength(0);
    expect(tenantPartnerService.publishWebhookEvent).not.toHaveBeenCalled();
  });

  it("does not mutate in-memory completion state when the database commit fails", async () => {
    const tenantPartnerService = {
      isPersistenceEnabled: vi.fn(() => false),
      previewBookingQuotaImpact: vi.fn(() => ({ impacts: [] })),
      evaluateApprovalRules: vi.fn(() => ({
        outcome: { blocked: false, approvalRequired: false },
      })),
      reserveTenantQuota: vi.fn(() => ({ ledgerEntries: [], impacts: [] })),
      prepareTenantQuotaConsumption: vi.fn(async () => ({
        tenantId: "tenant-demo-001",
        ledgerEntries: [],
        updatedSnapshots: [],
      })),
      applyCommittedQuotaConsumption: vi.fn(() => undefined),
      publishWebhookEvent: vi.fn(async () => undefined),
    } as unknown as TenantPartnerService;

    const state = new Map<string, any>();
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async (_tx, changes) => {
        if (changes.orders?.[0]) {
          state.set("order", changes.orders[0]);
        }
        if (changes.dispatchAssignments?.[0]) {
          state.set("assignment", changes.dispatchAssignments[0]);
        }
        if (changes.driverTasks?.[0]) {
          state.set("task", changes.driverTasks[0]);
        }
      }),
      persistDriverCompletionOutbox: vi.fn(async () => {}),
      withTransaction: vi.fn(async (work) => {
        await work({} as never);
        throw new Error("commit failed");
      }),
      loadDriverTaskCompletionBundleForUpdate: vi.fn(async () => ({
        order: state.get("order"),
        dispatchJob: state.get("dispatchJob"),
        assignment: state.get("assignment"),
        task: state.get("task"),
      })),
      hasDriverTaskTraceRequestId: vi.fn(async () => false),
      reportPersistenceFailure: vi.fn(),
      releaseDispatchResourceReservations: vi.fn(async () => 0),
    };

    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
      repository,
    });

    const { service: seedService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      tenantPartnerService,
    });

    const booking = await seedService.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );
    const dispatchResult = seedService.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = seedService.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await seedService.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    await seedService.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    await seedService.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    await seedService.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });

    (service as any).orders = (seedService as any).orders.map((order: any) => ({
      ...order,
    }));
    (service as any).dispatchJobs = (seedService as any).dispatchJobs.map(
      (job: any) => ({ ...job }),
    );
    (service as any).dispatchAssignments = (
      seedService as any
    ).dispatchAssignments.map((item: any) => ({ ...item }));
    (service as any).driverTasks = (seedService as any).driverTasks.map(
      (task: any) => ({
        ...task,
        fare: task.fare ? { ...task.fare } : null,
        proof: task.proof
          ? {
              photos: [...task.proof.photos],
              signatureId: task.proof.signatureId ?? null,
              expenseItems: [...(task.proof.expenseItems ?? [])],
            }
          : null,
      }),
    );
    (service as any).dispatchTraceLogs = (
      seedService as any
    ).dispatchTraceLogs.map((trace: any) => ({
      ...trace,
      details: trace.details ? { ...trace.details } : undefined,
    }));

    state.set("order", service.getOrder(booking.orderId));
    state.set("dispatchJob", (service as any).dispatchJobs[0]);
    state.set("assignment", (service as any).dispatchAssignments[0]);
    state.set("task", service.listDriverTasks()[0]);
    auditNotificationService.recordAuditLog.mockClear();
    (
      tenantPartnerService.publishWebhookEvent as ReturnType<typeof vi.fn>
    ).mockClear();

    await expect(
      service.completeDriverTask(
        assignment.taskId,
        {
          completedAt: "2026-04-29T12:45:00.000Z",
          actualDistanceKm: 14.2,
          actualDurationSec: 1200,
          proof: { photos: [SAMPLE_PROOF_PHOTO] },
        },
        "req-complete-db-rollback",
      ),
    ).rejects.toThrow("commit failed");

    expect(service.getOrder(booking.orderId)).toMatchObject({
      status: "on_trip",
    });
    expect(service.listDriverTasks()[0]).toMatchObject({
      status: "on_trip",
      completedAt: null,
    });
    expect(
      auditNotificationService.recordAuditLog.mock.calls.filter(
        ([input]) => input.actionName === "complete_trip",
      ),
    ).toHaveLength(0);
    expect(tenantPartnerService.publishWebhookEvent).not.toHaveBeenCalled();
    expect(
      tenantPartnerService.applyCommittedQuotaConsumption,
    ).not.toHaveBeenCalled();
  });

  it("hydrates voice database fixtures without aborting shared state loading", async () => {
    const order = buildOrderFixture({
      orderId: "voice-fixture-hydration",
      callId: "call-fixture-hydration",
      voiceIntentId: "intent-fixture-hydration",
    });
    const repository = {
      isEnabled: () => true,
      loadState: vi.fn(async () => ({
        orders: [JSON.parse(JSON.stringify(order))],
        dispatchJobs: [],
        dispatchAttempts: [],
        dispatchAssignments: [],
        driverTasks: [],
        dispatchTraceLogs: [],
        passengerDisclosureSnapshots: [],
        consumerNotificationOutbox: [],
      })),
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async () => {}),
      withTransaction: vi.fn(async (work) => work({} as never)),
      reportPersistenceFailure: vi.fn(),
    };
    const { service } = createOwnedMobilityService({ repository });
    await service.onModuleInit();
    expect(repository.reportPersistenceFailure).not.toHaveBeenCalled();
    expect(service.getOrder(order.orderId)).toMatchObject({
      orderId: order.orderId,
      callId: order.callId,
      voiceIntentId: order.voiceIntentId,
      approvalRequestIds: [],
      complianceFlags: [],
    });
  });

  it("recovers pending driver-completion outbox work on module init", async () => {
    const tenantPartnerService = {
      publishWebhookEvent: vi.fn(async () => undefined),
    } as unknown as TenantPartnerService;
    const outbox = {
      outboxId: "outbox-recovery-001",
      taskId: "task-recovery-001",
      orderId: "order-recovery-001",
      effectType: "tenant_order_completed_webhook" as const,
      requestId: "req-recovery-001",
      payload: {
        effectType: "tenant_order_completed_webhook",
        tenantId: "tenant-demo-001",
        payload: {
          eventType: "order.completed",
          orderId: "order-recovery-001",
        },
      },
      status: "processing" as const,
      attemptCount: 1,
      nextAttemptAt: "2026-07-31T00:00:00.000Z",
      leaseToken: "2b2f6670-d8d0-4c82-af9e-8f75f0275778",
      leasedUntil: "2026-07-31T00:01:00.000Z",
      lastError: null,
      createdAt: "2026-07-31T00:00:00.000Z",
      deliveredAt: null,
    };
    const repository = {
      isEnabled: () => true,
      loadState: vi.fn(async () => ({
        orders: [],
        dispatchJobs: [],
        dispatchAttempts: [],
        dispatchAssignments: [],
        driverTasks: [],
        dispatchTraceLogs: [],
        passengerDisclosureSnapshots: [],
        consumerNotificationOutbox: [],
      })),
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async () => {}),
      persistDriverCompletionOutbox: vi.fn(async () => {}),
      withTransaction: vi.fn(async (work) => work({} as never)),
      claimNextRecoverableDriverCompletionOutbox: vi
        .fn()
        .mockResolvedValueOnce({ action: "dispatch", record: outbox })
        .mockResolvedValueOnce(null),
      markDriverCompletionOutboxDelivered: vi.fn(async () => true),
      releaseDriverCompletionOutbox: vi.fn(async () => true),
      reportPersistenceFailure: vi.fn(),
    };

    const { service } = createOwnedMobilityService({
      tenantPartnerService,
      repository,
    });

    await service.onModuleInit();
    await service.onApplicationBootstrap();
    await new Promise((resolve) => setImmediate(resolve));

    expect(
      repository.claimNextRecoverableDriverCompletionOutbox,
    ).toHaveBeenCalled();
    expect(tenantPartnerService.publishWebhookEvent).toHaveBeenCalledWith(
      "tenant-demo-001",
      expect.objectContaining({
        eventType: "order.completed",
        orderId: "order-recovery-001",
      }),
    );
    expect(repository.markDriverCompletionOutboxDelivered).toHaveBeenCalledWith(
      expect.anything(),
      outbox.outboxId,
      expect.any(String),
      expect.any(String),
    );
    service.onModuleDestroy();
  });

  it("continues global outbox recovery even when state hydration fails", async () => {
    const repository = {
      isEnabled: () => true,
      loadState: vi.fn(async () => {
        throw new Error("db unavailable");
      }),
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async () => {}),
      persistDriverCompletionOutbox: vi.fn(async () => {}),
      withTransaction: vi.fn(async (work) => work({} as never)),
      claimNextRecoverableDriverCompletionOutbox: vi
        .fn()
        .mockResolvedValueOnce(null),
      markDriverCompletionOutboxDelivered: vi.fn(async () => true),
      releaseDriverCompletionOutbox: vi.fn(async () => true),
      reportPersistenceFailure: vi.fn(),
    };

    const { service } = createOwnedMobilityService({ repository });

    await service.onModuleInit();
    await service.onApplicationBootstrap();
    await new Promise((resolve) => setImmediate(resolve));

    expect(repository.reportPersistenceFailure).toHaveBeenCalledWith(
      expect.any(Error),
      "module init",
    );
    expect(
      repository.claimNextRecoverableDriverCompletionOutbox,
    ).toHaveBeenCalledTimes(1);
    service.onModuleDestroy();
  });

  it("dead-letters expired final-attempt recovery rows without redispatching effects", async () => {
    const tenantPartnerService = {
      publishWebhookEvent: vi.fn(async () => undefined),
    } as unknown as TenantPartnerService;
    const repository = {
      isEnabled: () => true,
      loadState: vi.fn(async () => ({
        orders: [],
        dispatchJobs: [],
        dispatchAttempts: [],
        dispatchAssignments: [],
        driverTasks: [],
        dispatchTraceLogs: [],
        passengerDisclosureSnapshots: [],
        consumerNotificationOutbox: [],
      })),
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async () => {}),
      persistDriverCompletionOutbox: vi.fn(async () => {}),
      withTransaction: vi.fn(async (work) => work({} as never)),
      claimNextRecoverableDriverCompletionOutbox: vi
        .fn()
        .mockResolvedValueOnce({
          action: "dead_letter",
          record: {
            outboxId: "outbox-dead-letter-001",
            taskId: "task-dead-letter-001",
            orderId: "order-dead-letter-001",
            effectType: "tenant_order_completed_webhook",
            requestId: "req-dead-letter-001",
            payload: {
              effectType: "tenant_order_completed_webhook",
              tenantId: "tenant-demo-001",
              payload: {
                eventType: "order.completed",
                orderId: "order-dead-letter-001",
              },
            },
            status: "dead_letter",
            attemptCount: 5,
            nextAttemptAt: "2026-07-31T00:00:00.000Z",
            leaseToken: null,
            leasedUntil: null,
            lastError:
              "Lease expired after the final delivery attempt before acknowledgement.",
            createdAt: "2026-07-31T00:00:00.000Z",
            deliveredAt: null,
          },
        })
        .mockResolvedValueOnce(null),
      markDriverCompletionOutboxDelivered: vi.fn(async () => true),
      releaseDriverCompletionOutbox: vi.fn(async () => true),
      reportPersistenceFailure: vi.fn(),
    };
    const warnSpy = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);

    const { service } = createOwnedMobilityService({
      tenantPartnerService,
      repository,
    });

    await service.onModuleInit();
    await service.onApplicationBootstrap();
    await new Promise((resolve) => setImmediate(resolve));

    expect(tenantPartnerService.publishWebhookEvent).not.toHaveBeenCalled();
    expect(
      repository.markDriverCompletionOutboxDelivered,
    ).not.toHaveBeenCalled();
    expect(repository.releaseDriverCompletionOutbox).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("dead-lettered after lease recovery"),
    );
    warnSpy.mockRestore();
    service.onModuleDestroy();
  });

  it("warns when a delivered outbox loses its lease before acknowledgement", async () => {
    const tenantPartnerService = {
      publishWebhookEvent: vi.fn(async () => undefined),
    } as unknown as TenantPartnerService;
    const outbox = {
      outboxId: "outbox-stale-ack-001",
      taskId: "task-stale-ack-001",
      orderId: "order-stale-ack-001",
      effectType: "tenant_order_completed_webhook" as const,
      requestId: "req-stale-ack-001",
      payload: {
        effectType: "tenant_order_completed_webhook",
        tenantId: "tenant-demo-001",
        payload: {
          eventType: "order.completed",
          orderId: "order-stale-ack-001",
        },
      },
      status: "processing" as const,
      attemptCount: 1,
      nextAttemptAt: "2026-07-31T00:00:00.000Z",
      leaseToken: "2b2f6670-d8d0-4c82-af9e-8f75f0275778",
      leasedUntil: "2026-07-31T00:01:00.000Z",
      lastError: null,
      createdAt: "2026-07-31T00:00:00.000Z",
      deliveredAt: null,
    };
    const repository = {
      isEnabled: () => true,
      loadState: vi.fn(async () => ({
        orders: [],
        dispatchJobs: [],
        dispatchAttempts: [],
        dispatchAssignments: [],
        driverTasks: [],
        dispatchTraceLogs: [],
        passengerDisclosureSnapshots: [],
        consumerNotificationOutbox: [],
      })),
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async () => {}),
      persistDriverCompletionOutbox: vi.fn(async () => {}),
      withTransaction: vi.fn(async (work) => work({} as never)),
      claimNextRecoverableDriverCompletionOutbox: vi
        .fn()
        .mockResolvedValueOnce({ action: "dispatch", record: outbox })
        .mockResolvedValueOnce(null),
      markDriverCompletionOutboxDelivered: vi.fn(async () => false),
      releaseDriverCompletionOutbox: vi.fn(async () => true),
      reportPersistenceFailure: vi.fn(),
    };
    const warnSpy = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);

    const { service } = createOwnedMobilityService({
      tenantPartnerService,
      repository,
    });

    await service.onModuleInit();
    await service.onApplicationBootstrap();
    await new Promise((resolve) => setImmediate(resolve));

    expect(tenantPartnerService.publishWebhookEvent).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("acknowledgement lost its lease"),
    );
    warnSpy.mockRestore();
    service.onModuleDestroy();
  });

  it("warns distinctly when a failed outbox release loses its lease", async () => {
    const tenantPartnerService = {
      publishWebhookEvent: vi.fn(async () => {
        throw new Error("webhook unavailable");
      }),
    } as unknown as TenantPartnerService;
    const outbox = {
      outboxId: "outbox-stale-release-001",
      taskId: "task-stale-release-001",
      orderId: "order-stale-release-001",
      effectType: "tenant_order_completed_webhook" as const,
      requestId: "req-stale-release-001",
      payload: {
        effectType: "tenant_order_completed_webhook",
        tenantId: "tenant-demo-001",
        payload: {
          eventType: "order.completed",
          orderId: "order-stale-release-001",
        },
      },
      status: "processing" as const,
      attemptCount: 1,
      nextAttemptAt: "2026-07-31T00:00:00.000Z",
      leaseToken: "2b2f6670-d8d0-4c82-af9e-8f75f0275778",
      leasedUntil: "2026-07-31T00:01:00.000Z",
      lastError: null,
      createdAt: "2026-07-31T00:00:00.000Z",
      deliveredAt: null,
    };
    const repository = {
      isEnabled: () => true,
      loadState: vi.fn(async () => ({
        orders: [],
        dispatchJobs: [],
        dispatchAttempts: [],
        dispatchAssignments: [],
        driverTasks: [],
        dispatchTraceLogs: [],
        passengerDisclosureSnapshots: [],
        consumerNotificationOutbox: [],
      })),
      persistChanges: vi.fn(async () => {}),
      persistOrderWorkflow: vi.fn(async () => {}),
      persistDriverCompletionOutbox: vi.fn(async () => {}),
      withTransaction: vi.fn(async (work) => work({} as never)),
      claimNextRecoverableDriverCompletionOutbox: vi
        .fn()
        .mockResolvedValueOnce({ action: "dispatch", record: outbox })
        .mockResolvedValueOnce(null),
      markDriverCompletionOutboxDelivered: vi.fn(async () => true),
      releaseDriverCompletionOutbox: vi.fn(async () => false),
      reportPersistenceFailure: vi.fn(),
    };
    const warnSpy = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => undefined);

    const { service } = createOwnedMobilityService({
      tenantPartnerService,
      repository,
    });

    await service.onModuleInit();
    await service.onApplicationBootstrap();
    await new Promise((resolve) => setImmediate(resolve));

    expect(repository.releaseDriverCompletionOutbox).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("retry release lost its lease"),
    );
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("delivery failed"),
    );
    warnSpy.mockRestore();
    service.onModuleDestroy();
  });

  it("rejects duplicate completion requests after the trip is already completed", async () => {
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    const dispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await service.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    await service.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    await service.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    await service.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });

    await service.completeDriverTask(
      assignment.taskId,
      {
        completedAt: "2026-04-29T12:45:00.000Z",
        actualDistanceKm: 14.2,
        actualDurationSec: 1200,
        proof: {
          photos: [SAMPLE_PROOF_PHOTO],
        },
      },
      "req-complete-001",
    );

    await expect(
      service.completeDriverTask(
        assignment.taskId,
        {
          completedAt: "2026-04-29T12:46:00.000Z",
          actualDistanceKm: 14.3,
          actualDurationSec: 1201,
          proof: {
            photos: [SAMPLE_PROOF_PHOTO],
          },
        },
        "req-complete-002",
      ),
    ).rejects.toThrowError(ApiRequestError);
  });

  it("replays proof-pending completion requests idempotently when the request id matches", async () => {
    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-001",
          vehicleId: "vehicle-001",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
        signoffRequired: true,
      },
      "tenant-demo-001",
    );

    const dispatchResult = service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-001",
      driverId: "driver-001",
    });
    await service.acceptDriverTask(assignment.taskId, {
      acceptedAt: "2026-04-29T12:05:00.000Z",
    });
    await service.departDriverTask(assignment.taskId, {
      departedAt: "2026-04-29T12:10:00.000Z",
    });
    await service.arrivedPickup(assignment.taskId, {
      arrivedAt: "2026-04-29T12:20:00.000Z",
    });
    await service.startDriverTask(assignment.taskId, {
      startedAt: "2026-04-29T12:25:00.000Z",
    });

    try {
      await service.completeDriverTask(
        assignment.taskId,
        {
          completedAt: "2026-04-29T12:45:00.000Z",
          actualDistanceKm: 14.2,
          actualDurationSec: 1200,
          proof: {
            photos: [SAMPLE_PROOF_PHOTO],
          },
        },
        "req-proof-001",
      );
      throw new Error("Expected completion to fail");
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "PROOF_REQUIRED",
        },
      });
    }

    const replayed = await service.completeDriverTask(
      assignment.taskId,
      {
        completedAt: "2026-04-29T12:45:00.000Z",
        actualDistanceKm: 14.2,
        actualDurationSec: 1200,
        proof: {
          photos: [SAMPLE_PROOF_PHOTO],
        },
      },
      "req-proof-001",
    );

    expect(replayed).toMatchObject({
      taskId: assignment.taskId,
      status: "proof_pending",
    });
    expect(
      service
        .listDispatchTrace(booking.orderId)
        .filter((trace) => trace.eventType === "driver.proof_pending"),
    ).toHaveLength(1);
    expect(
      auditNotificationService.recordAuditLog.mock.calls.filter(
        ([input]) => input.actionName === "complete_trip",
      ),
    ).toHaveLength(0);
  });

  it("rejects tenant bookings for inactive service products from the registry", async () => {
    const { service } = createOwnedMobilityService({
      serviceProductOverrides: {
        serviceProductType: "credit_card_airport_transfer",
        displayName: "Airport transfer",
        timing: "reservation",
        active: false,
        defaultBillingMode: "fixed_fare",
        defaultProofRequirements: ["photo", "signoff"],
      },
    });

    expect(() =>
      service.createTenantBooking(
        {
          businessDispatchSubtype: "credit_card_airport_transfer",
          reservationWindowStart: defaultReservationWindowStart(),
          reservationWindowEnd: defaultReservationWindowEnd(),
          pickup: { address: "台中市西屯區台灣大道 1 號" },
          dropoff: { address: "桃園機場第一航廈" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          direction: "dropoff",
        },
        "tenant-demo-001",
      ),
    ).toThrowError(ApiRequestError);
  });

  it("rejects a public runtime-profile override on owned orders", () => {
    const { service } = createOwnedMobilityService();

    expect(() =>
      service.createPassengerOrder(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
        },
        null,
        undefined,
        "multi_taxi_direct",
      ),
    ).toThrowError(ApiRequestError);

    try {
      service.createPassengerOrder(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
        },
        null,
        undefined,
        "multi_taxi_direct",
      );
    } catch (error) {
      expect((error as ApiRequestError).getStatus()).toBe(403);
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "PUBLIC_RUNTIME_PROFILE_OVERRIDE_FORBIDDEN",
        },
      });
    }
  });

  it("rejects a public runtime-profile override on tenant bookings", () => {
    const { service } = createOwnedMobilityService();

    expect(() =>
      service.createTenantBooking(
        {
          businessDispatchSubtype: "credit_card_airport_transfer",
          reservationWindowStart: defaultReservationWindowStart(),
          reservationWindowEnd: defaultReservationWindowEnd(),
          pickup: { address: "台中市西屯區台灣大道 1 號" },
          dropoff: { address: "桃園機場第一航廈" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          direction: "dropoff",
        },
        "tenant-demo-001",
        null,
        undefined,
        "multi_taxi_direct",
      ),
    ).toThrowError(ApiRequestError);

    try {
      service.createTenantBooking(
        {
          businessDispatchSubtype: "credit_card_airport_transfer",
          reservationWindowStart: defaultReservationWindowStart(),
          reservationWindowEnd: defaultReservationWindowEnd(),
          pickup: { address: "台中市西屯區台灣大道 1 號" },
          dropoff: { address: "桃園機場第一航廈" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          direction: "dropoff",
        },
        "tenant-demo-001",
        null,
        undefined,
        "multi_taxi_direct",
      );
    } catch (error) {
      expect((error as ApiRequestError).getStatus()).toBe(403);
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "PUBLIC_RUNTIME_PROFILE_OVERRIDE_FORBIDDEN",
        },
      });
    }
  });

  it("creates on-demand and scheduled multi-taxi orders with canonical runtime context", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      serviceProductOverrides: {
        serviceProductType: "taxi_reservation",
        displayName: "Multi-taxi reservation",
        timing: "reservation",
        active: true,
        defaultBillingMode: "meter",
        defaultProofRequirements: [],
      },
    });
    const authorization = {
      authorizationId: "auth-mtx-001",
      operatorId: "operator-001",
      authorityCode: "TPE-MTX-001",
      businessPlanVersion: "2026.1",
      status: "approved" as const,
      serviceAreaCodes: ["TPE"],
      activeFareVersionId: "fare-001",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: "2027-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const onDemand = service.createMultiTaxiRide(
      {
        pickup: { address: "台北車站" },
        dropoff: { address: "松山機場" },
        passenger: { name: "測試乘客", phone: "0911222333" },
        requestedPickupAt: new Date().toISOString(),
        timingMode: "on_demand",
        paymentMethodTokenRef: "pm-token-001",
      },
      authorization,
    );
    const scheduled = service.createMultiTaxiRide(
      {
        pickup: { address: "台北車站" },
        dropoff: { address: "桃園機場" },
        passenger: { name: "預約乘客", phone: "0911000000" },
        requestedPickupAt: new Date(
          Date.now() + 24 * 60 * 60 * 1000,
        ).toISOString(),
        timingMode: "scheduled",
        paymentMethodTokenRef: null,
      },
      authorization,
    );

    expect(onDemand).toMatchObject({
      runtimeProfileCode: "multi_taxi_direct",
      serviceProductCode: "taxi_reservation",
      acquisitionMode: "platform_reserved",
      timingMode: "on_demand",
      dispatchSemantics: "realtime",
      operatingAuthorizationId: "auth-mtx-001",
      queueMode: "virtual_matching",
    });
    expect(scheduled).toMatchObject({
      timingMode: "scheduled",
      dispatchSemantics: "reservation",
      operatingAuthorizationId: "auth-mtx-001",
    });
  });

  it("denies client-supplied street-hail and other canonical context overrides on multi-taxi intake", () => {
    const { service } = createOwnedMobilityService({
      serviceProductOverrides: {
        serviceProductType: "taxi_reservation",
        displayName: "Multi-taxi reservation",
        timing: "reservation",
        active: true,
        defaultBillingMode: "meter",
        defaultProofRequirements: [],
      },
    });
    const authorization = {
      authorizationId: "auth-mtx-001",
      operatorId: "operator-001",
      authorityCode: "TPE-MTX-001",
      businessPlanVersion: "2026.1",
      status: "approved" as const,
      serviceAreaCodes: ["TPE"],
      activeFareVersionId: "fare-001",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: "2027-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    expect(() =>
      service.createMultiTaxiRide(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          requestedPickupAt: new Date().toISOString(),
          timingMode: "on_demand",
          paymentMethodTokenRef: null,
          acquisitionMode: "street_hail",
        } as never,
        authorization,
      ),
    ).toThrowError(ApiRequestError);

    try {
      service.createMultiTaxiRide(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          requestedPickupAt: new Date().toISOString(),
          timingMode: "on_demand",
          paymentMethodTokenRef: null,
          acquisitionMode: "street_hail",
        } as never,
        authorization,
      );
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "MULTI_TAXI_CANONICAL_CONTEXT_OVERRIDE_FORBIDDEN",
          details: { field: "acquisitionMode" },
        },
      });
    }
  });

  it("denies client-supplied physical-rank queue context on multi-taxi intake", () => {
    const { service } = createOwnedMobilityService({
      serviceProductOverrides: {
        serviceProductType: "taxi_reservation",
        displayName: "Multi-taxi reservation",
        timing: "reservation",
        active: true,
        defaultBillingMode: "meter",
        defaultProofRequirements: [],
      },
    });
    const authorization = {
      authorizationId: "auth-mtx-001",
      operatorId: "operator-001",
      authorityCode: "TPE-MTX-001",
      businessPlanVersion: "2026.1",
      status: "approved" as const,
      serviceAreaCodes: ["TPE"],
      activeFareVersionId: "fare-001",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: "2027-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    expect(() =>
      service.createMultiTaxiRide(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          requestedPickupAt: new Date().toISOString(),
          timingMode: "on_demand",
          paymentMethodTokenRef: null,
          queueMode: "physical_rank",
        } as never,
        authorization,
      ),
    ).toThrowError(ApiRequestError);

    try {
      service.createMultiTaxiRide(
        {
          pickup: { address: "台北車站" },
          dropoff: { address: "松山機場" },
          passenger: { name: "測試乘客", phone: "0911222333" },
          requestedPickupAt: new Date().toISOString(),
          timingMode: "on_demand",
          paymentMethodTokenRef: null,
          queueMode: "physical_rank",
        } as never,
        authorization,
      );
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "MULTI_TAXI_CANONICAL_CONTEXT_OVERRIDE_FORBIDDEN",
          details: { field: "queueMode" },
        },
      });
    }
  });

  it("allows only virtual matching for multi-taxi queue entries", async () => {
    const { service } = createOwnedMobilityService();
    const authorization = {
      authorizationId: "auth-mtx-001",
      operatorId: "operator-001",
      authorityCode: "TPE-MTX-001",
      businessPlanVersion: "2026.1",
      status: "approved" as const,
      serviceAreaCodes: ["TPE"],
      activeFareVersionId: "fare-001",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: "2027-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const virtualEntry = await service.queueCheckInMultiTaxi(
      {
        vehicleId: "veh-demo-001",
        siteId: "virtual-tpe",
        queueMode: "virtual_matching",
      },
      authorization,
    );
    expect(virtualEntry).toMatchObject({
      runtimeProfileCode: "multi_taxi_direct",
      queueMode: "virtual_matching",
      operatingAuthorizationId: "auth-mtx-001",
    });

    await expect(
      Promise.resolve().then(() =>
        service.queueCheckInMultiTaxi(
          {
            vehicleId: "veh-demo-001",
            siteId: "taxi-stand-tpe",
            queueMode: "taxi_stand",
          },
          authorization,
        ),
      ),
    ).rejects.toThrowError(ApiRequestError);
  });

  it("enforces MTX-QUEUE-001 queue semantics and independent ordinary_taxi configuration", async () => {
    const { service } = createOwnedMobilityService();
    const authorization = {
      authorizationId: "auth-mtx-002",
      operatorId: "operator-001",
      authorityCode: "TPE-MTX-001",
      businessPlanVersion: "2026.1",
      status: "approved" as const,
      serviceAreaCodes: ["TPE"],
      activeFareVersionId: "fare-001",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: "2027-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    // 1. multi_taxi_direct + virtual_matching passes
    const virtualCheckIn = await service.queueCheckInMultiTaxi(
      {
        vehicleId: "veh-demo-001",
        siteId: "virtual-site-01",
        queueMode: "virtual_matching",
      },
      authorization,
    );
    expect(virtualCheckIn.queueMode).toBe("virtual_matching");

    // 2. multi_taxi_direct + physical_rank denied
    await expect(
      Promise.resolve().then(() =>
        service.queueCheckInMultiTaxi(
          {
            vehicleId: "veh-demo-001",
            siteId: "rank-site-01",
            queueMode: "physical_rank",
          },
          authorization,
        ),
      ),
    ).rejects.toThrowError(ApiRequestError);

    // 3. multi_taxi_direct + taxi_stand denied
    await expect(
      Promise.resolve().then(() =>
        service.queueCheckInMultiTaxi(
          {
            vehicleId: "veh-demo-001",
            siteId: "stand-site-01",
            queueMode: "taxi_stand",
          },
          authorization,
        ),
      ),
    ).rejects.toThrowError(ApiRequestError);

    // Cannot loosen multi_taxi_direct policy via setProfileQueuePolicy
    expect(() =>
      service.setProfileQueuePolicy("multi_taxi_direct", [
        "virtual_matching",
        "physical_rank",
      ]),
    ).toThrowError(ApiRequestError);

    // 4. ordinary_taxi policy is independently configurable
    expect(service.getProfileQueuePolicy("ordinary_taxi")).toEqual([
      "virtual_matching",
      "physical_rank",
      "taxi_stand",
    ]);

    // Check-in ordinary_taxi under virtual_matching before policy change
    const priorVirtualCheckIn = await service.queueCheckIn({
      vehicleId: "veh-demo-002",
      siteId: "virtual-site-02",
      queueMode: "virtual_matching",
    });
    expect(priorVirtualCheckIn.status).toBe("checked_in");

    // Reconfigure ordinary_taxi to disallow virtual_matching
    service.setProfileQueuePolicy("ordinary_taxi", [
      "physical_rank",
      "taxi_stand",
    ]);
    expect(service.getProfileQueuePolicy("ordinary_taxi")).toEqual([
      "physical_rank",
      "taxi_stand",
    ]);

    // New check-in for ordinary_taxi with virtual_matching should now be denied
    await expect(
      Promise.resolve().then(() =>
        service.queueCheckIn({
          vehicleId: "veh-demo-001",
          siteId: "virtual-site-01",
          queueMode: "virtual_matching",
        }),
      ),
    ).rejects.toThrowError(ApiRequestError);

    // Existing entry checked in under virtual_matching can still check out successfully
    const virtualCheckOut = await service.queueCheckOut({
      vehicleId: "veh-demo-002",
      siteId: "virtual-site-02",
      queueMode: "virtual_matching",
    });
    expect(virtualCheckOut.status).toBe("checked_out");

    // Check-in for ordinary_taxi with physical_rank should still work
    const ordinaryCheckIn = await service.queueCheckIn({
      vehicleId: "veh-demo-001",
      siteId: "rank-site-01",
      queueMode: "physical_rank",
    });
    expect(ordinaryCheckIn.queueMode).toBe("physical_rank");
  });

  it("builds a P-5 disclosure snapshot as part of multi-taxi assignment", () => {
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "drv-demo-001",
          vehicleId: "veh-demo-001",
          etaMinutes: 4,
          operatingArea: "TPE",
          serviceBuckets: ["standard_taxi"],
        },
      ],
      serviceProductOverrides: {
        serviceProductType: "taxi_reservation",
        displayName: "Multi-taxi reservation",
        timing: "reservation",
        active: true,
        defaultBillingMode: "meter",
        defaultProofRequirements: [],
      },
      vehicleDisclosureProfile: {
        vehicleId: "veh-demo-001",
        make: "Toyota",
        model: "Sienta",
        modelYear: 2024,
        doorCount: 5,
        color: "Silver",
        status: "complete",
        missingFieldCodes: [],
        version: 2,
      },
      driverRegistrationCredential: {
        driverId: "drv-demo-001",
        effectiveUntil: "2027-01-01",
        status: "verified_active",
        maskedDisplay: "RE***01",
        version: 3,
      },
    });
    const authorization = {
      authorizationId: "auth-mtx-001",
      operatorId: "operator-001",
      authorityCode: "TPE-MTX-001",
      businessPlanVersion: "2026.1",
      status: "approved" as const,
      serviceAreaCodes: ["TPE"],
      activeFareVersionId: "fare-001",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: "2027-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const order = service.createMultiTaxiRide(
      {
        pickup: { address: "台北車站", lat: 25.0478, lng: 121.517 },
        dropoff: { address: "松山機場", lat: 25.0697, lng: 121.5525 },
        passenger: {
          passengerId: "passenger-001",
          name: "測試乘客",
          phone: "0911222333",
        },
        requestedPickupAt: new Date().toISOString(),
        timingMode: "on_demand",
        paymentMethodTokenRef: null,
      },
      authorization,
    );
    const dispatch = service.dispatchOrder(order.orderId, { mode: "auto" });
    const assignment = service.assignDispatch({
      dispatchJobId: dispatch.dispatchJobId,
      vehicleId: "veh-demo-001",
      driverId: "drv-demo-001",
    });
    const snapshot = service.getPassengerAssignmentDisclosure(order.orderId);

    expect(snapshot).toMatchObject({
      assignmentId: assignment.assignmentId,
      assignmentVersion: 1,
      vehicle: { plateNo: "TAXI-001", doorCount: 5 },
      driver: {
        registrationMaskedDisplay: "RE***01",
        registrationStatus: "verified_active",
      },
      rating: { displayState: "new_driver" },
    });
  });

  describe("P-5 driver public registration credential expiry day semantics (DEV-FIX-E1E314F04DAFC8BC)", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const multiTaxiServiceProduct = {
      serviceProductType: "taxi_reservation",
      displayName: "Multi-taxi reservation",
      timing: "reservation",
      active: true,
      defaultBillingMode: "meter",
      defaultProofRequirements: [],
    };

    const multiTaxiAuthorization = {
      authorizationId: "auth-mtx-expiry-001",
      operatorId: "operator-001",
      authorityCode: "TPE-MTX-001",
      businessPlanVersion: "2026.1",
      status: "approved" as const,
      serviceAreaCodes: ["TPE"],
      activeFareVersionId: "fare-001",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: "2027-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    function vehicleDisclosure(vehicleId: string) {
      return {
        vehicleId,
        make: "Toyota",
        model: "Sienta",
        modelYear: 2024,
        doorCount: 5,
        color: "Silver",
        status: "complete",
        missingFieldCodes: [],
        version: 2,
      };
    }

    function createScenario(options: {
      now: string;
      credential: Record<string, unknown> | null;
    }) {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(options.now));
      const { service, regulatoryRegistryService } = createOwnedMobilityService(
        {
          candidates: [
            {
              driverId: "drv-demo-001",
              vehicleId: "veh-demo-001",
              etaMinutes: 4,
              operatingArea: "TPE",
              serviceBuckets: ["standard_taxi"],
            },
          ],
          serviceProductOverrides: multiTaxiServiceProduct,
          vehicleDisclosureProfile: vehicleDisclosure("veh-demo-001"),
          driverRegistrationCredential: options.credential,
        },
      );
      const order = service.createMultiTaxiRide(
        {
          pickup: { address: "台北車站", lat: 25.0478, lng: 121.517 },
          dropoff: { address: "松山機場", lat: 25.0697, lng: 121.5525 },
          passenger: {
            passengerId: "passenger-expiry-001",
            name: "測試乘客",
            phone: "0911222333",
          },
          requestedPickupAt: new Date().toISOString(),
          timingMode: "on_demand",
          paymentMethodTokenRef: null,
        },
        multiTaxiAuthorization,
      );
      const dispatch = service.dispatchOrder(order.orderId, { mode: "auto" });
      return { service, order, dispatch, regulatoryRegistryService };
    }

    function expectRegistrationNotActive(
      action: () => unknown,
      expectedDetails?: Record<string, unknown>,
    ) {
      let caught: unknown;
      try {
        action();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ApiRequestError);
      const apiError = caught as ApiRequestError;
      expect(apiError.getStatus()).toBe(409);
      expect(apiError.getResponse()).toMatchObject({
        error: {
          code: "P5_DRIVER_REGISTRATION_NOT_ACTIVE",
          ...(expectedDetails ? { details: expectedDetails } : {}),
        },
      });
    }

    it.each([
      ["expiry day start", "2026-04-29T00:00:00.000Z"],
      ["expiry day end", "2026-04-29T23:59:59.999Z"],
    ])(
      "allows assignment for date-only effectiveUntil at %s and preserves the raw value",
      (_label, now) => {
        const { service, order, dispatch } = createScenario({
          now,
          credential: {
            driverId: "drv-demo-001",
            effectiveUntil: "2026-04-29",
            status: "verified_active",
            maskedDisplay: "RE***01",
            version: 3,
          },
        });

        const assignment = service.assignDispatch({
          dispatchJobId: dispatch.dispatchJobId,
          vehicleId: "veh-demo-001",
          driverId: "drv-demo-001",
        });
        const snapshot = service.getPassengerAssignmentDisclosure(
          order.orderId,
        );

        expect(snapshot).toMatchObject({
          assignmentId: assignment.assignmentId,
          driver: {
            driverId: "drv-demo-001",
            registrationStatus: "verified_active",
            registrationEffectiveUntil: "2026-04-29",
          },
        });
      },
    );

    it("rejects assignment for date-only effectiveUntil at next UTC day start", () => {
      const { service, dispatch } = createScenario({
        now: "2026-04-30T00:00:00.000Z",
        credential: {
          driverId: "drv-demo-001",
          effectiveUntil: "2026-04-29",
          status: "verified_active",
          maskedDisplay: "RE***01",
          version: 3,
        },
      });

      expectRegistrationNotActive(
        () =>
          service.assignDispatch({
            dispatchJobId: dispatch.dispatchJobId,
            vehicleId: "veh-demo-001",
            driverId: "drv-demo-001",
          }),
        { driverId: "drv-demo-001", status: "verified_active" },
      );
    });

    it("allows timestamped effectiveUntil one millisecond before expiry and preserves the raw value", () => {
      const { service, order, dispatch } = createScenario({
        now: "2026-04-29T11:59:59.999Z",
        credential: {
          driverId: "drv-demo-001",
          effectiveUntil: "2026-04-29T12:00:00.000Z",
          status: "verified_active",
          maskedDisplay: "RE***01",
          version: 3,
        },
      });

      const assignment = service.assignDispatch({
        dispatchJobId: dispatch.dispatchJobId,
        vehicleId: "veh-demo-001",
        driverId: "drv-demo-001",
      });
      const snapshot = service.getPassengerAssignmentDisclosure(order.orderId);

      expect(snapshot).toMatchObject({
        assignmentId: assignment.assignmentId,
        driver: {
          registrationStatus: "verified_active",
          registrationEffectiveUntil: "2026-04-29T12:00:00.000Z",
        },
      });
    });

    it("rejects timestamped effectiveUntil at the exact expiry instant", () => {
      const { service, dispatch } = createScenario({
        now: "2026-04-29T12:00:00.000Z",
        credential: {
          driverId: "drv-demo-001",
          effectiveUntil: "2026-04-29T12:00:00.000Z",
          status: "verified_active",
          maskedDisplay: "RE***01",
          version: 3,
        },
      });

      expectRegistrationNotActive(() =>
        service.assignDispatch({
          dispatchJobId: dispatch.dispatchJobId,
          vehicleId: "veh-demo-001",
          driverId: "drv-demo-001",
        }),
      );
    });

    it("rejects assignment when the driver registration credential is missing", () => {
      const { service, dispatch } = createScenario({
        now: "2026-04-29T12:00:00.000Z",
        credential: null,
      });

      expectRegistrationNotActive(
        () =>
          service.assignDispatch({
            dispatchJobId: dispatch.dispatchJobId,
            vehicleId: "veh-demo-001",
            driverId: "drv-demo-001",
          }),
        { driverId: "drv-demo-001", status: "missing" },
      );
    });

    it.each([
      ["null", null],
      ["undefined", undefined],
      ["empty string", ""],
      ["non-date string", "not-a-date"],
      ["invalid calendar date", "2026-99-99"],
    ])(
      "rejects assignment when effectiveUntil is %s",
      (_label, effectiveUntil) => {
        const { service, dispatch } = createScenario({
          now: "2026-04-29T12:00:00.000Z",
          credential: {
            driverId: "drv-demo-001",
            effectiveUntil,
            status: "verified_active",
            maskedDisplay: "RE***01",
            version: 3,
          },
        });

        expectRegistrationNotActive(() =>
          service.assignDispatch({
            dispatchJobId: dispatch.dispatchJobId,
            vehicleId: "veh-demo-001",
            driverId: "drv-demo-001",
          }),
        );
      },
    );

    it.each(["expired", "pending_verification", "suspended"])(
      "rejects assignment when credential status is %s even if effectiveUntil is in the future",
      (status) => {
        const { service, dispatch } = createScenario({
          now: "2026-04-29T12:00:00.000Z",
          credential: {
            driverId: "drv-demo-001",
            effectiveUntil: "2027-01-01",
            status,
            maskedDisplay: "RE***01",
            version: 3,
          },
        });

        expectRegistrationNotActive(
          () =>
            service.assignDispatch({
              dispatchJobId: dispatch.dispatchJobId,
              vehicleId: "veh-demo-001",
              driverId: "drv-demo-001",
            }),
          { driverId: "drv-demo-001", status },
        );
      },
    );

    it("enforces the same expiry-day and invalid-date check on reassignDispatch", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
      const credentialByDriver: Record<string, Record<string, unknown>> = {
        "drv-demo-001": {
          driverId: "drv-demo-001",
          effectiveUntil: "2027-01-01",
          status: "verified_active",
          maskedDisplay: "RE***01",
          version: 3,
        },
        "drv-demo-002": {
          driverId: "drv-demo-002",
          effectiveUntil: "2026-04-29",
          status: "verified_active",
          maskedDisplay: "RE***02",
          version: 4,
        },
        "drv-demo-003": {
          driverId: "drv-demo-003",
          effectiveUntil: "not-a-date",
          status: "verified_active",
          maskedDisplay: "RE***03",
          version: 5,
        },
      };
      const { service, regulatoryRegistryService } = createOwnedMobilityService(
        {
          candidates: [
            {
              driverId: "drv-demo-001",
              vehicleId: "veh-demo-001",
              etaMinutes: 4,
              operatingArea: "TPE",
              serviceBuckets: ["standard_taxi"],
            },
            {
              driverId: "drv-demo-002",
              vehicleId: "veh-demo-002",
              etaMinutes: 5,
              operatingArea: "TPE",
              serviceBuckets: ["standard_taxi"],
            },
            {
              driverId: "drv-demo-003",
              vehicleId: "veh-demo-003",
              etaMinutes: 6,
              operatingArea: "TPE",
              serviceBuckets: ["standard_taxi"],
            },
          ],
          vehicleLicenseTypes: {
            "veh-demo-001": "taxi",
            "veh-demo-002": "taxi",
            "veh-demo-003": "taxi",
          },
          serviceProductOverrides: multiTaxiServiceProduct,
        },
      );
      regulatoryRegistryService.listVehicles.mockReturnValue([
        {
          vehicleId: "veh-demo-001",
          plateNo: "TAXI-001",
          operatingArea: "TPE",
        },
        {
          vehicleId: "veh-demo-002",
          plateNo: "TAXI-002",
          operatingArea: "TPE",
        },
        {
          vehicleId: "veh-demo-003",
          plateNo: "TAXI-003",
          operatingArea: "TPE",
        },
      ]);
      regulatoryRegistryService.listDrivers.mockReturnValue([
        { driverId: "drv-demo-001", name: "Driver One" },
        { driverId: "drv-demo-002", name: "Driver Two" },
        { driverId: "drv-demo-003", name: "Driver Three" },
      ]);
      (
        regulatoryRegistryService.getVehiclePassengerDisclosureProfile as ReturnType<
          typeof vi.fn
        >
      ).mockImplementation((vehicleId: string) => vehicleDisclosure(vehicleId));
      (
        regulatoryRegistryService.getDriverPublicRegistrationCredential as ReturnType<
          typeof vi.fn
        >
      ).mockImplementation(
        (driverId: string) => credentialByDriver[driverId] ?? null,
      );

      const order = service.createMultiTaxiRide(
        {
          pickup: { address: "台北車站", lat: 25.0478, lng: 121.517 },
          dropoff: { address: "松山機場", lat: 25.0697, lng: 121.5525 },
          passenger: {
            passengerId: "passenger-expiry-reassign-001",
            name: "測試乘客",
            phone: "0911222333",
          },
          requestedPickupAt: new Date().toISOString(),
          timingMode: "on_demand",
          paymentMethodTokenRef: null,
        },
        multiTaxiAuthorization,
      );
      const dispatch = service.dispatchOrder(order.orderId, { mode: "auto" });
      service.assignDispatch({
        dispatchJobId: dispatch.dispatchJobId,
        vehicleId: "veh-demo-001",
        driverId: "drv-demo-001",
      });

      vi.setSystemTime(new Date("2026-04-29T23:59:59.999Z"));
      expectRegistrationNotActive(() =>
        service.reassignDispatch({
          dispatchJobId: dispatch.dispatchJobId,
          vehicleId: "veh-demo-003",
          driverId: "drv-demo-003",
          reasonCode: "operator_reassign",
        }),
      );

      const reassigned = service.reassignDispatch({
        dispatchJobId: dispatch.dispatchJobId,
        vehicleId: "veh-demo-002",
        driverId: "drv-demo-002",
        reasonCode: "operator_reassign",
      });
      expect(
        service.getPassengerAssignmentDisclosure(order.orderId),
      ).toMatchObject({
        assignmentId: reassigned.assignmentId,
        assignmentVersion: 2,
        driver: {
          driverId: "drv-demo-002",
          registrationStatus: "verified_active",
          registrationEffectiveUntil: "2026-04-29",
        },
      });

      vi.setSystemTime(new Date("2026-04-30T00:00:00.000Z"));
      expectRegistrationNotActive(() =>
        service.reassignDispatch({
          dispatchJobId: dispatch.dispatchJobId,
          vehicleId: "veh-demo-002",
          driverId: "drv-demo-002",
          reasonCode: "operator_reassign",
        }),
      );
    });
  });

  it("persists one route_unresolved anomaly before failing assignment closed", async () => {
    const databaseService = {
      isEnabled: vi.fn(() => true),
      query: vi.fn(async () => ({ rows: [] })),
    };
    const fareAnomalyService =
      await createFareAnomalyAuthority(databaseService);
    const recordSpy = vi.spyOn(fareAnomalyService, "recordQuoteAnomaly");
    const service = createMultiTaxiFareProducerService(fareAnomalyService);
    const order = await createFareProducerOrder(service, {
      resolvedRoute: false,
    });
    const dispatch = service.dispatchOrder(order.orderId, { mode: "auto" });

    await expect(
      service.assignDispatch({
        dispatchJobId: dispatch.dispatchJobId,
        vehicleId: "veh-demo-001",
        driverId: "drv-demo-001",
      }),
    ).rejects.toMatchObject({
      status: HttpStatus.CONFLICT,
    });

    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(recordSpy).toHaveBeenCalledWith({
      reason: "route_unresolved",
      snapshot: expect.objectContaining({
        orderId: order.orderId,
        passengerConfirmedAt: null,
      }),
    });
    const insertCall = databaseService.query.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO ops.fare_quote_anomalies"),
    );
    expect(insertCall).toBeDefined();
    expect(insertCall?.[1]).toEqual(
      expect.arrayContaining([order.orderId, "route_unresolved"]),
    );
    const persistedRecord = JSON.parse(String(insertCall?.[1]?.[6]));
    expect(persistedRecord.snapshot).toMatchObject({
      pickup: { lat: null, lng: null, resolvedAt: null },
      dropoff: { lat: null, lng: null, resolvedAt: null },
      passengerConfirmedAt: null,
    });
    expect(fareAnomalyService.list()[0]?.snapshot).toMatchObject({
      pickup: { lat: null, lng: null, resolvedAt: null },
      dropoff: { lat: null, lng: null, resolvedAt: null },
    });
  });

  it("records fare_policy_missing instead of inventing a fallback policy", async () => {
    const fareAnomalyService = await createFareAnomalyAuthority();
    const recordSpy = vi.spyOn(fareAnomalyService, "recordQuoteAnomaly");
    const service = createMultiTaxiFareProducerService(fareAnomalyService);
    const order = await createFareProducerOrder(service, {
      activeFareVersionId: " ",
    });
    const dispatch = service.dispatchOrder(order.orderId, { mode: "auto" });

    await expect(
      service.assignDispatch({
        dispatchJobId: dispatch.dispatchJobId,
        vehicleId: "veh-demo-001",
        driverId: "drv-demo-001",
      }),
    ).rejects.toThrowError(ApiRequestError);

    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(fareAnomalyService.list()).toEqual([
      expect.objectContaining({
        reason: "fare_policy_missing",
        snapshot: expect.objectContaining({
          orderId: order.orderId,
          farePolicyVersion: "",
          passengerConfirmedAt: null,
        }),
      }),
    ]);
  });

  it("resolves prior order anomalies after a valid route and fare snapshot", async () => {
    const fareAnomalyService = await createFareAnomalyAuthority();
    const resolveSpy = vi.spyOn(fareAnomalyService, "resolveOrderAnomalies");
    const service = createMultiTaxiFareProducerService(fareAnomalyService);
    const order = await createFareProducerOrder(service);
    await fareAnomalyService.recordQuoteAnomaly({
      reason: "route_unresolved",
      snapshot: {
        routeSnapshotId: "route-prior-001",
        quoteSnapshotId: "quote-prior-001",
        orderId: order.orderId,
        pickup: {
          address: "台北車站",
          lat: 25.0478,
          lng: 121.517,
          coordinateSource: "legacy_text",
          geocodeConfidence: "unknown",
          resolvedAt: "2026-07-24T08:00:00.000Z",
        },
        dropoff: {
          address: "松山機場",
          lat: 25.0697,
          lng: 121.5525,
          coordinateSource: "legacy_text",
          geocodeConfidence: "unknown",
          resolvedAt: "2026-07-24T08:00:00.000Z",
        },
        estimatedDistanceMeters: null,
        estimatedDurationSeconds: null,
        encodedPolyline: null,
        chargingMode: "meter_estimate",
        estimatedFareMinor: null,
        payableFareMinor: null,
        currency: "NTD",
        farePolicyId: "auth-mtx-fare-producer-001",
        farePolicyVersion: "fare-2026-001",
        fareChangeRuleId: "multi_taxi_passenger_confirmation",
        fareChangeRuleVersion: "1",
        fareChangeRuleDisplayText:
          "Fare changes require passenger disclosure and confirmation.",
        passengerConfirmedAt: null,
        generatedAt: "2026-07-24T08:00:00.000Z",
      },
    });
    const dispatch = service.dispatchOrder(order.orderId, { mode: "auto" });

    const assignment = await service.assignDispatch({
      dispatchJobId: dispatch.dispatchJobId,
      vehicleId: "veh-demo-001",
      driverId: "drv-demo-001",
    });

    expect(assignment.status).toBe("assigned");
    expect(resolveSpy).toHaveBeenCalledWith(order.orderId, expect.any(String));
    expect(fareAnomalyService.list()).toHaveLength(0);
  });

  it("does not report a committed assignment as failed when anomaly cleanup is unavailable", async () => {
    const fareAnomalyService = await createFareAnomalyAuthority();
    vi.spyOn(fareAnomalyService, "resolveOrderAnomalies").mockRejectedValueOnce(
      new Error("fare anomaly store unavailable"),
    );
    const service = createMultiTaxiFareProducerService(fareAnomalyService);
    const order = await createFareProducerOrder(service);
    const dispatch = service.dispatchOrder(order.orderId, { mode: "auto" });

    await expect(
      service.assignDispatch({
        dispatchJobId: dispatch.dispatchJobId,
        vehicleId: "veh-demo-001",
        driverId: "drv-demo-001",
      }),
    ).resolves.toMatchObject({
      status: "assigned",
    });
    expect(service.getOrder(order.orderId).status).toBe("assigned");
  });
});

describe("Queue-entry policy and dispatch semantics contracts", () => {
  it("maps all owned order sources to a dispatch semantics", () => {
    const sources = [
      "app",
      "web",
      "phone",
      "portal",
      "api",
      "concierge",
    ] as const;
    for (const source of sources) {
      expect(ORDER_SOURCE_DISPATCH_SEMANTICS_MAP[source]).toBeDefined();
    }
  });

  it("defines queue-entry policy for every dispatch semantics", () => {
    const semantics = [
      "realtime",
      "reservation",
      "queue",
      "forwarder_broadcast",
    ] as const;
    for (const sem of semantics) {
      const policy = QUEUE_ENTRY_POLICY_MAP[sem];
      expect(policy).toBeDefined();
      expect(typeof policy.allowsQueueEntry).toBe("boolean");
      expect(typeof policy.requiresSiteCheckIn).toBe("boolean");
      expect(typeof policy.requiresVehicleDispatchable).toBe("boolean");
    }
  });

  it("does not allow queue entry for reservation or forwarder_broadcast semantics", () => {
    expect(QUEUE_ENTRY_POLICY_MAP.reservation.allowsQueueEntry).toBe(false);
    expect(QUEUE_ENTRY_POLICY_MAP.forwarder_broadcast.allowsQueueEntry).toBe(
      false,
    );
  });

  it("allows queue entry for realtime and queue semantics", () => {
    expect(QUEUE_ENTRY_POLICY_MAP.realtime.allowsQueueEntry).toBe(true);
    expect(QUEUE_ENTRY_POLICY_MAP.queue.allowsQueueEntry).toBe(true);
  });

  it("defines valid reservation hold transitions for all states", () => {
    const statuses = [
      "none",
      "requested",
      "released",
      "redispatch_queue",
      "exception_hold",
    ] as const;
    for (const status of statuses) {
      expect(RESERVATION_HOLD_VALID_TRANSITIONS[status]).toBeDefined();
      expect(Array.isArray(RESERVATION_HOLD_VALID_TRANSITIONS[status])).toBe(
        true,
      );
    }
  });

  it("takes a released hold back only for the two no-supply outcomes", () => {
    expect(RESERVATION_HOLD_VALID_TRANSITIONS.released).toEqual([
      "redispatch_queue",
      "exception_hold",
    ]);
  });

  it("defines all exception hold reason codes", () => {
    expect(EXCEPTION_HOLD_REASON_CODES).toContain("no_eligible_supply");
    expect(EXCEPTION_HOLD_REASON_CODES).toContain(
      "confirmation_window_expired",
    );
    expect(EXCEPTION_HOLD_REASON_CODES).toContain("driver_rejected_in_window");
    expect(EXCEPTION_HOLD_REASON_CODES).toContain("manual_escalation");
  });
});

describe("ORX-DP-002: reassign / redispatch / timeout / no-supply workflow", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("moves realtime order to delayed_queue on first no-supply dispatch failure", () => {
    const { service } = createOwnedMobilityService({ candidates: [] });

    const order = service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Test", phone: "0912345678" },
    });

    const dispatchResult = service.dispatchOrder(order.orderId, {
      mode: "auto",
    });

    const updatedOrder = service.getOrder(order.orderId);
    expect(updatedOrder.status).toBe("delayed_queue");
    expect(updatedOrder.queueFamily).toBe("delayed_retry_queue");
    expect(updatedOrder.queueEntryReason).toBe("no_supply_delayed_retry");
    expect(updatedOrder.dispatchAttemptCount).toBe(1);
    expect(updatedOrder.lastDispatchFailureReason).toBe("no_eligible_supply");
    expect(updatedOrder.noSupplyEscalation).not.toBeNull();
    expect(updatedOrder.noSupplyEscalation!.escalationAction).toBe(
      "move_to_delayed_queue",
    );
    expect(dispatchResult.status).toBe("no_supply");
  });

  it("escalates to ops on second no-supply dispatch failure", () => {
    const { service } = createOwnedMobilityService({ candidates: [] });

    const order = service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Test", phone: "0912345678" },
    });

    // First dispatch → delayed_queue
    service.dispatchOrder(order.orderId, { mode: "auto" });
    let updatedOrder = service.getOrder(order.orderId);
    expect(updatedOrder.status).toBe("delayed_queue");

    // Resolve and retry
    service.resolveNoSupplyOrder(order.orderId, "retry_dispatch");
    updatedOrder = service.getOrder(order.orderId);
    // Second dispatch → no_supply with escalation to ops
    expect(updatedOrder.status).toBe("no_supply");
    expect(updatedOrder.queueFamily).toBe("manual_review_queue");
    expect(updatedOrder.queueEntryReason).toBe("no_supply_escalated_to_ops");
    expect(updatedOrder.noSupplyEscalation!.escalationAction).toBe(
      "escalate_to_ops",
    );
  });

  it("resolves no-supply order by cancelling with notification", () => {
    const { service } = createOwnedMobilityService({ candidates: [] });

    const order = service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Test", phone: "0912345678" },
    });

    service.dispatchOrder(order.orderId, { mode: "auto" });
    service.resolveNoSupplyOrder(
      order.orderId,
      "cancel_with_notification",
      "operator-1",
    );

    const updatedOrder = service.getOrder(order.orderId);
    expect(updatedOrder.status).toBe("cancelled");
    expect(updatedOrder.cancelReason).toBe("no_supply_cancelled");
    expect(updatedOrder.noSupplyEscalation!.resolvedAt).not.toBeNull();
  });

  it("handles dispatch timeout and places order in redispatch priority queue", async () => {
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-1",
          vehicleId: "vehicle-1",
          etaMinutes: 5,
          operatingArea: "taipei",
          serviceBuckets: ["standard_taxi"],
        },
      ],
    });

    const order = service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Test", phone: "0912345678" },
    });

    service.dispatchOrder(order.orderId, { mode: "auto" });

    // No assignment has been made yet at this point (only `dispatchOrder`,
    // not `assignDispatch`, has run), so this is a matching-stage timeout --
    // `acceptance_timeout` now requires a `targetAssignmentId` (SD §7.6) and
    // there is no assignment yet for this test to name.
    const timeoutResult = await service.handleDispatchTimeout(
      order.orderId,
      "matching_timeout",
    );

    expect(timeoutResult.status).toBe("dispatch_timeout");
    expect(timeoutResult.timeoutReasonCode).toBe("matching_timeout");

    const updatedOrder = service.getOrder(order.orderId);
    expect(updatedOrder.status).toBe("dispatch_timeout");
    expect(updatedOrder.queueFamily).toBe("redispatch_priority_queue");
    expect(updatedOrder.queueEntryReason).toBe("dispatch_timeout_retry");
    expect(updatedOrder.dispatchTimeout).not.toBeNull();
    expect(updatedOrder.dispatchTimeout!.timeoutReasonCode).toBe(
      "matching_timeout",
    );
    expect(updatedOrder.dispatchAttemptCount).toBe(1);
  });

  it("preserves reason code and note through redispatch with operator context", () => {
    const { service, auditNotificationService } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-1",
          vehicleId: "vehicle-1",
          etaMinutes: 5,
          operatingArea: "taipei",
          serviceBuckets: ["standard_taxi"],
        },
      ],
    });

    const order = service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Test", phone: "0912345678" },
    });

    service.dispatchOrder(order.orderId, { mode: "auto" });

    service.redispatchOrder(order.orderId, {
      reasonCode: "customer_request",
      reasonNote: "Customer changed pickup location",
      operatorId: "ops-user-42",
      escalationTarget: "ops_supervisor",
    });

    const updatedOrder = service.getOrder(order.orderId);
    expect(updatedOrder.lastDispatchFailureReason).toBe("customer_request");
    expect(updatedOrder.dispatchAttemptCount).toBe(1);

    const traceItems = service.listDispatchTrace(order.orderId);
    const redispatchTrace = traceItems.find(
      (item) => item.eventType === "dispatch.redispatch_required",
    );
    expect(redispatchTrace).toBeDefined();
    expect(redispatchTrace!.details).toMatchObject({
      reasonCode: "customer_request",
      reasonNote: "Customer changed pickup location",
      operatorId: "ops-user-42",
      escalationTarget: "ops_supervisor",
    });

    const auditCalls = auditNotificationService.recordAuditLog.mock.calls;
    const redispatchAudit = auditCalls.find(
      ([log]) => log.actionName === "redispatch_order",
    );
    expect(redispatchAudit).toBeDefined();
    expect(redispatchAudit![0].actorId).toBe("ops-user-42");
    expect(redispatchAudit![0].actorType).toBe("ops_user");
    expect(redispatchAudit![0].newValuesSummary).toMatchObject({
      reasonCode: "customer_request",
      reasonNote: "Customer changed pickup location",
      escalationTarget: "ops_supervisor",
    });
  });

  it("rejects redispatch while an order remains in exception hold", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-29T12:00:00.000Z"));
    const { service } = createOwnedMobilityService({
      candidates: [],
    });

    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        reservationWindowStart: "2026-04-29T12:20:00.000Z",
        reservationWindowEnd: "2026-04-29T13:00:00.000Z",
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Rider One", phone: "0912000000" },
      },
      "tenant-demo-001",
    );

    service.dispatchOrder(booking.orderId, { mode: "auto" });

    expect(() =>
      service.redispatchOrder(booking.orderId, {
        reasonCode: "operator_redispatch",
      }),
    ).toThrowError(ApiRequestError);

    try {
      service.redispatchOrder(booking.orderId, {
        reasonCode: "operator_redispatch",
      });
    } catch (error) {
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "EXCEPTION_HOLD_REQUIRES_RESOLUTION",
        },
      });
    }

    const order = service.getOrder(booking.orderId);
    expect(order.status).toBe("exception_hold");
    expect(order.reservationHoldStatus).toBe("exception_hold");
  });

  it("rejects resolveNoSupplyOrder when order is not in no_supply or delayed_queue state", () => {
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-1",
          vehicleId: "vehicle-1",
          etaMinutes: 5,
          operatingArea: "taipei",
          serviceBuckets: ["standard_taxi"],
        },
      ],
    });

    const order = service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Test", phone: "0912345678" },
    });

    expect(() =>
      service.resolveNoSupplyOrder(order.orderId, "retry_dispatch"),
    ).toThrowError(ApiRequestError);
  });

  it("tracks dispatch attempt count through multiple reject-redispatch cycles", () => {
    const { service } = createOwnedMobilityService({
      candidates: [
        {
          driverId: "driver-1",
          vehicleId: "vehicle-1",
          etaMinutes: 5,
          operatingArea: "taipei",
          serviceBuckets: ["standard_taxi"],
        },
      ],
    });

    const order = service.createPassengerOrder({
      pickup: { address: "Taipei Main Station" },
      dropoff: { address: "Taipei 101" },
      passenger: { name: "Test", phone: "0912345678" },
    });

    const dispatchResult = service.dispatchOrder(order.orderId, {
      mode: "auto",
    });
    const jobs = service.listDispatchJobs();
    const job = jobs.find(
      (j) => j.dispatchJobId === dispatchResult.dispatchJobId,
    );
    expect(job).toBeDefined();

    // Assign and then reject
    const assignment = service.assignDispatch({
      dispatchJobId: dispatchResult.dispatchJobId,
      vehicleId: "vehicle-1",
      driverId: "driver-1",
    });
    const task = service.getDriverTask(assignment.taskId);
    service.rejectDriverTask(task.taskId, {
      reasonCode: "driver_rejected",
      reasonNote: "Too far",
    });

    let updatedOrder = service.getOrder(order.orderId);
    expect(updatedOrder.status).toBe("redispatch_required");

    // Redispatch
    service.redispatchOrder(order.orderId, {
      reasonCode: "driver_rejected",
    });

    updatedOrder = service.getOrder(order.orderId);
    expect(updatedOrder.dispatchAttemptCount).toBe(1);
    expect(updatedOrder.lastDispatchFailureReason).toBe("driver_rejected");
  });
});

describe("OwnedMobilityService referral attribution (CRC-BE-003)", () => {
  const baseCommand = {
    pickup: { address: "Taipei Main Station", lat: 25.0478, lng: 121.5319 },
    dropoff: { address: "Songshan Airport" },
    passenger: { name: "Rider One", phone: "0912000000" },
  };

  it("stamps partnerEntrySlug from the handoff session identity onto the order", () => {
    const { service } = createOwnedMobilityService();
    const order = service.createPassengerOrder(
      baseCommand as any,
      {
        partnerEntrySlug: "referral-demo-community",
        partnerId: "partner-referral-demo-001",
      } as any,
    );
    expect(order.partnerEntrySlug).toBe("referral-demo-community");
    expect(order.partnerId).toBe("partner-referral-demo-001");
  });

  it("leaves partnerEntrySlug null for non-referral passenger rides", () => {
    const { service } = createOwnedMobilityService();
    const order = service.createPassengerOrder(baseCommand as any);
    expect(order.partnerEntrySlug).toBeNull();
    const order2 = service.createPassengerOrder(baseCommand as any, null);
    expect(order2.partnerEntrySlug).toBeNull();
  });

  it("derives referral booking subtype from the verified partner entry", async () => {
    const f = await domainFixture(),
      who = await f.identity();
    const input = { ...f.route, vehicleType: "comfort" };
    await f.service.acknowledgeReferralFees(
      {
        disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
        acknowledged: true,
      },
      who,
    );
    const quote = await f.service.quoteReferralPassengerFare(input, who);
    const booking = await f.service.createReferralPassengerBooking(
      {
        ...input,
        quoteId: quote.quoteId,
        feeDisclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
        feeConfirmed: true,
        passengerName: "Synthetic rider",
        passengerPhone: "0912345678",
      },
      who,
    );
    expect(booking.businessDispatchSubtype).toBe("enterprise_dispatch");
    expect(f.service.getOrder(booking.orderId).businessDispatchSubtype).toBe(
      "enterprise_dispatch",
    );
    expect(f.service.getOrder(booking.orderId).vehiclePreference).toBe(
      "comfort",
    );
    const cancelled = await f.service.cancelReferralPassengerTrip(
      booking.orderId,
      { orderId: booking.orderId, reason: "Passenger changed plans" },
      who,
    );
    expect(cancelled.status).toBe("cancelled");
  });

  it("uses the requested referral schedule for the reservation window", async () => {
    const f = await domainFixture(),
      who = await f.identity("scheduled");
    const scheduledAt = new Date(Date.now() + 4 * 60 * 60_000).toISOString();
    const input = { ...f.route, scheduledAt };
    await f.service.acknowledgeReferralFees(
      {
        disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
        acknowledged: true,
      },
      who,
    );
    const quote = await f.service.quoteReferralPassengerFare(input, who);
    const booking = await f.service.createReferralPassengerBooking(
      {
        ...input,
        quoteId: quote.quoteId,
        feeDisclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
        feeConfirmed: true,
        passengerName: "Synthetic rider",
        passengerPhone: "0912345678",
      },
      who,
    );
    expect(f.service.getOrder(booking.orderId).reservationWindowStart).toBe(
      scheduledAt,
    );
  });
});

// P5-RATE-001 (Fleet D) acceptance. Three criteria had no test at any level
// before this suite: the disclosure gate, assignment rollback, and version-safe
// redispatch. "scarcity cannot bypass a legal gate" is already covered by
// "never offers an airport-permit-failing vehicle even under scarcity" above,
// and the rating criteria are covered by the multi-taxi rating governance suites.
//
// Every case below drives the real production path — createMultiTaxiRide →
// dispatchOrder → assignDispatch → redispatchOrder. None of them pushes a
// hand-built record into private service state, because a fabricated shape can
// make a guard look alive when production never produces the field it reads.
describe("P5-RATE-001: Fleet D assignment authority acceptance", () => {
  const COMPLETE_DISCLOSURE = {
    vehicleId: "veh-demo-001",
    make: "Toyota",
    model: "Sienta",
    modelYear: 2024,
    doorCount: 5,
    color: "Silver",
    status: "complete",
    missingFieldCodes: [] as string[],
    version: 2,
  };
  const ACTIVE_CREDENTIAL = {
    driverId: "drv-demo-001",
    effectiveUntil: "2027-01-01",
    status: "verified_active",
    maskedDisplay: "RE***01",
    version: 3,
  };

  function createFleetDService(options?: {
    vehicleDisclosureProfile?: Record<string, unknown> | null;
    repository?: NonNullable<
      Parameters<typeof createOwnedMobilityService>[0]
    >["repository"];
    fareAnomalyService?: FareAnomalyService;
  }) {
    return createOwnedMobilityService({
      candidates: [
        {
          driverId: "drv-demo-001",
          vehicleId: "veh-demo-001",
          etaMinutes: 4,
          operatingArea: "TPE",
          serviceBuckets: ["standard_taxi"],
        },
      ],
      serviceProductOverrides: {
        serviceProductType: "taxi_reservation",
        displayName: "Multi-taxi reservation",
        timing: "reservation",
        active: true,
        defaultBillingMode: "meter",
        defaultProofRequirements: [],
      },
      vehicleDisclosureProfile:
        options?.vehicleDisclosureProfile === undefined
          ? COMPLETE_DISCLOSURE
          : options.vehicleDisclosureProfile,
      driverRegistrationCredential: ACTIVE_CREDENTIAL,
      // Spread rather than assign: `exactOptionalPropertyTypes` rejects an
      // explicit `undefined` for an optional property.
      ...(options?.fareAnomalyService
        ? { fareAnomalyService: options.fareAnomalyService }
        : {}),
      ...(options?.repository ? { repository: options.repository } : {}),
    });
  }

  // Read-only view of state that has no public accessor. Asserting on it is not
  // the same as fabricating it: nothing here writes into the service.
  function readOutbox(service: OwnedMobilityService) {
    return (service as unknown as { consumerNotificationOutbox: unknown[] })
      .consumerNotificationOutbox;
  }

  async function assignOnce(
    service: OwnedMobilityService,
    orderId: string,
  ): Promise<void> {
    const dispatch = service.dispatchOrder(orderId, { mode: "auto" });
    await service.assignDispatch({
      dispatchJobId: dispatch.dispatchJobId,
      vehicleId: "veh-demo-001",
      driverId: "drv-demo-001",
    });
  }

  // `assignDispatch` returns MaybePromise: it throws synchronously on the
  // in-memory path and rejects on the transactional one. Capture both so each
  // assertion is about the gate that fired, not about which path ran.
  async function captureApiError(run: () => unknown): Promise<ApiRequestError> {
    let caught: unknown;
    let threw = false;
    try {
      await run();
    } catch (error) {
      threw = true;
      caught = error;
    }
    expect(threw, "expected the call to be rejected").toBe(true);
    expect(caught).toBeInstanceOf(ApiRequestError);
    return caught as ApiRequestError;
  }

  it("refuses assignment when the vehicle passenger disclosure is incomplete", async () => {
    const fareAnomalyService = await createFareAnomalyAuthority();
    const { service } = createFleetDService({
      fareAnomalyService,
      vehicleDisclosureProfile: {
        ...COMPLETE_DISCLOSURE,
        status: "incomplete",
        missingFieldCodes: ["color", "doorCount"],
      },
    });
    const order = await createFareProducerOrder(service);
    const dispatch = service.dispatchOrder(order.orderId, { mode: "auto" });

    const error = await captureApiError(() =>
      service.assignDispatch({
        dispatchJobId: dispatch.dispatchJobId,
        vehicleId: "veh-demo-001",
        driverId: "drv-demo-001",
      }),
    );

    expect(error.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(error.getResponse()).toMatchObject({
      error: {
        code: "P5_VEHICLE_DISCLOSURE_INCOMPLETE",
        details: {
          vehicleId: "veh-demo-001",
          missingFieldCodes: ["color", "doorCount"],
        },
      },
    });
    // The gate is not advisory: the order stays unassigned.
    expect(service.getOrder(order.orderId).status).not.toBe("assigned");
  });

  it("leaves no partial snapshot, assignment, or outbox row when assignment rolls back", async () => {
    const fareAnomalyService = await createFareAnomalyAuthority();
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => undefined),
      persistOrderWorkflow: vi.fn(async () => undefined),
      withTransaction: <T>(work: (tx: unknown) => Promise<T>) => work({}),
      reportPersistenceFailure: vi.fn(),
      isActiveMultiTaxiAuthorizedVehicle: vi.fn(async () => true),
      // Mirrors what the real repository's INSERT ... ON CONFLICT returns for a
      // driver with no ratings, so the rating authority is satisfied and the
      // disclosure gate below is the only thing that fails.
      getOrInitializeDriverRatingSummary: vi.fn(
        async (
          _tx: unknown,
          driverId: string,
          calculatedAt: string,
        ): Promise<DriverRatingSummary> => ({
          driverId,
          displayState: "new_driver",
          averageRating: null,
          ratingCount: 0,
          lastRatedAt: null,
          aggregateVersion: 1,
          calculatedAt,
        }),
      ),
    };
    const { service } = createFleetDService({
      fareAnomalyService,
      repository,
      // Fails inside buildPassengerAssignmentAuthority — i.e. after the order,
      // dispatch job, assignment, task, and trace logs for the bundle have all
      // been built. This is precisely the window where a partial write could
      // escape, so it is the right place to prove none does.
      vehicleDisclosureProfile: {
        ...COMPLETE_DISCLOSURE,
        status: "incomplete",
        missingFieldCodes: ["color"],
      },
    });
    const order = await createFareProducerOrder(service);
    const dispatch = service.dispatchOrder(order.orderId, { mode: "auto" });
    const outboxBefore = readOutbox(service).length;

    const error = await captureApiError(() =>
      service.assignDispatch({
        dispatchJobId: dispatch.dispatchJobId,
        vehicleId: "veh-demo-001",
        driverId: "drv-demo-001",
      }),
    );
    expect(error.getResponse()).toMatchObject({
      error: { code: "P5_VEHICLE_DISCLOSURE_INCOMPLETE" },
    });
    // The failure happened inside the transaction, which is the only window a
    // partial write could have escaped through.
    expect(repository.isActiveMultiTaxiAuthorizedVehicle).toHaveBeenCalledTimes(
      1,
    );

    // No disclosure snapshot.
    expect(service.findPassengerAssignmentDisclosure(order.orderId)).toBeNull();
    // No notification outbox row.
    expect(readOutbox(service)).toHaveLength(outboxBefore);
    // No assignment and no driver task.
    const snapshot = service.getReportingSnapshot();
    expect(
      snapshot.dispatchAssignments.filter(
        (assignment) => assignment.orderId === order.orderId,
      ),
    ).toHaveLength(0);
    expect(
      snapshot.driverTasks.filter((task) => task.orderId === order.orderId),
    ).toHaveLength(0);
    // The order never advanced to assigned.
    expect(service.getOrder(order.orderId).status).not.toBe("assigned");
    // Nothing was written through the transactional workflow path.
    expect(repository.persistOrderWorkflow).not.toHaveBeenCalled();
  });

  it("rejects a stale redispatch that would replace a newer assignment", async () => {
    const fareAnomalyService = await createFareAnomalyAuthority();
    const { service } = createFleetDService({ fareAnomalyService });
    const order = await createFareProducerOrder(service);

    // Assignment v1. The version the passenger is told is the one the guard
    // must compare against, so read it from the disclosure snapshot rather
    // than assuming it.
    await assignOnce(service, order.orderId);
    const firstVersion = service.findPassengerAssignmentDisclosure(
      order.orderId,
    )!.assignmentVersion;
    expect(firstVersion).toBe(1);

    // A caller holding v1 is current, so its redispatch is accepted.
    service.redispatchOrder(order.orderId, {
      reasonCode: "driver_unreachable",
      expectedAssignmentVersion: firstVersion,
    });

    // Assignment v2 supersedes it.
    await assignOnce(service, order.orderId);
    const secondVersion = service.findPassengerAssignmentDisclosure(
      order.orderId,
    )!.assignmentVersion;
    expect(secondVersion).toBe(2);

    const before = service.getOrder(order.orderId);
    expect(before.status).toBe("assigned");

    // The v1 event arrives late. It must not cancel the v2 assignment.
    expect(() =>
      service.redispatchOrder(order.orderId, {
        reasonCode: "driver_unreachable",
        expectedAssignmentVersion: firstVersion,
      }),
    ).toThrowError(ApiRequestError);

    try {
      service.redispatchOrder(order.orderId, {
        reasonCode: "driver_unreachable",
        expectedAssignmentVersion: firstVersion,
      });
      expect.unreachable("stale redispatch must be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiRequestError);
      expect((error as ApiRequestError).getStatus()).toBe(HttpStatus.CONFLICT);
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "STALE_REDISPATCH_EVENT",
          details: {
            orderId: order.orderId,
            currentAssignmentVersion: secondVersion,
            expectedAssignmentVersion: firstVersion,
          },
        },
      });
    }

    // The rejection is total: the guard runs before any mutation, so neither the
    // order nor the newer assignment moved.
    const after = service.getOrder(order.orderId);
    expect(after.status).toBe("assigned");
    expect(after.dispatchAttemptCount).toBe(before.dispatchAttemptCount);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.lastDispatchFailureReason).toBe(
      before.lastDispatchFailureReason,
    );
    const live = service
      .getReportingSnapshot()
      .dispatchAssignments.filter(
        (assignment) =>
          assignment.orderId === order.orderId &&
          ["assigned", "accepted"].includes(assignment.status),
      );
    expect(live).toHaveLength(1);
  });

  it("still redispatches unconditionally when no expected version is supplied", async () => {
    const fareAnomalyService = await createFareAnomalyAuthority();
    const { service } = createFleetDService({ fareAnomalyService });
    const order = await createFareProducerOrder(service);

    // Reach assignment version 2 the only way production allows: assign,
    // redispatch, assign again.
    await assignOnce(service, order.orderId);
    service.redispatchOrder(order.orderId, {
      reasonCode: "driver_unreachable",
    });
    await assignOnce(service, order.orderId);
    expect(
      service.findPassengerAssignmentDisclosure(order.orderId)!
        .assignmentVersion,
    ).toBe(2);

    // A caller still holding v1 is now stale...
    expect(() =>
      service.redispatchOrder(order.orderId, {
        reasonCode: "driver_unreachable",
        expectedAssignmentVersion: 1,
      }),
    ).toThrowError(ApiRequestError);

    // ...but omitting the version keeps the pre-existing unconditional
    // behaviour, so the guard is opt-in and cannot strand callers that were
    // written before it existed.
    service.redispatchOrder(order.orderId, {
      reasonCode: "driver_unreachable",
    });
    expect(service.getOrder(order.orderId).status).toBe("redispatch_required");
  });
});

describe("UV-EXEC-004: owned-order UoW / CAS transaction primitives", () => {
  async function captureApiError(run: () => unknown): Promise<ApiRequestError> {
    let caught: unknown;
    let threw = false;
    try {
      await run();
    } catch (error) {
      threw = true;
      caught = error;
    }
    expect(threw, "expected the call to be rejected").toBe(true);
    expect(caught).toBeInstanceOf(ApiRequestError);
    return caught as ApiRequestError;
  }

  async function buildVoiceOrderFixture(
    service: OwnedMobilityService,
    overrides: Record<string, unknown> = {},
  ) {
    const created = await service.createPassengerOrder({
      pickup: { address: "Voice pickup landmark" },
      dropoff: { address: "Voice dropoff landmark" },
      passenger: { name: "Voice Rider", phone: "0911000111" },
    });
    const order = service.getOrder(created.orderId);
    return {
      ...order,
      callId: "call-uv-exec-004-001",
      voiceIntentId: "11111111-1111-1111-1111-111111111111",
      ...overrides,
    };
  }

  it("fails closed for createVoiceOrder when durable storage is not configured", async () => {
    const { service } = createOwnedMobilityService({ candidates: [] });
    const order = await buildVoiceOrderFixture(service);

    const error = await captureApiError(() =>
      service.createVoiceOrder(order, "test_create_voice_order"),
    );
    expect(error.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(error.code).toBe("OWNED_MOBILITY_DB_REQUIRED");
  });

  it("fails closed for commitVoiceOrderMutation when durable storage is not configured", async () => {
    const { service } = createOwnedMobilityService({ candidates: [] });
    const order = await buildVoiceOrderFixture(service);

    const error = await captureApiError(() =>
      service.commitVoiceOrderMutation(
        order.orderId,
        "test_commit_mutation",
        (current) => ({
          order: { ...current, status: "cancelled" as const },
          result: undefined,
        }),
      ),
    );
    expect(error.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(error.code).toBe("OWNED_MOBILITY_DB_REQUIRED");
  });

  it("creates a durable voice order and applies the committed row to the in-memory projection", async () => {
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => undefined),
      persistOrderWorkflow: vi.fn(async () => undefined),
      withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
        work({}),
      ),
      reportPersistenceFailure: vi.fn(),
      insertVoiceOrder: vi.fn(async () => 1),
    };
    const { service } = createOwnedMobilityService({
      candidates: [],
      repository: repository as never,
    });
    const order = await buildVoiceOrderFixture(service);

    const committed = await service.createVoiceOrder(
      order,
      "test_create_voice_order",
    );

    expect(committed.aggregateVersion).toBe(1);
    expect(repository.insertVoiceOrder).toHaveBeenCalledTimes(1);
    // The commit already replaced the in-memory projection -- a reader does
    // not need a DB round trip to see the version this method just committed.
    expect(service.getOrder(order.orderId).aggregateVersion).toBe(1);
  });

  it("translates a duplicate voice_intent_id/call_id collision into 409 VOICE_ORDER_DUPLICATE_LINK", async () => {
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => undefined),
      persistOrderWorkflow: vi.fn(async () => undefined),
      withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
        work({}),
      ),
      reportPersistenceFailure: vi.fn(),
      insertVoiceOrder: vi.fn(
        async (_tx: unknown, order: { orderId: string }) => {
          throw new OwnedOrderDuplicateVoiceLinkError(
            order.orderId,
            new Error("23505"),
          );
        },
      ),
    };
    const { service } = createOwnedMobilityService({
      candidates: [],
      repository: repository as never,
    });
    const order = await buildVoiceOrderFixture(service);

    const error = await captureApiError(() =>
      service.createVoiceOrder(order, "test_create_voice_order"),
    );
    expect(error.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(error.code).toBe("VOICE_ORDER_DUPLICATE_LINK");
  });

  it("commits a CAS-protected mutation and only then updates the in-memory projection", async () => {
    let stored = { status: "ready_for_dispatch", aggregateVersion: 1 };
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => undefined),
      persistOrderWorkflow: vi.fn(async () => undefined),
      withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
        work({}),
      ),
      reportPersistenceFailure: vi.fn(),
      findOrderForUpdate: vi.fn(async (_tx: unknown, orderId: string) => ({
        order: { ...seededOrder, ...stored, orderId },
        aggregateVersion: stored.aggregateVersion,
      })),
      updateOrderWithCas: vi.fn(
        async (
          _tx: unknown,
          order: { status: string },
          expectedVersion: number,
        ) => {
          if (expectedVersion !== stored.aggregateVersion) {
            throw new OwnedOrderVersionConflictError(
              "order-id",
              expectedVersion,
            );
          }
          stored = {
            status: order.status,
            aggregateVersion: expectedVersion + 1,
          };
          return stored.aggregateVersion;
        },
      ),
    };
    const { service } = createOwnedMobilityService({
      candidates: [],
      repository: repository as never,
    });
    const seededOrder = await buildVoiceOrderFixture(service);

    const result = await service.commitVoiceOrderMutation(
      seededOrder.orderId,
      "test_commit_mutation",
      (current, currentVersion) => ({
        order: { ...current, status: "cancelled" as const },
        result: { status: current.status, currentVersion },
      }),
    );

    expect(result).toEqual({ status: "ready_for_dispatch", currentVersion: 1 });
    expect(stored).toEqual({ status: "cancelled", aggregateVersion: 2 });
    // Post-commit, the in-memory projection reflects the durable write.
    expect(service.getOrder(seededOrder.orderId).status).toBe("cancelled");
    expect(service.getOrder(seededOrder.orderId).aggregateVersion).toBe(2);
  });

  it("rejects a stale-snapshot mutation with 409 and leaves the in-memory projection untouched", async () => {
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => undefined),
      persistOrderWorkflow: vi.fn(async () => undefined),
      withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
        work({}),
      ),
      reportPersistenceFailure: vi.fn(),
      findOrderForUpdate: vi.fn(async (_tx: unknown, orderId: string) => ({
        order: { ...seededOrder, orderId, status: "ready_for_dispatch" },
        aggregateVersion: 2,
      })),
      updateOrderWithCas: vi.fn(
        async (_tx: unknown, order: { orderId: string }) => {
          // Someone else committed in between: the CAS write in the real
          // repository would see aggregate_version has already moved on.
          throw new OwnedOrderVersionConflictError(order.orderId, 1);
        },
      ),
    };
    const { service } = createOwnedMobilityService({
      candidates: [],
      repository: repository as never,
    });
    const seededOrder = await buildVoiceOrderFixture(service);
    const beforeStatus = service.getOrder(seededOrder.orderId).status;

    const error = await captureApiError(() =>
      service.commitVoiceOrderMutation(
        seededOrder.orderId,
        "test_commit_mutation",
        (current) => ({
          order: { ...current, status: "cancelled" as const },
          result: undefined,
        }),
      ),
    );

    expect(error.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(error.code).toBe("VOICE_ORDER_VERSION_CONFLICT");
    // A rejected CAS write must not have touched the in-memory projection:
    // no array pollution ahead of a commit that never happened (SD §7.5).
    expect(service.getOrder(seededOrder.orderId).status).toBe(beforeStatus);
  });

  it("does not mutate the in-memory projection when the transaction rolls back for any other reason", async () => {
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async () => undefined),
      persistOrderWorkflow: vi.fn(async () => undefined),
      withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
        work({}),
      ),
      reportPersistenceFailure: vi.fn(),
      findOrderForUpdate: vi.fn(async (_tx: unknown, orderId: string) => ({
        order: { ...seededOrder, orderId },
        aggregateVersion: 1,
      })),
      updateOrderWithCas: vi.fn(async () => {
        throw new Error("connection reset");
      }),
    };
    const { service } = createOwnedMobilityService({
      candidates: [],
      repository: repository as never,
    });
    const seededOrder = await buildVoiceOrderFixture(service);
    const beforeStatus = service.getOrder(seededOrder.orderId).status;

    await expect(
      service.commitVoiceOrderMutation(
        seededOrder.orderId,
        "test_commit_mutation",
        (current) => ({
          order: { ...current, status: "cancelled" as const },
          result: undefined,
        }),
      ),
    ).rejects.toThrow("connection reset");

    expect(service.getOrder(seededOrder.orderId).status).toBe(beforeStatus);
  });
});

describe("OwnedMobilityService arrival and ETA producers", () => {
  it("duplicate arrivedPickup call produces only one driver_arrived outbox row", async () => {
    const persistedChanges: any[] = [];
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async (changes) => {
        persistedChanges.push(changes);
      }),
      withTransaction: vi.fn(async (work) => work({})),
      reportPersistenceFailure: vi.fn(),
    } as any;

    const service = new OwnedMobilityService(
      {} as any, // regulatoryRegistryService
      { recordAuditLog: vi.fn() } as any, // auditNotificationService
      {} as any, // callcenterService
      {
        appendDispatchTraceLog: vi.fn(),
        emitOpsEvent: vi.fn(),
        notifyPartnerOfSystemEvent: vi.fn(),
        publishTaskUpdated: vi.fn(),
      } as any, // taskEventsService
      {} as any, // opsDispatchEventsService
      repository, // ownedMobilityRepository
      { publishWebhookEvent: vi.fn() } as any, // tenantPartnerService
    );

    // inject state directly
    const orderId = "order-arv-1";
    const taskId = "task-arv-1";
    service["orders"] = [
      buildOrderFixture({
        orderId,
        status: "enroute_pickup",
      }),
    ] as any;
    service["driverTasks"] = [
      {
        taskId,
        orderId,
        status: "enroute_pickup",
      },
    ] as any;

    // Call first time
    try {
      await service.arrivedPickup(taskId, {
        arrivedAt: new Date().toISOString(),
      });
    } catch (e) {
      console.error(e);
      throw e;
    }
    expect(persistedChanges).toHaveLength(1);
    expect(persistedChanges[0].consumerNotificationOutbox).toHaveLength(1);
    expect(persistedChanges[0].consumerNotificationOutbox[0].eventType).toBe(
      "driver_arrived",
    );

    // Call second time
    await service.arrivedPickup(taskId, {
      arrivedAt: new Date().toISOString(),
    });

    // The second call shouldn't trigger another persistChanges with outbox
    expect(persistedChanges).toHaveLength(1);
    expect(service["driverTasks"][0].status).toBe("arrived_pickup");
  });

  it("updateDriverTaskEta respects the debounce threshold (>=3min)", async () => {
    const persistedChanges: any[] = [];
    const repository = {
      isEnabled: () => true,
      persistChanges: vi.fn(async (changes) => {
        persistedChanges.push(changes);
      }),
      withTransaction: vi.fn(async (work) => work({})),
      reportPersistenceFailure: vi.fn(),
    } as any;

    const service = new OwnedMobilityService(
      {} as any, // regulatoryRegistryService
      { recordAuditLog: vi.fn() } as any, // auditNotificationService
      {} as any, // callcenterService
      {
        appendDispatchTraceLog: vi.fn(),
        emitOpsEvent: vi.fn(),
        notifyPartnerOfSystemEvent: vi.fn(),
        publishTaskUpdated: vi.fn(),
      } as any, // taskEventsService
      {} as any, // opsDispatchEventsService
      repository, // ownedMobilityRepository
      { publishWebhookEvent: vi.fn() } as any, // tenantPartnerService
    );

    const orderId = "order-eta-1";
    const taskId = "task-eta-1";
    service["orders"] = [
      buildOrderFixture({
        orderId,
        status: "enroute_pickup",
        etaSnapshot: { etaMinutes: 10, calculatedAt: new Date().toISOString() },
      }),
    ] as any;
    service["driverTasks"] = [
      {
        taskId,
        orderId,
        status: "enroute_pickup",
      },
    ] as any;

    // Small change < 3 minutes
    await service.updateDriverTaskEta(taskId, 12);
    expect(persistedChanges).toHaveLength(1);
    expect(persistedChanges[0].consumerNotificationOutbox).toBeUndefined(); // no outbox for 2 min change

    // Another small change, cumulative diff from 10 is 4 >= 3
    await service.updateDriverTaskEta(taskId, 14);
    expect(persistedChanges).toHaveLength(2);
    expect(persistedChanges[1].consumerNotificationOutbox).toHaveLength(1); // outbox generated
    expect(persistedChanges[1].consumerNotificationOutbox[0].eventType).toBe(
      "eta_changed",
    );
    expect(
      persistedChanges[1].consumerNotificationOutbox[0].payload.oldEtaMinutes,
    ).toBe(10);
  });

  it("completeTask produces receipt_ready outbox", async () => {
    let persistedWorkflow: any = null;
    const repository = {
      isEnabled: () => true,
      persistOrderWorkflow: vi.fn(async (tx, changes) => {
        persistedWorkflow = changes;
      }),
      withTransaction: vi.fn(async (work) => work({})),
      reportPersistenceFailure: vi.fn(),
      releaseDispatchResourceReservations: vi.fn(),
      loadDriverTaskCompletionBundleForUpdate: vi.fn().mockResolvedValue({
        order: buildOrderFixture({
          orderId: "order-cmp-1",
          status: "enroute_dropoff",
        }),
        task: {
          taskId: "task-cmp-1",
          orderId: "order-cmp-1",
          assignmentId: "assign-cmp-1",
          dispatchJobId: "job-1",
          driverId: "dr-1",
          vehicleId: "veh-1",
          status: "on_trip",
          fare: { amountMinor: 1500, currency: "TWD" },
        },
        assignment: {
          assignmentId: "assign-cmp-1",
          orderId: "order-cmp-1",
          driverId: "dr-1",
          vehicleId: "veh-1",
          taskId: "task-cmp-1",
          dispatchJobId: "job-1",
          status: "accepted",
        },
        dispatchJob: {
          jobId: "job-1",
          orderId: "order-cmp-1",
          status: "active",
        },
        consumerNotificationOutbox: null,
      }),
    } as any;

    const service = new OwnedMobilityService(
      {} as any, // regulatoryRegistryService
      { recordAuditLog: vi.fn() } as any, // auditNotificationService
      { completeCallcenterOrder: vi.fn() } as any, // callcenterService
      {
        appendDispatchTraceLog: vi.fn(),
        emitOpsEvent: vi.fn(),
        notifyPartnerOfSystemEvent: vi.fn(),
        publishTaskUpdated: vi.fn(),
      } as any, // taskEventsService
      { emitCompletionFailed: vi.fn() } as any, // opsDispatchEventsService
      repository, // ownedMobilityRepository
      { publishWebhookEvent: vi.fn() } as any, // tenantPartnerService
    );

    const orderId = "order-cmp-1";
    const taskId = "task-cmp-1";
    const assignmentId = "assign-cmp-1";
    service["orders"] = [
      buildOrderFixture({
        orderId,
        status: "enroute_dropoff",
      }),
    ] as any;
    service["driverTasks"] = [
      {
        taskId,
        orderId,
        status: "enroute_dropoff",
        fare: { amountMinor: 1500, currency: "TWD" },
      },
    ] as any;
    service["dispatchAssignments"] = [
      {
        assignmentId,
        orderId,
        driverId: "dr-1",
        taskId,
        status: "active",
      },
    ] as any;

    await service.completeDriverTask(taskId, {
      completedAt: new Date().toISOString(),
      fare: { amountMinor: 1500, currency: "TWD" },
    } as any);

    expect(persistedWorkflow).not.toBeNull();
    expect(persistedWorkflow.consumerNotificationOutbox).toHaveLength(1);
    expect(persistedWorkflow.consumerNotificationOutbox[0].eventType).toBe(
      "receipt_ready",
    );
    expect(
      persistedWorkflow.consumerNotificationOutbox[0].payload,
    ).toMatchObject({
      taskId,
      fareTotal: 1500,
    });
  });
});

// Only the SQL transport is modelled. Creation, JSONB serialization and fresh
// repository/service readback use the production classes; this is not a PG claim.
describe("C032 noncore booking detail persistence", () => {
  it.each([
    {
      subtype: "travel_agency_transfer" as const,
      details: {
        subtype: "travel_agency_transfer" as const,
        groupCode: "SIM-TOUR-20261111",
        routeStops: [
          { address: "SIM persisted stop", lat: 25.04, lng: 121.51 },
        ],
        groupSize: 2,
        itineraryLink: "https://travel.example.test/itinerary/SIM-TOUR",
        rosterPassengers: ["SIM Tour Leader", "SIM Passenger"],
        meetingPoint: "SIM terminal meeting point",
      },
    },
    {
      subtype: "insurance_replacement_vehicle" as const,
      details: {
        subtype: "insurance_replacement_vehicle" as const,
        claimNumber: "SIM-CLAIM-20261111",
        policyNumber: "SIM-POLICY-20261111",
        claimReference: "SIM-CASE-20261111",
        claimantName: "SIM Insured Passenger",
        replacementStart: "2099-06-05T10:00:00.000Z",
        replacementEnd: "2099-06-06T10:00:00.000Z",
        replacementVehicleClass: "business_vehicle",
        caseHandler: "SIM Claim Handler",
      },
    },
  ])(
    "preserves $subtype intake through real JSONB write and a cold service read",
    async ({ subtype, details }) => {
      const rows = new Map<string, Record<string, unknown>>();
      const query = vi.fn(
        async (text: string, values: readonly unknown[] = []) => {
          if (text.includes("INSERT INTO ops.phase1_owned_orders")) {
            const record = JSON.parse(String(values[14])) as Record<
              string,
              unknown
            >;
            rows.set(String(record.orderId), record);
            return { rows: [], rowCount: 1 };
          }
          if (text.includes("INSERT INTO ops.phase1_dispatch_trace_logs")) {
            return { rows: [], rowCount: 1 };
          }
          if (
            text.includes("SELECT record") &&
            text.includes("FROM ops.phase1_owned_orders")
          ) {
            const record = text.includes("booking_id = $1")
              ? [...rows.values()].find(
                  (row) =>
                    row.bookingId === values[0] && row.tenantId === values[1],
                )
              : rows.get(String(values[0]));
            return {
              rows: record ? [{ record: structuredClone(record) }] : [],
              rowCount: record ? 1 : 0,
            };
          }
          throw new Error("Unsupported C032 unit SQL: " + text);
        },
      );
      const repository = new OwnedMobilityRepository({
        isEnabled: () => true,
        query,
      } as never);
      const producer = createOwnedMobilityService({
        repository: repository as never,
        serviceProductOverrides: {
          serviceProductType: subtype,
          displayName: "SIM noncore product",
          timing: "reservation",
          active: true,
          defaultBillingMode: "partner_settlement",
          defaultProofRequirements: ["photo"],
        },
      }).service;
      // The object spread also compiles on the old command contract. Baseline
      // failure must be the missing persisted facts, not a missing new import.
      const created = await producer.createTenantBooking(
        {
          businessDispatchSubtype: subtype,
          pickup: { address: "SIM Pickup" },
          dropoff: { address: "SIM Dropoff" },
          passenger: { name: "SIM Rider", phone: "0912000000" },
          reservationWindowStart: "2099-06-05T10:00:00.000Z",
          reservationWindowEnd: "2099-06-05T11:00:00.000Z",
          ...{
            partnerBookingDetails: details,
            mapFallbackReview: {
              reasonCode: "dispatch_manual_review_required",
              providerAvailable: false,
              providerDegraded: false,
              providerReasonCode: "unavailable",
            },
          },
        },
        "tenant-demo-001",
      );
      await vi.waitFor(() => expect(rows.has(created.orderId)).toBe(true));
      const consumer = createOwnedMobilityService({
        repository: repository as never,
      }).service;
      await expect(
        consumer.resolvePersistedOrder(created.orderId),
      ).resolves.toMatchObject({
        orderId: created.orderId,
        bookingId: created.bookingId,
        partnerBookingDetails: details,
        mapFallbackReview: {
          reasonCode: "dispatch_manual_review_required",
          providerAvailable: false,
        },
        queueFamily: "manual_review_queue",
      });
      await expect(
        consumer.resolvePersistedTenantBooking(
          "tenant-demo-001",
          created.bookingId,
        ),
      ).resolves.toMatchObject({
        orderId: created.orderId,
        bookingId: created.bookingId,
        partnerBookingDetails: details,
      });
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("booking_id = $1"),
        [created.bookingId, "tenant-demo-001"],
      );
    },
  );
});

describe("partner booking history uses the existing single-booking read relation", () => {
  function seededPartnerBookings() {
    const { service } = createOwnedMobilityService({ candidates: [] });
    const make = (
      id: string,
      overrides: Omit<Parameters<typeof buildOrderFixture>[0], "orderId">,
    ) =>
      buildOrderFixture({
        bookingId: "booking-" + id,
        tenantId: "SIM-tenant",
        partnerId: "SIM-partner",
        partnerProgramId: "SIM-program",
        partnerEntrySlug: "sim-entry",
        serviceBucket: "business_dispatch",
        businessDispatchSubtype: "travel_agency_transfer",
        status: "created",
        createdAt: "2026-11-12T10:00:00Z",
        reservationWindowStart: "2099-01-01T10:00:00Z",
        reservationWindowEnd: "2099-01-01T11:00:00Z",
        ...overrides,
        orderId: id,
      });
    Reflect.set(service, "orders", [
      make("SIM-other-entry", {
        partnerEntrySlug: "another-entry",
        createdAt: "2026-11-12T15:00:00Z",
      }),
      make("SIM-other-program", {
        partnerProgramId: "another-program",
        createdAt: "2026-11-12T14:00:00Z",
      }),
      make("SIM-other-passenger", {
        passenger: {
          passengerId: "another-resident",
          name: "SIM Other",
          phone: "0900000000",
        },
        createdAt: "2026-11-12T13:00:00Z",
      }),
      make("SIM-legacy", {
        passenger: {
          passengerId: null,
          name: "SIM Legacy",
          phone: "0900000000",
        },
        createdAt: "2026-11-12T12:00:00Z",
      }),
      make("SIM-current", {
        passenger: {
          passengerId: "SIM-resident",
          name: "SIM Current",
          phone: "0900000000",
        },
        createdAt: "2026-11-12T11:00:00Z",
      }),
      make("SIM-other-tenant", { tenantId: "another-tenant" }),
    ]);
    const identity = {
      authMode: "jwt_bearer",
      actorType: "referral_passenger",
      actorId: "SIM-resident",
      drtsPassengerId: "SIM-resident",
      realm: "partner",
      tenantId: "SIM-tenant",
      partnerId: "SIM-partner",
      partnerProgramId: "SIM-program",
      partnerEntrySlug: "sim-entry",
      roleFamilies: ["partner"],
      roles: ["referral_passenger"],
      scopes: ["partner:book"],
    } as NonNullable<Parameters<typeof service.listTenantBookings>[2]>;
    return { service, identity };
  }

  it("filters current and legacy allowed records before total and pagination", async () => {
    const { service, identity } = seededPartnerBookings();
    // Existing callable on the unmodified product: valid feature RED is wrong
    // visible records/total, never a missing method/module or auth fixture.
    const first = await service.listTenantBookings(
      "SIM-tenant",
      { dateField: "createdAt", page: 1, pageSize: 1 },
      identity,
    );
    expect(first.pagination.totalItems).toBe(2);
    expect(first.items.map((item) => item.orderId)).toEqual(["SIM-legacy"]);
    const second = await service.listTenantBookings(
      "SIM-tenant",
      { dateField: "createdAt", page: 2, pageSize: 1 },
      identity,
    );
    expect(second.items.map((item) => item.orderId)).toEqual(["SIM-current"]);
    expect(second.pagination.totalItems).toBe(2);
  });

  it("preserves entry-key and ordinary tenant read behavior without inventing personal ownership", async () => {
    const { service, identity } = seededPartnerBookings();
    const entryKey = {
      ...identity,
      actorType: "partner_api_key",
      actorId: "SIM-key",
    } as typeof identity;
    const partner = await service.listTenantBookings(
      "SIM-tenant",
      { pageSize: 20 },
      entryKey,
    );
    expect(partner.items.map((item) => item.orderId).sort()).toEqual([
      "SIM-current",
      "SIM-legacy",
      "SIM-other-passenger",
    ]);
    const tenant = {
      ...identity,
      realm: "tenant",
      actorType: "tenant_admin",
    } as typeof identity;
    const ordinary = await service.listTenantBookings(
      "SIM-tenant",
      { pageSize: 20 },
      tenant,
    );
    expect(ordinary.pagination.totalItems).toBe(5);
  });
});

// Actual existing controller/service/repositories, with only a finite SQL data port.
// No HTTP listener, AppModule, PG, browser, supply/auth business mock or new callable RED.
function partnerProgressFixture(
  subtype:
    | "credit_card_airport_transfer"
    | "travel_agency_transfer"
    | "insurance_replacement_vehicle" = "travel_agency_transfer",
) {
  const now = Date.parse("2026-11-12T08:00:00.000Z");
  vi.spyOn(Date, "now").mockReturnValue(now);
  const stamp = new Date(now).toISOString();
  const order = buildOrderFixture({
    orderId: "SIM-progress-order",
    bookingId: "SIM-progress-booking",
    orderSource: "web",
    serviceBucket: "business_dispatch",
    businessDispatchSubtype: subtype,
    tenantId: "SIM-progress-tenant",
    partnerId: "SIM-progress-partner",
    partnerProgramId: "SIM-progress-program",
    partnerEntrySlug: "SIM-progress-entry",
    passenger: {
      name: "SIM Rider",
      phone: "0900000000",
      passengerId: "SIM-progress-passenger",
    },
    status: "driver_accepted",
  });
  const task = {
    taskId: "SIM-progress-task",
    orderId: order.orderId,
    assignmentId: "SIM-progress-assignment",
    dispatchJobId: "SIM-progress-job",
    driverId: "SIM-progress-driver",
    vehicleId: "SIM-progress-vehicle",
    status: "accepted",
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    acceptedAt: stamp,
    departedAt: null,
    arrivedPickupAt: null,
    startedAt: null,
    completedAt: null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
  } as DriverTaskRecord;
  const assignment = {
    assignmentId: task.assignmentId,
    dispatchJobId: task.dispatchJobId,
    orderId: order.orderId,
    taskId: task.taskId,
    driverId: task.driverId,
    vehicleId: task.vehicleId,
    assignmentType: "fixed_price",
    status: "accepted",
    acceptedAt: stamp,
    rejectedAt: null,
    rejectReasonCode: null,
    createdAt: stamp,
    updatedAt: stamp,
  } as DispatchAssignmentRecord;
  const job = {
    dispatchJobId: task.dispatchJobId,
    orderId: order.orderId,
    status: "assigned",
    mode: "auto",
    latestEtaMinutes: null,
    createdAt: stamp,
    updatedAt: stamp,
  } as DispatchJobRecord;
  const state = {
    order,
    contextOrder: order,
    tasks: [task],
    assignments: [assignment],
    jobs: [job],
    contextMissing: false,
    failure: null as Error | null,
    vehicle: { vehicleId: task.vehicleId, plateNo: "SIM-DURABLE-PLATE" } as {
      vehicleId: string;
      plateNo: string;
    } | null,
    driver: { driverId: task.driverId, name: "Do Not Infer This Surname" } as {
      driverId: string;
      name: string;
    } | null,
    profile: {
      driverId: task.driverId,
      name: "SIM Whole Name",
      driverSurname: "林",
      phone: null,
      email: null,
      photoUrl: null,
      emergencyContact: null,
      bankAccount: null,
      deviceBindings: [],
      updatedAt: stamp,
    } as DriverProfileRecord | null,
    location: {
      driver_id: task.driverId,
      lat: 25,
      lng: 121,
      accuracy_m: 20 as number | null,
      recorded_at: stamp,
      updated_at: stamp,
    } as {
      driver_id: string;
      lat: number;
      lng: number;
      accuracy_m: number | null;
      recorded_at: string;
      updated_at: string;
    } | null,
    event: {
      event_id: "SIM-progress-event",
      device_id: "SIM-device",
      driver_id: task.driverId,
      vehicle_id: task.vehicleId,
      task_id: task.taskId,
      sequence_no: 1,
      recorded_at: stamp,
      received_at: stamp,
      lat: 25,
      lng: 121,
      accuracy_m: 20 as number | null,
      work_state: "available",
      app_state: "foreground",
      transport_mode: "foreground",
      network_type: "wifi",
    },
  };
  const query = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    const text = sql.replace(/\s+/g, " ").trim();
    if (state.failure) throw state.failure;
    if (text.startsWith("SELECT jsonb_build_object("))
      return {
        rows: state.contextMissing
          ? []
          : [
              {
                record: {
                  orders: [structuredClone(state.contextOrder)],
                  dispatchJobs: structuredClone(state.jobs),
                  dispatchAttempts: [],
                  dispatchAssignments: structuredClone(state.assignments),
                  driverTasks: structuredClone(state.tasks),
                  dispatchTraceLogs: [],
                  passengerDisclosureSnapshots: [],
                },
              },
            ],
      };
    if (text.includes("FROM ops.phase1_owned_orders"))
      return {
        rows:
          values?.[0] === order.orderId
            ? [{ record: structuredClone(state.order) }]
            : [],
      };
    if (text.includes("FROM reg.phase1_registry_drivers"))
      return {
        rows: state.driver ? [{ record: structuredClone(state.driver) }] : [],
      };
    if (text.includes("FROM reg.phase1_registry_vehicles"))
      return {
        rows: state.vehicle ? [{ record: structuredClone(state.vehicle) }] : [],
      };
    if (text.includes("FROM ops.phase1_driver_profiles"))
      return {
        rows: state.profile ? [{ record: structuredClone(state.profile) }] : [],
      };
    if (text.includes("FROM reg.driver_public_registration_credentials"))
      return { rows: [] };
    if (text.includes("FROM telemetry.driver_location_events"))
      return { rows: [structuredClone(state.event)] };
    if (text.includes("FROM ops.phase1_driver_locations"))
      return { rows: state.location ? [structuredClone(state.location)] : [] };
    throw new Error("Unexpected finite progress SQL: " + text);
  });
  const database = { isEnabled: () => true, query };
  const repository = new OwnedMobilityRepository(database as never);
  const registryRepository = new RegulatoryRegistryRepository(
    database as never,
  );
  const profileService = new DriverProfileService(
    {} as never,
    new DriverProfileRepository(database as never),
  );
  const registry = new RegulatoryRegistryService(
    {} as never,
    {} as never,
    profileService,
    registryRepository,
  );
  const { service } = createOwnedMobilityService();
  Reflect.set(service, "ownedMobilityRepository", repository);
  Reflect.set(service, "receiptRegistryRepository", registryRepository);
  Reflect.set(service, "regulatoryRegistryService", registry);
  // The cache is deliberately a newer-looking but stale state.
  Reflect.set(service, "orders", [
    { ...order, status: "created", updatedAt: "2099-01-01T00:00:00.000Z" },
  ]);
  const identity = {
    realm: "partner",
    actorType: "referral_passenger",
    actorId: "SIM-progress-passenger",
    drtsPassengerId: "SIM-progress-passenger",
    tenantId: order.tenantId,
    partnerId: order.partnerId,
    partnerProgramId: order.partnerProgramId,
    partnerEntrySlug: order.partnerEntrySlug,
  } as BootstrapRequestIdentity;
  const controller = new OwnedMobilityController(service, {} as never);
  const read = async (owner = identity) => {
    const response = await controller.getPartnerOrder(
      order.orderId,
      owner,
      "SIM-progress-request",
    );
    // Existing callable RED is an actual missing-response-field assertion,
    // never a missing new method/import or property-dereference TypeError.
    expect(response.data).toHaveProperty("progress");
    return response as unknown as {
      data: {
        orderId: string;
        status: string;
        progress: {
          availability: string;
          reason: string | null;
          currentTask: DriverTaskRecord | null;
          driver: { driverSurname: string | null } | null;
          vehicle: { plateNo: string | null } | null;
          location: {
            status: string;
            position: { lat: number; lng: number } | null;
          };
        };
      };
    };
  };
  return {
    state,
    service,
    repository,
    registryRepository,
    identity,
    controller,
    read,
    query,
    now,
    profileService,
  };
}

describe("normal partner same-order durable progress", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    "credit_card_airport_transfer",
    "travel_agency_transfer",
    "insurance_replacement_vehicle",
  ] as const)(
    "reads a cold %s order through the existing controller without a P5 disclosure prerequisite",
    async (subtype) => {
      const f = partnerProgressFixture(subtype);
      const result = await f.read();
      expect(result).toMatchObject({
        data: {
          orderId: f.state.order.orderId,
          status: "driver_accepted",
          progress: {
            availability: "available",
            currentTask: {
              taskId: "SIM-progress-task",
              driverId: "SIM-progress-driver",
              vehicleId: "SIM-progress-vehicle",
              status: "accepted",
            },
            driver: {
              driverSurname: "林",
              driverSurnameSource: "driver_profile_declared",
            },
            vehicle: { plateNo: "SIM-DURABLE-PLATE" },
            location: { status: "fresh", position: { lat: 25, lng: 121 } },
          },
        },
      });
      expect(
        f.query.mock.calls.every(
          ([sql]) => !/FOR UPDATE|^\s*(INSERT|UPDATE|DELETE)/.test(sql),
        ),
      ).toBe(true);
    },
  );

  it("reloads actual acceptance, departure, arrival, boarding and completion times for the same task", async () => {
    const f = partnerProgressFixture();
    const task = f.state.tasks[0]!;
    for (const [status, orderStatus, field] of [
      ["accepted", "driver_accepted", "acceptedAt"],
      ["enroute_pickup", "enroute_pickup", "departedAt"],
      ["arrived_pickup", "arrived_pickup", "arrivedPickupAt"],
      ["on_trip", "on_trip", "startedAt"],
      ["proof_pending", "proof_pending", "startedAt"],
      ["completed", "completed", "completedAt"],
    ] as const) {
      task.status = status;
      f.state.order.status = orderStatus;
      task[field] = new Date(f.now - 1000).toISOString();
      if (status === "completed") f.state.assignments[0]!.status = "completed";
      const result = await f.read();
      expect(result.data.progress.currentTask).toMatchObject({
        taskId: task.taskId,
        status,
        [field]: task[field],
      });
      if (status === "completed")
        expect(result.data.progress.location).toMatchObject({
          status: "not_live",
          position: null,
        });
    }
  });

  it("uses the valid reassignment and never displays the rejected driver or its latest telemetry", async () => {
    const f = partnerProgressFixture();
    const oldTask = {
      ...f.state.tasks[0]!,
      taskId: "old-task",
      assignmentId: "old-assignment",
      driverId: "old-driver",
      vehicleId: "old-vehicle",
      status: "rejected" as const,
    };
    f.state.tasks.unshift(oldTask);
    f.state.assignments.unshift({
      ...f.state.assignments[0]!,
      taskId: oldTask.taskId,
      assignmentId: oldTask.assignmentId,
      driverId: oldTask.driverId,
      vehicleId: oldTask.vehicleId,
      status: "rejected",
    });
    const result = await f.read();
    expect(result.data.progress.currentTask).toMatchObject({
      taskId: "SIM-progress-task",
      driverId: "SIM-progress-driver",
    });
    expect(JSON.stringify(result.data.progress)).not.toContain("old-driver");
    f.state.order.status = "redispatch_required";
    f.state.tasks[1]!.status = "cancelled";
    f.state.assignments[1]!.status = "cancelled";
    expect((await f.read()).data.progress).toMatchObject({
      currentTask: null,
      driver: null,
      vehicle: null,
      location: { status: "not_live", position: null },
    });
  });

  it.each(["broken-link", "two-active"])(
    "does not select an arbitrary task for %s",
    async (mode) => {
      const f = partnerProgressFixture();
      if (mode === "broken-link")
        f.state.assignments[0]!.vehicleId = "different-vehicle";
      else {
        f.state.tasks.push({
          ...f.state.tasks[0]!,
          taskId: "second-task",
          assignmentId: "second-assignment",
        });
        f.state.assignments.push({
          ...f.state.assignments[0]!,
          taskId: "second-task",
          assignmentId: "second-assignment",
        });
      }
      expect((await f.read()).data.progress).toMatchObject({
        availability: "unavailable",
        reason: "inconsistent_context",
        currentTask: null,
        driver: null,
        vehicle: null,
      });
    },
  );

  it.each([
    [90000, 100, "fresh"],
    [90001, 20, "stale"],
    [0, 101, "low_accuracy"],
    [0, null, "fresh"],
  ] as const)(
    "uses existing GPS semantics age=%s accuracy=%s",
    async (age, accuracy, expected) => {
      const f = partnerProgressFixture();
      const stamp = new Date(f.now - age).toISOString();
      Object.assign(f.state.location!, {
        recorded_at: stamp,
        updated_at: stamp,
        accuracy_m: accuracy,
      });
      Object.assign(f.state.event, {
        recorded_at: stamp,
        received_at: stamp,
        accuracy_m: accuracy,
      });
      const location = (await f.read()).data.progress.location;
      expect(location.status).toBe(expected);
      expect(location.position).toEqual(
        expected === "fresh" ? { lat: 25, lng: 121 } : null,
      );
    },
  );

  it.each(["task_id", "vehicle_id", "driver_id", "received_at"] as const)(
    "does not borrow the wrong telemetry %s",
    async (field) => {
      const f = partnerProgressFixture();
      f.state.event[field] =
        field === "received_at" ? "2026-11-12T07:59:59.000Z" : "unrelated";
      expect((await f.read()).data.progress.location).toMatchObject({
        status: "context_mismatch",
        position: null,
      });
    },
  );

  it("distinguishes absent telemetry and durable display facts from source failures", async () => {
    const f = partnerProgressFixture();
    f.state.location = null;
    f.state.vehicle = null;
    f.state.profile = null;
    expect((await f.read()).data.progress).toMatchObject({
      driver: { driverSurname: null },
      vehicle: { plateNo: null },
      location: { status: "missing", position: null },
    });
    f.state.failure = new Error("real read unavailable");
    await expect(f.read()).rejects.toBe(f.state.failure);
  });

  it("clears a previously read surname when the persisted profile has been removed", async () => {
    const f = partnerProgressFixture();
    expect((await f.read()).data.progress.driver?.driverSurname).toBe("林");
    f.state.profile = null;
    expect((await f.read()).data.progress.driver?.driverSurname).toBeNull();
    expect(JSON.stringify((await f.read()).data.progress)).not.toContain(
      "Do Not Infer",
    );
  });

  it.each([
    "partnerId",
    "partnerProgramId",
    "partnerEntrySlug",
    "tenantId",
    "drtsPassengerId",
  ] as const)(
    "keeps the original %s ownership rule before progress reads",
    async (field) => {
      const f = partnerProgressFixture();
      await expect(
        f.read({ ...f.identity, [field]: "another-scope" }),
      ).rejects.toMatchObject({ code: "PARTNER_SCOPE_MISMATCH" });
      expect(
        f.query.mock.calls.every(
          ([sql]) =>
            !sql.includes("jsonb_build_object") &&
            !sql.includes("reg.phase1") &&
            !sql.includes("driver_location"),
        ),
      ).toBe(true);
    },
  );

  it("rechecks the aggregate's newer owner before reading its driver or vehicle", async () => {
    const f = partnerProgressFixture();
    f.state.contextOrder = {
      ...f.state.order,
      partnerProgramId: "changed-owner",
    };
    await expect(f.read()).rejects.toMatchObject({
      code: "PARTNER_SCOPE_MISMATCH",
    });
    expect(f.query.mock.calls.some(([sql]) => sql.includes("reg.phase1"))).toBe(
      false,
    );
  });

  it("does not call a missing aggregate a known unassigned trip", async () => {
    const f = partnerProgressFixture();
    f.state.contextMissing = true;
    await expect(f.read()).rejects.toMatchObject({
      code: "PARTNER_PROGRESS_CONTEXT_UNAVAILABLE",
    });
  });

  it("never borrows cached display or tracking facts when the registry reader is unavailable", async () => {
    const f = partnerProgressFixture();
    Reflect.set(f.service, "receiptRegistryRepository", undefined);
    expect((await f.read()).data.progress).toMatchObject({
      availability: "available",
      currentTask: { taskId: "SIM-progress-task" },
      driver: { driverSurname: null },
      vehicle: { plateNo: null },
      location: { status: "unavailable", position: null },
    });
    expect(
      f.query.mock.calls.some(
        ([sql]) =>
          sql.includes("reg.phase1") || sql.includes("driver_location"),
      ),
    ).toBe(false);
  });

  it("keeps progress unavailable when no durable adapter exists", async () => {
    const f = partnerProgressFixture();
    Reflect.set(f.service, "ownedMobilityRepository", undefined);
    expect((await f.read()).data.progress).toMatchObject({
      availability: "unavailable",
      reason: "source_unavailable",
      currentTask: null,
      location: { status: "unavailable", position: null },
    });
  });
});

// R2: the old read callable exists and returns valid A, but cannot hide broken B.
describe("normal partner progress accounts for every live tuple", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    "orphan-task",
    "broken-second-pair",
    "orphan-assignment",
    "orphan-completed-task",
    "orphan-completed-assignment",
  ] as const)(
    "keeps a complete A unavailable when the same order also has %s",
    async (shape) => {
      const f = partnerProgressFixture();
      const taskB = {
        ...f.state.tasks[0]!,
        taskId: "SIM-second-task",
        assignmentId: "SIM-second-assignment",
        driverId: "SIM-second-driver",
        vehicleId: "SIM-second-vehicle",
      };
      const assignmentB = {
        ...f.state.assignments[0]!,
        taskId: taskB.taskId,
        assignmentId: taskB.assignmentId,
        driverId: taskB.driverId,
        vehicleId: taskB.vehicleId,
      };
      if (shape === "orphan-completed-task") taskB.status = "completed";
      if (shape === "orphan-completed-assignment")
        assignmentB.status = "completed";
      if (
        shape !== "orphan-assignment" &&
        shape !== "orphan-completed-assignment"
      )
        f.state.tasks.push(taskB);
      if (shape !== "orphan-task" && shape !== "orphan-completed-task")
        f.state.assignments.push(assignmentB);
      if (shape === "broken-second-pair")
        assignmentB.driverId = "SIM-mismatched-driver";
      const result = await f.read();
      expect(result.data.progress).toMatchObject({
        availability: "unavailable",
        reason: "inconsistent_context",
        currentTask: null,
        driver: null,
        vehicle: null,
        location: { status: "unavailable", position: null },
      });
      expect(
        f.query.mock.calls.some(
          ([sql]) =>
            sql.includes("reg.phase1") || sql.includes("driver_location"),
        ),
      ).toBe(false);
    },
  );

  it.each(["cancelled", "rejected"] as const)(
    "ignores an old %s pair while reading the one real current A",
    async (status) => {
      const f = partnerProgressFixture();
      const oldTask = {
        ...f.state.tasks[0]!,
        taskId: "SIM-old-task",
        assignmentId: "SIM-old-assignment",
        driverId: "SIM-old-driver",
        vehicleId: "SIM-old-vehicle",
        status,
      };
      f.state.tasks.unshift(oldTask);
      f.state.assignments.unshift({
        ...f.state.assignments[0]!,
        taskId: oldTask.taskId,
        assignmentId: oldTask.assignmentId,
        driverId: oldTask.driverId,
        vehicleId: oldTask.vehicleId,
        status,
      });
      expect((await f.read()).data.progress).toMatchObject({
        availability: "available",
        currentTask: { taskId: "SIM-progress-task" },
        vehicle: { plateNo: "SIM-DURABLE-PLATE" },
      });
    },
  );
});

const AIRPORT_ROUTE_SIM_HOME = { lat: 25.033964, lng: 121.564468 };
const AIRPORT_ROUTE_SIM_AIRPORT = { lat: 25.0797, lng: 121.2342 };
const AIRPORT_ROUTE_SIM_OTHER_CITY = { lat: 25.06, lng: 121.58 };
const AIRPORT_ROUTE_SIM_CONTEXT = {
  actorId: "unit-airport-coverage-operator",
  actorType: "platform_admin" as const,
};

// External airport identity/operating-area facts are explicit SIM. These are
// normal service mutations; neither geometry nor route business logic is stubbed.
async function createAirportRouteAreas(
  areas = new ServiceAreaService(),
  airportOptions: {
    metadata?: Record<string, unknown>;
    products?: ("credit_card_airport_transfer" | "taxi_realtime")[];
    effectiveFrom?: string;
    effectiveUntil?: string | null;
    publish?: boolean;
  } = {},
) {
  const cityGeometry = areas
    .listServiceAreas()
    .find((area) => area.areaCode === "TAIPEI_CORE")!.geometry;
  const city = await areas.createServiceArea(
    {
      areaCode: "UNIT_SIM_AIRPORT_CITY",
      displayName: "Explicit SIM airport-product city coverage",
      geometry: cityGeometry,
      serviceProductTypes: ["credit_card_airport_transfer"],
      effectiveFrom: "2020-01-01T00:00:00.000Z",
      metadata: { externalFacts: "SIM" },
    },
    AIRPORT_ROUTE_SIM_CONTEXT,
  );
  await areas.publishServiceArea(
    city.record.serviceAreaId,
    {},
    AIRPORT_ROUTE_SIM_CONTEXT,
  );
  const airport = await areas.createServiceArea(
    {
      areaCode: "UNIT_SIM_AIRPORT_IDENTITY",
      displayName: "Explicit SIM airport identity boundary",
      geometry: {
        type: "circle",
        center: AIRPORT_ROUTE_SIM_AIRPORT,
        radiusMeters: 6500,
      },
      serviceProductTypes: airportOptions.products ?? [
        "credit_card_airport_transfer",
      ],
      effectiveFrom: airportOptions.effectiveFrom ?? "2020-01-01T00:00:00.000Z",
      effectiveUntil: airportOptions.effectiveUntil ?? null,
      metadata: airportOptions.metadata ?? {
        airportIataCode: "TPE",
        externalFacts: "SIM",
      },
    },
    AIRPORT_ROUTE_SIM_CONTEXT,
  );
  if (airportOptions.publish !== false) {
    await areas.publishServiceArea(
      airport.record.serviceAreaId,
      {},
      AIRPORT_ROUTE_SIM_CONTEXT,
    );
  }
  return { areas, city: city.record, airport: airport.record };
}

async function readActualAirportPreview(
  areas: ServiceAreaService,
  pickup: { lat: number; lng: number },
  dropoff: { lat: number; lng: number },
  direction: "pickup" | "dropoff",
) {
  // Reflect.construct also runs on the old real GeoService constructor: an old
  // caller missing the new response field fails an assertion, not an import.
  const geo = Reflect.construct(GeoService, [
    new MockGeoProvider(),
    new GeoProviderConfigService({
      NODE_ENV: "test",
      DRTS_ENV: "test",
      MAP_PROVIDER_MODE: "mock",
    }),
    undefined,
    undefined,
    areas,
  ]) as GeoService;
  const response = await new GeoController(geo).route({
    origin: pickup,
    destination: dropoff,
    airportTransfer: { direction },
  } as ComputeGeoRouteCommand & {
    airportTransfer: { direction: "pickup" | "dropoff" };
  });
  expect(response.data).toHaveProperty("serviceAreaEvaluation");
  const result = response.data as typeof response.data & {
    serviceAreaEvaluation: ServiceAreaEvaluationResult;
  };
  expect(result.provider).toBe("mock");
  return result.serviceAreaEvaluation;
}

function airportRouteBookingCommand(
  direction: "pickup" | "dropoff",
  pickup: { lat: number; lng: number },
  dropoff: { lat: number; lng: number },
) {
  return {
    businessDispatchSubtype: "credit_card_airport_transfer" as const,
    direction,
    flightNo: "SIM-AIRPORT-123",
    terminal: "SIM terminal",
    reservationWindowStart: defaultReservationWindowStart(),
    reservationWindowEnd: defaultReservationWindowEnd(),
    pickup: { address: "SIM route pickup", ...pickup },
    dropoff: { address: "SIM route dropoff", ...dropoff },
    passenger: { name: "SIM route rider", phone: "0900000041" },
  };
}

describe("normal airport booking uses the preview route authority", () => {
  for (const scenario of [
    {
      name: "pickup airport-to-city",
      direction: "pickup",
      pickup: AIRPORT_ROUTE_SIM_AIRPORT,
      dropoff: AIRPORT_ROUTE_SIM_HOME,
    },
    {
      name: "dropoff city-to-airport",
      direction: "dropoff",
      pickup: AIRPORT_ROUTE_SIM_HOME,
      dropoff: AIRPORT_ROUTE_SIM_AIRPORT,
    },
  ] as const) {
    it(`creates and reads the same order for ${scenario.name}`, async () => {
      const { areas } = await createAirportRouteAreas();
      const preview = await readActualAirportPreview(
        areas,
        scenario.pickup,
        scenario.dropoff,
        scenario.direction,
      );
      expect(preview.decision).toBe("serviceable");
      const { service } = createOwnedMobilityService({
        serviceAreaService: areas,
      });
      const booking = await service.createTenantBooking(
        airportRouteBookingCommand(
          scenario.direction,
          scenario.pickup,
          scenario.dropoff,
        ),
        "tenant-demo-001",
      );
      const order = service.getOrder(booking.orderId);
      const record = service.getTenantBooking(
        "tenant-demo-001",
        booking.bookingId,
      );
      expect(order).toMatchObject({
        orderId: booking.orderId,
        bookingId: booking.bookingId,
        direction: scenario.direction,
        pickup: scenario.pickup,
        dropoff: scenario.dropoff,
      });
      expect(record).toMatchObject({
        orderId: booking.orderId,
        bookingId: booking.bookingId,
        direction: scenario.direction,
      });
      expect(order.spatialAudit?.serviceAreaEvaluation).toMatchObject({
        decision: "serviceable",
        serviceProductType: "credit_card_airport_transfer",
      });
      expect(
        order.spatialAudit?.serviceAreaEvaluation?.geometryVersionRefs,
      ).toEqual(
        expect.arrayContaining([
          "service_area:UNIT_SIM_AIRPORT_CITY@1",
          "service_area:UNIT_SIM_AIRPORT_IDENTITY@1",
        ]),
      );
      expect(
        order.complianceGates?.find((gate) => gate.gateType === "service_area")
          ?.state,
      ).toBe("clear");
    });
  }

  for (const scenario of [
    {
      name: "pickup with airport only at destination",
      direction: "pickup",
      pickup: AIRPORT_ROUTE_SIM_HOME,
      dropoff: AIRPORT_ROUTE_SIM_AIRPORT,
      code: "AIRPORT_PICKUP_REQUIRED",
    },
    {
      name: "dropoff with airport only at origin",
      direction: "dropoff",
      pickup: AIRPORT_ROUTE_SIM_AIRPORT,
      dropoff: AIRPORT_ROUTE_SIM_HOME,
      code: "AIRPORT_DROPOFF_REQUIRED",
    },
    {
      name: "pickup between two city stops",
      direction: "pickup",
      pickup: AIRPORT_ROUTE_SIM_HOME,
      dropoff: AIRPORT_ROUTE_SIM_OTHER_CITY,
      code: "AIRPORT_PICKUP_REQUIRED",
    },
    {
      name: "dropoff between two city stops",
      direction: "dropoff",
      pickup: AIRPORT_ROUTE_SIM_HOME,
      dropoff: AIRPORT_ROUTE_SIM_OTHER_CITY,
      code: "AIRPORT_DROPOFF_REQUIRED",
    },
  ] as const) {
    it(`rejects ${scenario.name} before publishing a booking`, async () => {
      const { areas } = await createAirportRouteAreas();
      const { service } = createOwnedMobilityService({
        serviceAreaService: areas,
      });
      let failure: unknown;
      try {
        await service.createTenantBooking(
          airportRouteBookingCommand(
            scenario.direction,
            scenario.pickup,
            scenario.dropoff,
          ),
          "tenant-demo-001",
        );
      } catch (error) {
        failure = error;
      }
      // On the old callable this is a real Assertion failure: creation wrongly succeeds.
      expect(failure).toBeInstanceOf(ApiRequestError);
      expect((failure as ApiRequestError).getResponse()).toMatchObject({
        error: { code: scenario.code },
      });
      expect(service.listOrders()).toEqual([]);
    });
  }

  it("keeps a missing-coordinate airport request in the existing manual review path", async () => {
    const { areas } = await createAirportRouteAreas();
    const { service } = createOwnedMobilityService({
      serviceAreaService: areas,
    });
    const booking = await service.createTenantBooking(
      {
        businessDispatchSubtype: "credit_card_airport_transfer",
        direction: "pickup",
        flightNo: "SIM-AIRPORT-MANUAL",
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        pickup: { address: "SIM unresolved airport stop" },
        dropoff: { address: "SIM unresolved home stop" },
        passenger: { name: "SIM manual rider", phone: "0900000041" },
      },
      "tenant-demo-001",
    );
    const order = service.getOrder(booking.orderId);
    expect(
      order.complianceGates?.find((gate) => gate.gateType === "service_area"),
    ).toMatchObject({ state: "review_required", evidenceState: "missing" });
    expect(order.complianceFlags).toContain(
      "service_area_legacy_text_manual_review",
    );
    expect(() =>
      service.dispatchOrder(booking.orderId, { mode: "auto" }),
    ).toThrowError(ApiRequestError);
  });
});

describe("declared airport intent across create, update and persisted legacy reads", () => {
  it.each([undefined, null, "", "sideways"])(
    "rejects missing or invalid airport intent %s before creation even without a map service",
    async (direction) => {
      const { service, auditNotificationService } =
        createOwnedMobilityService();
      const command = {
        ...airportRouteBookingCommand(
          "dropoff",
          AIRPORT_ROUTE_SIM_HOME,
          AIRPORT_ROUTE_SIM_AIRPORT,
        ),
        direction,
      };
      await expect(
        Promise.resolve().then(() =>
          service.createTenantBooking(command as never, "tenant-demo-001"),
        ),
      ).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
        response: { error: { details: { field: "direction" } } },
      });
      expect(service.listOrders()).toEqual([]);
      expect(auditNotificationService.recordAuditLog).not.toHaveBeenCalled();
    },
  );

  it("keeps direction optional for non-airport bookings", async () => {
    const { service } = createOwnedMobilityService();
    const command = airportRouteBookingCommand(
      "dropoff",
      AIRPORT_ROUTE_SIM_HOME,
      AIRPORT_ROUTE_SIM_AIRPORT,
    );
    Reflect.deleteProperty(command, "direction");
    const booking = await service.createTenantBooking(
      { ...command, businessDispatchSubtype: "enterprise_dispatch" },
      "tenant-demo-001",
    );
    expect(service.getOrder(booking.orderId).direction).toBeNull();
  });

  it("rejects a real direction change against the original airport endpoint authority and leaves the old order atomic", async () => {
    const { areas } = await createAirportRouteAreas();
    const { service, auditNotificationService } = createOwnedMobilityService({
      serviceAreaService: areas,
    });
    const booking = await service.createTenantBooking(
      airportRouteBookingCommand(
        "pickup",
        AIRPORT_ROUTE_SIM_AIRPORT,
        AIRPORT_ROUTE_SIM_HOME,
      ),
      "tenant-demo-001",
    );
    const before = service.getOrder(booking.orderId);
    const traceBefore = service.listDispatchTrace(booking.orderId);
    auditNotificationService.recordAuditLog.mockClear();
    await expect(
      Promise.resolve().then(() =>
        service.updateTenantBooking("tenant-demo-001", booking.bookingId, {
          direction: "dropoff",
        }),
      ),
    ).rejects.toMatchObject({ code: "AIRPORT_DROPOFF_REQUIRED" });
    expect(service.getOrder(booking.orderId)).toEqual(before);
    expect(service.listDispatchTrace(booking.orderId)).toEqual(traceBefore);
    expect(auditNotificationService.recordAuditLog).not.toHaveBeenCalled();
  });

  it("re-evaluates a real route change and retains the old spatial snapshot and audit lineage", async () => {
    const { areas } = await createAirportRouteAreas();
    const { service } = createOwnedMobilityService({
      serviceAreaService: areas,
    });
    const booking = await service.createTenantBooking(
      airportRouteBookingCommand(
        "pickup",
        AIRPORT_ROUTE_SIM_AIRPORT,
        AIRPORT_ROUTE_SIM_HOME,
      ),
      "tenant-demo-001",
    );
    const before = service.getOrder(booking.orderId);
    await service.updateTenantBooking("tenant-demo-001", booking.bookingId, {
      direction: "dropoff",
      pickup: { address: "SIM city stop", ...AIRPORT_ROUTE_SIM_HOME },
      dropoff: { address: "SIM airport stop", ...AIRPORT_ROUTE_SIM_AIRPORT },
    });
    const after = service.getOrder(booking.orderId);
    expect(after.spatialAudit?.capturedReason).toBe("booking_update");
    expect(after.spatialAudit?.snapshotId).not.toBe(
      before.spatialAudit?.snapshotId,
    );
    expect(after.spatialAudit?.previousSnapshots).toContainEqual(
      before.spatialAudit,
    );
    expect(after.spatialAudit?.stops).toMatchObject([
      { kind: "pickup", location: AIRPORT_ROUTE_SIM_HOME },
      { kind: "dropoff", location: AIRPORT_ROUTE_SIM_AIRPORT },
    ]);
    expect(after.spatialAudit?.serviceAreaEvaluation?.decision).toBe(
      "serviceable",
    );
    // Returned lineage must not alias the authoritative historical record.
    after.spatialAudit!.previousSnapshots![0]!.reasonCodes.push(
      "MUTATED_HISTORY",
    );
    expect(
      service.getOrder(booking.orderId).spatialAudit?.previousSnapshots?.[0]
        ?.reasonCodes,
    ).not.toContain("MUTATED_HISTORY");
  });

  it("does not reinterpret a notes-only legacy update or identical resent normalized stops", async () => {
    const { areas } = await createAirportRouteAreas();
    const { service } = createOwnedMobilityService({
      serviceAreaService: areas,
    });
    const booking = await service.createTenantBooking(
      airportRouteBookingCommand(
        "dropoff",
        AIRPORT_ROUTE_SIM_HOME,
        AIRPORT_ROUTE_SIM_AIRPORT,
      ),
      "tenant-demo-001",
    );
    const stored = (
      service as unknown as {
        orders: import("@drts/contracts").OwnedOrderRecord[];
      }
    ).orders.find((order) => order.orderId === booking.orderId)!;
    stored.direction = null;
    const snapshot = structuredClone(stored.spatialAudit);
    const evaluate = vi.spyOn(areas, "evaluateAirportTransferRoute");
    const updated = await service.updateTenantBooking(
      "tenant-demo-001",
      booking.bookingId,
      {
        notes: "legacy notes remain legal",
        pickup: { ...stored.pickup, address: `  ${stored.pickup.address}  ` },
        dropoff: { ...stored.dropoff },
      },
    );
    expect(updated.notes).toBe("legacy notes remain legal");
    expect(updated.direction).toBeNull();
    expect(service.getOrder(booking.orderId).spatialAudit).toEqual(snapshot);
    expect(evaluate).not.toHaveBeenCalled();
    const gate = service
      .getOrder(booking.orderId)
      .complianceGates?.find(
        (candidate) => candidate.gateType === "service_area",
      );
    expect(gate).toMatchObject({
      state: "blocked",
      overrideAllowed: false,
      overrideActors: [],
      missingItems: ["airport_transfer_direction"],
    });
    expect(gate?.impacts).toContainEqual(
      expect.objectContaining({ stage: "dispatch", effect: "blocked" }),
    );
    expect(() =>
      service.dispatchOrder(booking.orderId, { mode: "auto" }),
    ).toThrowError(ApiRequestError);
  });

  it("reads a directionless persisted airport order without a snapshot and requires declared intent before route changes", async () => {
    const { areas } = await createAirportRouteAreas();
    const { service } = createOwnedMobilityService({
      serviceAreaService: areas,
    });
    const booking = await service.createTenantBooking(
      airportRouteBookingCommand(
        "dropoff",
        AIRPORT_ROUTE_SIM_HOME,
        AIRPORT_ROUTE_SIM_AIRPORT,
      ),
      "tenant-demo-001",
    );
    const stored = (
      service as unknown as {
        orders: import("@drts/contracts").OwnedOrderRecord[];
      }
    ).orders.find((order) => order.orderId === booking.orderId)!;
    stored.direction = null;
    stored.spatialAudit = null;
    expect(() => service.getOrder(booking.orderId)).not.toThrow();
    expect(() =>
      service.getTenantBooking("tenant-demo-001", booking.bookingId),
    ).not.toThrow();
    await expect(
      Promise.resolve().then(() =>
        service.updateTenantBooking("tenant-demo-001", booking.bookingId, {
          dropoff: {
            address: "different city stop",
            ...AIRPORT_ROUTE_SIM_OTHER_CITY,
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      response: { error: { details: { field: "direction" } } },
    });
    expect(service.getOrder(booking.orderId).direction).toBeNull();
    const cancelled = await service.cancelTenantBooking(
      "tenant-demo-001",
      booking.bookingId,
      { reason: "legacy normal cancellation" },
    );
    expect(cancelled.status).toBe("cancelled");
  });
});

describe("airport route updates use the current effective-window clock", () => {
  it("rejects a changed route after the formerly valid airport identity expires", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
      const { areas } = await createAirportRouteAreas(
        new ServiceAreaService(),
        { effectiveUntil: "2030-01-01T01:00:00.000Z" },
      );
      const { service } = createOwnedMobilityService({
        serviceAreaService: areas,
      });
      const booking = await service.createTenantBooking(
        {
          ...airportRouteBookingCommand(
            "dropoff",
            AIRPORT_ROUTE_SIM_HOME,
            AIRPORT_ROUTE_SIM_AIRPORT,
          ),
          reservationWindowStart: defaultReservationWindowStart(24),
          reservationWindowEnd: defaultReservationWindowEnd(25),
        },
        "tenant-demo-001",
      );
      const before = service.getOrder(booking.orderId);
      vi.setSystemTime(new Date("2030-01-01T02:00:00.000Z"));
      await expect(
        Promise.resolve().then(() =>
          service.updateTenantBooking("tenant-demo-001", booking.bookingId, {
            pickup: {
              address: "SIM changed city pickup",
              lat: 25.034,
              lng: 121.565,
            },
          }),
        ),
      ).rejects.toMatchObject({ code: "AIRPORT_REFERENCE_NOT_CONFIGURED" });
      expect(service.getOrder(booking.orderId)).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });
  it("accepts explicitly resolved stops against an airport identity newly effective at update time", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
      const { areas } = await createAirportRouteAreas(
        new ServiceAreaService(),
        { effectiveFrom: "2030-01-01T01:00:00.000Z" },
      );
      const { service } = createOwnedMobilityService({
        serviceAreaService: areas,
      });
      const booking = await service.createTenantBooking(
        {
          ...airportRouteBookingCommand(
            "dropoff",
            AIRPORT_ROUTE_SIM_HOME,
            AIRPORT_ROUTE_SIM_AIRPORT,
          ),
          pickup: { address: "SIM unresolved city" },
          dropoff: { address: "SIM unresolved airport" },
          reservationWindowStart: defaultReservationWindowStart(24),
          reservationWindowEnd: defaultReservationWindowEnd(25),
        },
        "tenant-demo-001",
      );
      const before = service.getOrder(booking.orderId);
      const evaluationAt = "2030-01-01T02:00:00.000Z";
      vi.setSystemTime(new Date(evaluationAt));
      await service.updateTenantBooking("tenant-demo-001", booking.bookingId, {
        pickup: { address: "SIM resolved city", ...AIRPORT_ROUTE_SIM_HOME },
        dropoff: {
          address: "SIM resolved airport",
          ...AIRPORT_ROUTE_SIM_AIRPORT,
        },
      });
      const after = service.getOrder(booking.orderId);
      expect(after.createdAt).toBe(before.createdAt);
      expect(after.spatialAudit?.capturedAt).toBe(evaluationAt);
      expect(after.spatialAudit?.capturedReason).toBe("booking_update");
      expect(after.spatialAudit?.serviceAreaEvaluation?.decision).toBe(
        "serviceable",
      );
      expect(after.spatialAudit?.previousSnapshots).toContainEqual(
        before.spatialAudit,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("travel selected places reach the existing dispatch task", () => {
  it("rejects invalid places and projects the actual canonical pickup, repeated stops and dropoff in order", async () => {
    const { service } = createOwnedMobilityService({
      enableVehicleEligibility: true,
      candidates: [
        {
          driverId: "drv-demo-004",
          vehicleId: "veh-demo-004",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      serviceProductOverrides: {
        serviceProductType: "travel_agency_transfer",
        displayName: "SIM selected stops",
        timing: "reservation",
        active: true,
        allowedLicenseTypes: ["business_vehicle"],
        defaultBillingMode: "partner_settlement",
        defaultProofRequirements: ["photo"],
      },
    });
    const stop = { address: "SIM actual stop", lat: 25.04, lng: 121.51 };
    const command = {
      businessDispatchSubtype: "travel_agency_transfer" as const,
      pickup: { address: "SIM pickup", lat: 25.01, lng: 121.5 },
      dropoff: { address: "SIM dropoff", lat: 25.06, lng: 121.55 },
      passenger: { name: "SIM Rider", phone: "0900000000" },
      reservationWindowStart: defaultReservationWindowStart(),
      reservationWindowEnd: defaultReservationWindowEnd(),
      partnerBookingDetails: {
        subtype: "travel_agency_transfer" as const,
        groupCode: "SIM-ROUTE",
        groupSize: 1,
        itineraryLink: "https://travel.example.test/route",
        rosterPassengers: ["SIM Rider"],
        meetingPoint: "SIM pickup",
        routeStops: [stop, { ...stop }],
      },
    };
    await expect(async () =>
      service.createTenantBooking(
        {
          ...command,
          partnerBookingDetails: {
            ...command.partnerBookingDetails,
            routeStops: [{ ...stop, lat: 91 }],
          },
        },
        "tenant-demo-001",
      ),
    ).rejects.toMatchObject({
      code: "TRAVEL_ROUTE_STOPS_INVALID",
      response: {
        error: {
          message:
            "routeStops must contain selected places with valid coordinates",
        },
      },
    });
    await expect(async () =>
      service.createTenantBooking(
        {
          ...command,
          businessDispatchSubtype: "insurance_replacement_vehicle",
        },
        "tenant-demo-001",
      ),
    ).rejects.toMatchObject({
      code: "TRAVEL_ROUTE_STOPS_INVALID",
      response: {
        error: { message: "routeStops are only available for travel bookings" },
      },
    });
    const booking = await service.createTenantBooking(
      command,
      "tenant-demo-001",
    );
    const dispatched = await service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = await service.assignDispatch({
      dispatchJobId: dispatched.dispatchJobId,
      vehicleId: "veh-demo-004",
      driverId: "drv-demo-004",
    });
    const task = await service.getDriverTask(assignment.taskId);
    expect(task.routeProvided).toBe(true);
    expect(
      task.waypoints.map(({ sequence, address, lat, lng }) => ({
        sequence,
        address,
        lat,
        lng,
      })),
    ).toEqual([
      { sequence: 0, ...command.pickup },
      { sequence: 1, ...stop },
      { sequence: 2, ...stop },
      { sequence: 3, ...command.dropoff },
    ]);
    expect(
      task.waypoints.every(
        (point) => point.arrivedAt === null && point.departedAt === null,
      ),
    ).toBe(true);
    expect(task.sourcePlatform).toBeNull();
  });
});

// Normal booking and public dispatch entry points use the real license-class
// capability authority. Registry/runtime evaluation remain the existing unit ports;
// these assertions do not claim physical vehicle, HTTP or PG verification.
describe("travel booking load follows current dispatch vehicle capacity", () => {
  function capacityFixture(
    subtype:
      | "travel_agency_transfer"
      | "insurance_replacement_vehicle" = "travel_agency_transfer",
    enableVehicleEligibility = true,
  ) {
    const fixture = createOwnedMobilityService({
      enableVehicleEligibility,
      candidates: [
        {
          driverId: "drv-demo-004",
          vehicleId: "veh-demo-004",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      serviceProductOverrides: {
        serviceProductType: subtype,
        displayName: "SIM booking load",
        timing: "reservation",
        active: true,
        allowedLicenseTypes: ["business_vehicle"],
        defaultBillingMode: "partner_settlement",
        defaultProofRequirements: ["photo"],
      },
      runtimeEligibilityEvaluator: {
        evaluate: vi.fn().mockResolvedValue({
          serviceProductId: "SIM-travel-capacity",
          serviceProductCode: subtype,
          policyVersion: "SIM-existing-runtime-evaluation",
          decision: "eligible",
          hardReasonCodes: [],
          softReasonCodes: [],
          missingRequirements: [],
          locationState: "fresh",
          evaluatedAt: new Date().toISOString(),
        }),
      },
    });
    const controller = new OwnedMobilityController(
      fixture.service,
      {} as never,
    );
    const command = {
      businessDispatchSubtype: subtype,
      pickup: { address: "SIM load pickup", lat: 25.03, lng: 121.51 },
      dropoff: { address: "SIM load dropoff", lat: 25.06, lng: 121.55 },
      passenger: { name: "SIM load rider", phone: "0900000000" },
      reservationWindowStart: defaultReservationWindowStart(),
      reservationWindowEnd: defaultReservationWindowEnd(),
      luggageCount: 4,
      partnerBookingDetails: {
        subtype: "travel_agency_transfer" as const,
        groupCode: "SIM-CAPACITY",
        groupSize: 5,
        itineraryLink: "https://travel.example.test/capacity",
        rosterPassengers: ["SIM A", "SIM B", "SIM C", "SIM D", "SIM E"],
        meetingPoint: "SIM load pickup",
        // Tour declarations neither supply nor enlarge the actual candidate.
        planGroupSize: 40,
        planVehicleSeats: 50,
      },
    };
    const setCapacity = (
      patch: {
        seatCount?: number;
        luggageCapacity?: number;
        conditionallyAllowed?: boolean;
      } | null,
    ) => {
      const authority = fixture.vehicleEligibilityService;
      if (!authority) throw new Error("Capacity authority is not enabled");
      authority.updateMatrix(
        {
          items: authority
            .listMatrix()
            .flatMap((item) =>
              item.licenseType !== "business_vehicle"
                ? [item]
                : patch === null
                  ? []
                  : [{ ...item, ...patch }],
            ),
        },
        {
          actorId: "SIM-capacity-operator",
          actorType: "ops_user",
          tenantId: null,
        },
      );
    };
    return { ...fixture, controller, command, setCapacity };
  }

  it.each([
    {
      name: "five riders and four bags",
      riders: 5,
      bags: 4,
      capacity: 4,
      allowed: true,
    },
    {
      name: "too many riders",
      riders: 6,
      bags: 4,
      capacity: 4,
      allowed: false,
    },
    { name: "too many bags", riders: 5, bags: 5, capacity: 4, allowed: false },
    {
      name: "zero bags with zero luggage capacity",
      riders: 5,
      bags: 0,
      capacity: 0,
      allowed: true,
    },
  ])(
    "$name is evaluated at initial dispatch and both candidate views",
    async ({ riders, bags, capacity, allowed }) => {
      const { service, controller, command, setCapacity } = capacityFixture();
      setCapacity({ luggageCapacity: capacity, conditionallyAllowed: true });
      const booking = await service.createTenantBooking(
        {
          ...command,
          luggageCount: bags,
          partnerBookingDetails: {
            ...command.partnerBookingDetails,
            groupSize: riders,
            rosterPassengers: Array.from(
              { length: riders },
              (_, index) => `SIM capacity rider ${index + 1}`,
            ),
          },
        },
        "tenant-demo-001",
      );
      expect(service.getOrder(booking.orderId)).toMatchObject({
        luggageCount: bags,
        partnerBookingDetails: {
          groupSize: riders,
          planGroupSize: 40,
          planVehicleSeats: 50,
        },
      });
      const dispatch = await service.dispatchOrder(booking.orderId, {
        mode: "auto",
      });
      expect(dispatch.status).toBe(allowed ? "reserved" : "queued");
      for (const includeIneligible of ["false", "true"]) {
        const response = await controller.listDispatchCandidates(
          dispatch.dispatchJobId,
          includeIneligible,
        );
        expect(
          response.data.items.map((candidate) => candidate.vehicleId),
        ).toEqual(allowed ? ["veh-demo-004"] : []);
      }
      if (allowed) {
        const assignment = await service.assignDispatch({
          dispatchJobId: dispatch.dispatchJobId,
          vehicleId: "veh-demo-004",
          driverId: "drv-demo-004",
        });
        expect(await service.getDriverTask(assignment.taskId)).toMatchObject({
          orderId: booking.orderId,
          vehicleId: "veh-demo-004",
          driverId: "drv-demo-004",
        });
      }
    },
  );

  it.each([
    { name: "seats", patch: { seatCount: 4 } },
    { name: "luggage", patch: { luggageCapacity: 3 } },
    { name: "removed canonical capability", patch: null },
  ])(
    "rechecks reduced $name capacity after candidate read before final assignment",
    async ({ patch }) => {
      const {
        service,
        controller,
        command,
        setCapacity,
        vehicleEligibilityService,
      } = capacityFixture();
      const booking = await service.createTenantBooking(
        command,
        "tenant-demo-001",
      );
      const dispatch = await service.dispatchOrder(booking.orderId, {
        mode: "auto",
      });
      expect(dispatch.status).toBe("reserved");
      expect(
        (await controller.listDispatchCandidates(dispatch.dispatchJobId)).data
          .items,
      ).toEqual([expect.objectContaining({ vehicleId: "veh-demo-004" })]);
      setCapacity(patch);
      if (patch === null) {
        expect(
          vehicleEligibilityService?.resolveRuntimeVehicleCapability(
            "veh-demo-004",
          ),
        ).toBeNull();
      }
      // A caller can retain the earlier candidate, so assignment must re-read
      // authority even before the next GET refresh has hidden that candidate.
      await expect(async () =>
        service.assignDispatch({
          dispatchJobId: dispatch.dispatchJobId,
          vehicleId: "veh-demo-004",
          driverId: "drv-demo-004",
        }),
      ).rejects.toMatchObject({
        code: "BOOKING_REQUIREMENTS_NOT_MET",
        status: 409,
      });
      expect(service.getReportingSnapshot().dispatchAssignments).toEqual([]);
      for (const includeIneligible of ["false", "true"]) {
        expect(
          (
            await controller.listDispatchCandidates(
              dispatch.dispatchJobId,
              includeIneligible,
            )
          ).data.items,
        ).toEqual([]);
      }
    },
  );

  it("does not treat a missing capacity authority as satisfying declared travel load", async () => {
    const { service, controller, command } = capacityFixture(
      "travel_agency_transfer",
      false,
    );
    const booking = await service.createTenantBooking(
      command,
      "tenant-demo-001",
    );
    const dispatch = await service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    expect(dispatch.status).toBe("queued");
    expect(
      (await controller.listDispatchCandidates(dispatch.dispatchJobId)).data
        .items,
    ).toEqual([]);
    await expect(async () =>
      service.assignDispatch({
        dispatchJobId: dispatch.dispatchJobId,
        vehicleId: "veh-demo-004",
        driverId: "drv-demo-004",
      }),
    ).rejects.toMatchObject({ code: "BOOKING_REQUIREMENTS_NOT_MET" });
    expect(service.getReportingSnapshot().dispatchAssignments).toEqual([]);
  });

  it.each(["absent", "passengers only", "luggage only"] as const)(
    "preserves legacy %s demand without inventing a missing count",
    async (kind) => {
      const { service, controller, command, setCapacity } = capacityFixture();
      // Missing seats/demand are not inferred from any planned vehicle declaration.
      setCapacity({
        seatCount: kind === "luggage only" ? 1 : 5,
        luggageCapacity: kind === "luggage only" ? 2 : 0,
      });
      const booking = await service.createTenantBooking(
        {
          ...command,
          luggageCount: kind === "luggage only" ? 2 : undefined,
          partnerBookingDetails:
            kind === "passengers only"
              ? command.partnerBookingDetails
              : undefined,
        },
        "tenant-demo-001",
      );
      const dispatch = await service.dispatchOrder(booking.orderId, {
        mode: "auto",
      });
      expect(dispatch.status).toBe("reserved");
      expect(
        (await controller.listDispatchCandidates(dispatch.dispatchJobId)).data
          .items,
      ).toEqual([expect.objectContaining({ vehicleId: "veh-demo-004" })]);
      const assignment = await service.assignDispatch({
        dispatchJobId: dispatch.dispatchJobId,
        vehicleId: "veh-demo-004",
        driverId: "drv-demo-004",
      });
      expect((await service.getDriverTask(assignment.taskId)).orderId).toBe(
        booking.orderId,
      );
    },
  );

  it("preserves a legacy zero-bag booking without requiring a new capacity authority", async () => {
    const { service, controller, command } = capacityFixture(
      "travel_agency_transfer",
      false,
    );
    const booking = await service.createTenantBooking(
      { ...command, partnerBookingDetails: undefined, luggageCount: 0 },
      "tenant-demo-001",
    );
    expect(service.getOrder(booking.orderId).luggageCount).toBe(0);
    const dispatch = await service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    expect(dispatch.status).toBe("reserved");
    expect(
      (await controller.listDispatchCandidates(dispatch.dispatchJobId)).data
        .items,
    ).toEqual([expect.objectContaining({ vehicleId: "veh-demo-004" })]);
    const assignment = await service.assignDispatch({
      dispatchJobId: dispatch.dispatchJobId,
      vehicleId: "veh-demo-004",
      driverId: "drv-demo-004",
    });
    expect((await service.getDriverTask(assignment.taskId)).orderId).toBe(
      booking.orderId,
    );
  });

  it("keeps non-travel luggage outside the new travel capacity comparison", async () => {
    const { service, controller, command } = capacityFixture(
      "insurance_replacement_vehicle",
    );
    const booking = await service.createTenantBooking(
      { ...command, partnerBookingDetails: undefined, luggageCount: 99 },
      "tenant-demo-001",
    );
    const dispatch = await service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    expect(dispatch.status).toBe("reserved");
    expect(
      (await controller.listDispatchCandidates(dispatch.dispatchJobId)).data
        .items,
    ).toEqual([expect.objectContaining({ vehicleId: "veh-demo-004" })]);
    const assignment = await service.assignDispatch({
      dispatchJobId: dispatch.dispatchJobId,
      vehicleId: "veh-demo-004",
      driverId: "drv-demo-004",
    });
    expect((await service.getDriverTask(assignment.taskId)).orderId).toBe(
      booking.orderId,
    );
  });
});

describe("owned travel canonical waypoint visits", () => {
  async function journey() {
    const setup = createOwnedMobilityService({
      enableVehicleEligibility: true,
      candidates: [
        {
          driverId: "drv-demo-004",
          vehicleId: "veh-demo-004",
          etaMinutes: 5,
          operatingArea: "north",
          serviceBuckets: ["business_dispatch"],
        },
      ],
      serviceProductOverrides: {
        serviceProductType: "travel_agency_transfer",
        displayName: "SIM visits",
        timing: "reservation",
        active: true,
        allowedLicenseTypes: ["business_vehicle"],
        defaultBillingMode: "partner_settlement",
        defaultProofRequirements: ["photo"],
      },
    });
    const stop = { address: "SIM repeated stop", lat: 25.04, lng: 121.51 };
    const booking = await setup.service.createTenantBooking(
      {
        businessDispatchSubtype: "travel_agency_transfer",
        pickup: { address: "SIM pickup", lat: 25.01, lng: 121.5 },
        dropoff: { address: "SIM dropoff", lat: 25.06, lng: 121.55 },
        passenger: { name: "SIM Rider", phone: "0900000000" },
        reservationWindowStart: defaultReservationWindowStart(),
        reservationWindowEnd: defaultReservationWindowEnd(),
        partnerBookingDetails: {
          subtype: "travel_agency_transfer",
          groupCode: "SIM-VISITS",
          groupSize: 1,
          itineraryLink: "https://travel.example.test/visits",
          rosterPassengers: ["SIM Rider"],
          meetingPoint: "SIM pickup",
          routeStops: [stop, { ...stop }],
        },
      },
      "tenant-demo-001",
    );
    const dispatched = await setup.service.dispatchOrder(booking.orderId, {
      mode: "auto",
    });
    const assignment = await setup.service.assignDispatch({
      dispatchJobId: dispatched.dispatchJobId,
      vehicleId: "veh-demo-004",
      driverId: "drv-demo-004",
    });
    const taskId = assignment.taskId;
    await setup.service.acceptDriverTask(taskId, {
      acceptedAt: "2026-04-29T12:00:00.000Z",
    });
    await setup.service.departDriverTask(taskId, {
      departedAt: "2026-04-29T12:01:00.000Z",
    });
    await setup.service.arrivedPickup(taskId, {
      arrivedAt: "2026-04-29T12:02:00.000Z",
    });
    await setup.service.startDriverTask(taskId, {
      startedAt: "2026-04-29T12:03:00.000Z",
    });
    return { ...setup, booking, assignment, taskId };
  }
  const arrive = (sequence: number, minute: number) => ({
    waypointSequence: sequence,
    arrivedAt: `2026-04-29T12:${String(minute).padStart(2, "0")}:00.000Z`,
  });
  const leave = (sequence: number, minute: number) => ({
    waypointSequence: sequence,
    departedAt: `2026-04-29T12:${String(minute).padStart(2, "0")}:00.000Z`,
  });

  it("records each repeated stop independently, preserves phase times on retries, and arrives at the destination before real completion", async () => {
    const { service, taskId, booking } = await journey();
    expect(service.getDriverTask(taskId).waypoints[0]).toMatchObject({
      arrivedAt: "2026-04-29T12:02:00.000Z",
      departedAt: "2026-04-29T12:03:00.000Z",
    });
    for (const sequence of [1, 2]) {
      const arrival = arrive(sequence, 4 + (sequence - 1) * 2);
      const departure = leave(sequence, 5 + (sequence - 1) * 2);
      await service.arrivedPickup(taskId, arrival);
      await service.arrivedPickup(taskId, arrive(sequence, 40));
      expect(service.getDriverTask(taskId).waypoints[sequence]?.arrivedAt).toBe(
        arrival.arrivedAt,
      );
      await service.departDriverTask(taskId, departure);
      await service.departDriverTask(taskId, leave(sequence, 41));
      expect(
        service.getDriverTask(taskId).waypoints[sequence]?.departedAt,
      ).toBe(departure.departedAt);
      expect(service.getDriverTask(taskId).status).toBe("on_trip");
    }
    await service.arrivedPickup(taskId, arrive(3, 8));
    const completed = await service.completeDriverTask(
      taskId,
      {
        completedAt: "2026-04-29T12:10:00.000Z",
        actualDistanceKm: 5,
        actualDurationSec: 420,
        proof: { photos: [SAMPLE_PROOF_PHOTO] },
      },
      "SIM-visit-complete",
    );
    expect(completed.status).toBe("completed");
    expect(completed.waypoints[3]).toMatchObject({
      arrivedAt: "2026-04-29T12:08:00.000Z",
      departedAt: null,
    });
    expect(service.getOrder(booking.orderId).status).toBe("completed");
    expect(
      service
        .listDispatchTrace(booking.orderId)
        .filter((x) => x.eventType === "driver.waypoint_arrived"),
    ).toHaveLength(3);
    expect(
      service
        .listDispatchTrace(booking.orderId)
        .filter((x) => x.eventType === "driver.waypoint_departed"),
    ).toHaveLength(2);
  });

  it("rejects skipping, invalid indices, leaving before arrival and false completion without changing any canonical stop", async () => {
    const { service, taskId } = await journey();
    const before = structuredClone(service.getDriverTask(taskId));
    for (const sequence of [-1, 0, 1.5, 2, 4, Number.NaN])
      await expect(
        service.arrivedPickup(taskId, arrive(sequence, 4)),
      ).rejects.toBeInstanceOf(ApiRequestError);
    await expect(
      service.departDriverTask(taskId, leave(1, 4)),
    ).rejects.toBeInstanceOf(ApiRequestError);
    await expect(
      service.departDriverTask(taskId, leave(3, 4)),
    ).rejects.toBeInstanceOf(ApiRequestError);
    await expect(
      service.completeDriverTask(taskId, {
        completedAt: "2026-04-29T12:10:00.000Z",
        actualDistanceKm: 5,
        actualDurationSec: 420,
        proof: { photos: [SAMPLE_PROOF_PHOTO] },
      }),
    ).rejects.toMatchObject({ code: "TRAVEL_WAYPOINTS_INCOMPLETE" });
    expect(service.getDriverTask(taskId)).toEqual(before);
  });

  it("rejects invalid or backwards timestamps and keeps the same reported arrival after concurrent retries", async () => {
    const { service, taskId } = await journey();
    await expect(
      service.arrivedPickup(taskId, {
        waypointSequence: 1,
        arrivedAt: "invalid",
      }),
    ).rejects.toBeInstanceOf(ApiRequestError);
    await expect(
      service.arrivedPickup(taskId, arrive(1, 2)),
    ).rejects.toBeInstanceOf(ApiRequestError);
    await Promise.all([
      service.arrivedPickup(taskId, arrive(1, 4)),
      service.arrivedPickup(taskId, arrive(1, 5)),
    ]);
    expect(service.getDriverTask(taskId).waypoints[1]?.arrivedAt).toBe(
      arrive(1, 4).arrivedAt,
    );
    await expect(
      service.departDriverTask(taskId, leave(1, 3)),
    ).rejects.toBeInstanceOf(ApiRequestError);
    expect(service.getDriverTask(taskId).waypoints[1]?.departedAt).toBeNull();
  });

  it("rejects local visit mutation for forwarded routes and preserves their source timestamps", async () => {
    const { service, taskId } = await journey();
    const task = (service as any).driverTasks.find(
      (x: DriverTaskRecord) => x.taskId === taskId,
    );
    task.sourcePlatform = "SIM-source-platform";
    const before = structuredClone(task.waypoints);
    await expect(
      service.arrivedPickup(taskId, arrive(1, 4)),
    ).rejects.toBeInstanceOf(ApiRequestError);
    await expect(
      service.departDriverTask(taskId, leave(1, 5)),
    ).rejects.toBeInstanceOf(ApiRequestError);
    expect(service.getDriverTask(taskId).waypoints).toEqual(before);
  });

  async function databaseJourney() {
    const setup = await journey();
    const snapshot = setup.service.getReportingSnapshot();
    let durable = structuredClone({
      order: setup.service.getOrder(setup.booking.orderId),
      task: setup.service.getDriverTask(setup.taskId),
      assignment: snapshot.dispatchAssignments.find(
        (x) => x.taskId === setup.taskId,
      )!,
      dispatchJob: snapshot.dispatchJobs.find(
        (x) =>
          x.dispatchJobId ===
          setup.service.getDriverTask(setup.taskId).dispatchJobId,
      )!,
    });
    const state = { failCommit: false, traces: [] as any[] };
    const repository = {
      isEnabled: () => true,
      withTransaction: vi.fn(async (work: (tx: any) => Promise<any>) => {
        const tx = { bundle: structuredClone(durable), traces: [] as any[] };
        const result = await work(tx);
        if (state.failCommit) throw new Error("SIM commit rejected");
        durable = tx.bundle;
        state.traces.push(...tx.traces);
        return result;
      }),
      loadDriverTaskCompletionBundleForUpdate: vi.fn(async (tx: any) =>
        structuredClone(tx.bundle),
      ),
      persistOrderWorkflow: vi.fn(async (tx: any, changes: any) => {
        if (changes.orders?.[0])
          tx.bundle.order = structuredClone(changes.orders[0]);
        if (changes.driverTasks?.[0])
          tx.bundle.task = structuredClone(changes.driverTasks[0]);
        tx.traces.push(...structuredClone(changes.dispatchTraceLogs ?? []));
      }),
      loadOrderActionContext: vi.fn(async () => ({
        orders: [structuredClone(durable.order)],
        driverTasks: [structuredClone(durable.task)],
        dispatchAssignments: [structuredClone(durable.assignment)],
        dispatchJobs: [structuredClone(durable.dispatchJob)],
        dispatchTraceLogs: [],
        dispatchAttempts: [],
        passengerDisclosureSnapshots: [],
      })),
      reportPersistenceFailure: vi.fn(),
    };
    (setup.service as any).ownedMobilityRepository = repository;
    return { ...setup, repository, state, durable: () => durable };
  }

  it("uses the locked durable visit for stale-cache retries and never repeats the trace", async () => {
    const { service, taskId, repository, state, durable } =
      await databaseJourney();
    await service.arrivedPickup(taskId, arrive(1, 4));
    const warm = (service as any).driverTasks.find(
      (x: DriverTaskRecord) => x.taskId === taskId,
    );
    warm.waypoints[1].arrivedAt = null;
    const replay = await service.arrivedPickup(taskId, arrive(1, 5));
    expect(replay.waypoints[1]?.arrivedAt).toBe(arrive(1, 4).arrivedAt);
    expect(durable().task.waypoints[1]?.arrivedAt).toBe(arrive(1, 4).arrivedAt);
    expect(repository.persistOrderWorkflow).toHaveBeenCalledTimes(1);
    expect(state.traces).toHaveLength(1);
  });

  it("does not mutate warm route, order, trace or audit when the visit transaction rolls back", async () => {
    const {
      service,
      taskId,
      booking,
      repository,
      state,
      durable,
      auditNotificationService,
    } = await databaseJourney();
    const before = structuredClone({
      task: service.getDriverTask(taskId),
      order: service.getOrder(booking.orderId),
      traces: service.listDispatchTrace(booking.orderId),
    });
    const auditCount =
      auditNotificationService.recordAuditLog.mock.calls.length;
    state.failCommit = true;
    await expect(service.arrivedPickup(taskId, arrive(1, 4))).rejects.toThrow(
      "SIM commit rejected",
    );
    expect(repository.persistOrderWorkflow).toHaveBeenCalledTimes(1);
    expect({
      task: service.getDriverTask(taskId),
      order: service.getOrder(booking.orderId),
      traces: service.listDispatchTrace(booking.orderId),
    }).toEqual(before);
    expect(durable().task.waypoints[1]?.arrivedAt).toBeNull();
    expect(state.traces).toHaveLength(0);
    expect(auditNotificationService.recordAuditLog.mock.calls.length).toBe(
      auditCount,
    );
  });

  it("rejects corrupt canonical places or assignment/order links within the locked bundle", async () => {
    const { service, taskId, repository, durable } = await databaseJourney();
    const original = structuredClone(durable());
    for (const corrupt of [
      () => {
        durable().task.waypoints[1]!.address = "SIM different stop";
      },
      () => {
        durable().task.waypoints[1]!.lat = 90;
      },
      () => {
        durable().assignment.orderId = "SIM-other-order";
      },
      () => {
        durable().assignment.driverId = "SIM-other-driver";
      },
      () => {
        durable().dispatchJob.orderId = "SIM-other-order";
      },
    ]) {
      Object.assign(durable(), structuredClone(original));
      corrupt();
      await expect(
        service.arrivedPickup(taskId, arrive(1, 4)),
      ).rejects.toBeInstanceOf(ApiRequestError);
    }
    expect(repository.persistOrderWorkflow).not.toHaveBeenCalled();
    expect(service.getDriverTask(taskId).waypoints[1]?.arrivedAt).toBeNull();
  });

  it("guards database completion before proof or settlement writes when required stops are missing", async () => {
    const { service, taskId, repository } = await databaseJourney();
    await expect(
      service.completeDriverTask(taskId, {
        completedAt: "2026-04-29T12:10:00.000Z",
        actualDistanceKm: 5,
        actualDurationSec: 420,
        proof: { photos: [SAMPLE_PROOF_PHOTO] },
      }),
    ).rejects.toMatchObject({ code: "TRAVEL_WAYPOINTS_INCOMPLETE" });
    expect(
      repository.loadDriverTaskCompletionBundleForUpdate,
    ).toHaveBeenCalledTimes(1);
    expect(repository.persistOrderWorkflow).not.toHaveBeenCalled();
    expect(service.getDriverTask(taskId).status).toBe("on_trip");
  });

  it("keeps the normal controller refresh and driver ownership guard before local waypoint commands", async () => {
    const { service, taskId, repository, durable } = await databaseJourney();
    const controller = new OwnedMobilityController(service, {} as never);
    const wrong = {
      realm: "driver",
      actorType: "driver_user",
      actorId: "SIM-other-driver",
    } as BootstrapRequestIdentity;
    await expect(
      controller.arrivePickup(taskId, arrive(1, 4), wrong),
    ).rejects.toMatchObject({ code: "DRIVER_IDENTITY_MISMATCH" });
    expect(repository.persistOrderWorkflow).not.toHaveBeenCalled();
    const warm = (service as any).driverTasks.find(
      (x: DriverTaskRecord) => x.taskId === taskId,
    );
    warm.waypoints = [];
    const warmOrder = (service as any).orders.find(
      (x: any) => x.orderId === durable().order.orderId,
    );
    warmOrder.partnerBookingDetails = undefined;
    const actor = {
      realm: "driver",
      actorType: "driver_user",
      actorId: durable().task.driverId,
    } as BootstrapRequestIdentity;
    const result = await controller.arrivePickup(taskId, arrive(1, 4), actor);
    expect(repository.loadOrderActionContext).toHaveBeenCalledWith({ taskId });
    expect(result.data.waypoints[1]?.arrivedAt).toBe(arrive(1, 4).arrivedAt);
  });
});

describe("DEV-FIX-2F622F45761AA8DE: confirmation window alignment for ordinary_taxi vs multi_taxi_direct and enterprise_dispatch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeScheduledOrderFixture(overrides: Partial<OwnedOrderRecord>) {
    const startMs = Date.now() + 10 * 60_000;
    const startIso = new Date(startMs).toISOString();
    const endIso = new Date(startMs + 30 * 60_000).toISOString();
    return {
      ...buildOrderFixture({
        orderId: `ord-win-${Math.random().toString(36).slice(2)}`,
        orderSource: "phone",
        dispatchSemantics: "reservation",
        timingMode: "scheduled",
        businessDispatchSubtype: null,
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_reservation",
        reservationWindowStart: startIso,
        reservationWindowEnd: endIso,
        reservationHoldStatus: "requested",
        reservationHoldId: "hold-win-test",
        reservationHoldExpiresAt: endIso,
        recordingId: "rec-win-test",
        complianceFlags: ["recording_bound"],
        status: "ready_for_dispatch",
      }),
      ...overrides,
    } as OwnedOrderRecord;
  }

  it("escalates ordinary_taxi taxi_reservation at <= 30m and keeps multi_taxi_direct in redispatch_queue", async () => {
    const baseNow = new Date("2026-12-26T08:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(baseNow);

    const { service } = createOwnedMobilityService({ candidates: [] });
    const ordinaryInside = makeScheduledOrderFixture({
      orderId: "ord-ordinary-inside",
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_reservation",
    });
    const ordinaryExact = makeScheduledOrderFixture({
      orderId: "ord-ordinary-exact",
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_reservation",
      reservationWindowStart: new Date(
        baseNow.getTime() + 30 * 60_000,
      ).toISOString(),
      reservationWindowEnd: new Date(
        baseNow.getTime() + 60 * 60_000,
      ).toISOString(),
    });
    const ordinaryOutside = makeScheduledOrderFixture({
      orderId: "ord-ordinary-outside",
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_reservation",
      reservationWindowStart: new Date(
        baseNow.getTime() + 45 * 60_000,
      ).toISOString(),
      reservationWindowEnd: new Date(
        baseNow.getTime() + 75 * 60_000,
      ).toISOString(),
    });
    const multiTaxiInside = makeScheduledOrderFixture({
      orderId: "ord-multi-inside",
      runtimeProfileCode: "multi_taxi_direct",
      serviceProductCode: "taxi_reservation",
      operatingAuthorizationId: "auth-multi-test",
    });
    const enterpriseInside = makeScheduledOrderFixture({
      orderId: "ord-enterprise-inside",
      orderSource: "portal",
      serviceBucket: "business_dispatch",
      runtimeProfileCode: "business_dispatch",
      serviceProductCode: "enterprise_dispatch",
      businessDispatchSubtype: "enterprise_dispatch",
    });
    (service as unknown as { orders: OwnedOrderRecord[] }).orders = [
      ordinaryInside,
      ordinaryExact,
      ordinaryOutside,
      multiTaxiInside,
      enterpriseInside,
    ];

    try {
      await service.dispatchOrder(ordinaryInside.orderId, { mode: "auto" });
      expect(service.getOrder(ordinaryInside.orderId)).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
      });

      await service.dispatchOrder(ordinaryExact.orderId, { mode: "auto" });
      expect(service.getOrder(ordinaryExact.orderId)).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
      });

      await service.dispatchOrder(ordinaryOutside.orderId, { mode: "auto" });
      expect(service.getOrder(ordinaryOutside.orderId)).toMatchObject({
        status: "redispatch_required",
        reservationHoldStatus: "redispatch_queue",
        exceptionHold: null,
      });

      await service.dispatchOrder(multiTaxiInside.orderId, { mode: "auto" });
      expect(service.getOrder(multiTaxiInside.orderId)).toMatchObject({
        status: "redispatch_required",
        reservationHoldStatus: "redispatch_queue",
        exceptionHold: null,
      });

      await service.dispatchOrder(enterpriseInside.orderId, { mode: "auto" });
      expect(service.getOrder(enterpriseInside.orderId)).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
      });

      // Advance so ordinaryOutside is 20m before pickup; multiTaxiInside stays unescalated.
      vi.setSystemTime(baseNow.getTime() + 25 * 60_000);
      const sweep = await service.runDispatchSchedulerSweep();
      expect(sweep.reservationHoldEscalations).toBe(1);
      expect(service.getOrder(ordinaryOutside.orderId)).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
        exceptionHold: expect.objectContaining({
          reasonCode: "confirmation_window_expired",
        }),
      });
      expect(service.getOrder(multiTaxiInside.orderId)).toMatchObject({
        status: "redispatch_required",
        reservationHoldStatus: "redispatch_queue",
        exceptionHold: null,
      });
    } finally {
      await service.onModuleDestroy();
    }
  });

  it("releases reservationHoldStatus from exception_hold on cancel and clears exception_hold_queue", async () => {
    const baseNow = new Date("2026-12-26T08:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(baseNow);

    const { service } = createOwnedMobilityService({ candidates: [] });
    const order = makeScheduledOrderFixture({
      orderId: "ord-cancel-exception-hold",
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_reservation",
    });
    (service as unknown as { orders: OwnedOrderRecord[] }).orders = [order];

    try {
      await service.dispatchOrder(order.orderId, { mode: "auto" });
      expect(service.getOrder(order.orderId)).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
        queueFamily: "exception_hold_queue",
      });

      const cancelled = await service.cancelOwnedOrder(order.orderId, {
        reason: "passenger cancelled exception_hold reservation",
      });
      expect(cancelled).toMatchObject({
        status: "cancelled",
        reservationHoldStatus: "released",
      });
      expect(cancelled.queueFamily).not.toBe("exception_hold_queue");
      expect(service.listDispatchTrace(order.orderId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            eventType: "reservation.hold.released",
            details: expect.objectContaining({
              reservationHoldId: order.reservationHoldId,
              reason: "order_cancelled",
            }),
          }),
        ]),
      );
      await expect(async () =>
        service.dispatchOrder(order.orderId, { mode: "auto" }),
      ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
    } finally {
      await service.onModuleDestroy();
    }
  });

  it("drains pendingWorkflowWrites in prepareOrderAction before reloading an order after resolveExceptionHold", async () => {
    const baseNow = new Date("2026-12-26T08:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(baseNow);

    const { service } = createOwnedMobilityService({ candidates: [] });
    const order = makeScheduledOrderFixture({
      orderId: "ord-prepare-drain-race",
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_reservation",
    });
    (service as unknown as { orders: OwnedOrderRecord[] }).orders = [order];

    try {
      await service.dispatchOrder(order.orderId, { mode: "auto" });
      expect(service.getOrder(order.orderId)).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
      });

      let persistedOrder: OwnedOrderRecord = structuredClone(
        service.getOrder(order.orderId)!,
      );
      let releasePersist!: () => void;
      let loadCalledBeforePersistSettled = false;
      let persistSettled = false;
      const persistStarted = new Promise<void>((resolveStarted) => {
        const mockRepo = {
          isEnabled: () => true,
          persistChanges: (changes: {
            orders?: readonly OwnedOrderRecord[];
          }) => {
            resolveStarted();
            return new Promise<void>((resolvePersist) => {
              releasePersist = () => {
                if (changes.orders?.[0]) {
                  persistedOrder = structuredClone(changes.orders[0]);
                }
                persistSettled = true;
                resolvePersist();
              };
            });
          },
          reportPersistenceFailure: vi.fn(),
          loadOrderActionContext: vi.fn(async () => {
            if (!persistSettled) {
              loadCalledBeforePersistSettled = true;
            }
            return {
              orders: [structuredClone(persistedOrder)],
              dispatchJobs: [],
              dispatchAttempts: [],
              dispatchAssignments: [],
              driverTasks: [],
              dispatchTraceLogs: [],
              passengerDisclosureSnapshots: [],
            };
          }),
        };
        (
          service as unknown as { ownedMobilityRepository: unknown }
        ).ownedMobilityRepository = mockRepo;
      });

      service.resolveExceptionHold(
        order.orderId,
        {
          resolution: "release_to_dispatch",
          operatorId: "ops-1",
          reason: "manual supply ready",
          traceId: "trace-drain-race",
        },
        {
          authMode: "bootstrap_headers",
          actorType: "ops_user",
          actorId: "ops-1",
          realm: "ops",
          tenantId: null,
          roleFamilies: ["ops"],
          roles: ["ops_dispatcher"],
          scopes: [],
          requestId: "req-drain-race",
        },
      );

      await persistStarted;
      const prepPromise = service.prepareOrderAction({
        orderId: order.orderId,
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(loadCalledBeforePersistSettled).toBe(false);

      releasePersist();
      await prepPromise;

      expect(loadCalledBeforePersistSettled).toBe(false);
      expect(service.getOrder(order.orderId)).toMatchObject({
        status: "ready_for_dispatch",
        reservationHoldStatus: "requested",
      });
    } finally {
      await service.onModuleDestroy();
    }
  });
});
