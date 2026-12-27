import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RESERVATION_HOLD_VALID_TRANSITIONS,
  type BookingQualification,
  type BookingRequirements,
  type OwnedOrderRecord,
} from "@drts/contracts";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../../apps/api/src/modules/callcenter/callcenter.service";
import { DriverProfileService } from "../../../apps/api/src/modules/driver-profile/driver-profile.service";
import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { RegulatoryRegistryService } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { EligibilityContextResolver } from "../../../apps/api/src/modules/vehicle-eligibility/eligibility-context-resolver.service";
import { RuntimeEligibilityEvaluator } from "../../../apps/api/src/modules/vehicle-eligibility/runtime-eligibility-evaluator.service";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import {
  VOICE_RESERVATION_WINDOW_MINUTES,
  newVoiceOrderDefaults,
  prepareVoiceOrder,
  resolveVoiceReservationHold,
  resolveVoiceReservationWindow,
} from "../../../apps/api/src/modules/owned-mobility/voice-order-preparation";
import { buildVoiceBookingResultSmsBody } from "../../../apps/api/src/modules/voice-booking/voice-booking-result-sms";

const SCOPE_ID = "22222222-2222-4222-8222-222222222222";

function makeSnapshot(timingMode: "on_demand" | "scheduled", offsetMs = 2 * 3600_000) {
  const now = Date.now();
  const requestedAt =
    timingMode === "scheduled"
      ? new Date(now + offsetMs).toISOString()
      : new Date(now).toISOString();
  const serviceProductCode =
    timingMode === "scheduled" ? "taxi_reservation" : "taxi_realtime";
  const bookingQualification: BookingQualification = {
    resourceScopeId: SCOPE_ID,
    scopeVersion: 1,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode,
    requestedAt,
    timeZone: "Asia/Taipei",
    timingMode,
    pickup: {
      address: { address: "台北市中山區測試上車點", lat: 25.055, lng: 121.525 },
    } as BookingQualification["pickup"],
    dropoff: {
      address: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    } as BookingQualification["dropoff"],
    serviceArea: {
      decision: "serviceable",
      serviceProductType: serviceProductCode,
      evaluatedAt: new Date(now).toISOString(),
      stops: [
        {
          kind: "pickup",
          location: { lat: 25.055, lng: 121.525 },
          serviceAreaCodes: ["TAIPEI_CORE"],
          policyCodes: [],
          geometryVersionRefs: ["service_area:TAIPEI_CORE:v1"],
          decision: "serviceable",
          reasonCodes: [],
          reasonMessages: [],
        },
        {
          kind: "dropoff",
          location: { lat: 25.0375, lng: 121.5637 },
          serviceAreaCodes: ["TAIPEI_CORE"],
          policyCodes: [],
          geometryVersionRefs: ["service_area:TAIPEI_CORE:v1"],
          decision: "serviceable",
          reasonCodes: [],
          reasonMessages: [],
        },
      ],
      serviceAreaCodes: ["TAIPEI_CORE"],
      geometryVersionRefs: ["service_area:TAIPEI_CORE:v1"],
      reasonCodes: [],
      reasonMessages: [],
    } as BookingQualification["serviceArea"],
    validatedAt: new Date(now).toISOString(),
    validUntil: new Date(now + 180_000).toISOString(),
  };
  const bookingRequirements: BookingRequirements = {
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard",
    requiredCapabilities: [],
    bookerContact: { name: "Voice Caller", phone: "0912345678" },
    passengerContact: { name: "Voice Caller", phone: "0912345678" },
    driverContactRole: "passenger",
    policyVersion: "scope-v1",
    validationReference: "prop_hold",
  };
  return { bookingQualification, bookingRequirements };
}

function makeOwnedMobility(withSupply: boolean) {
  const auditService = new AuditNotificationService();
  const callcenterService = new CallcenterService(auditService);
  const events = new OpsDispatchEventsService(new EventEmitter() as never);
  const driverProfile = new DriverProfileService(auditService);
  const registry = new RegulatoryRegistryService(events, auditService, driverProfile);
  if (withSupply) {
    registry.getEligibleCandidates = () => [
      {
        driverId: "drv-hold-1",
        vehicleId: "veh-hold-1",
        etaMinutes: 5,
        operatingArea: "taipei",
        serviceBuckets: ["standard_taxi"],
        currentLocation: null,
      },
    ];
    registry.getVehicleDispatchability = () => true;
    registry.getDriverAvailability = () => true;
  } else {
    registry.getEligibleCandidates = () => [];
  }
  return new OwnedMobilityService(
    registry,
    auditService,
    callcenterService,
    new OwnedMobilityTaskEventsService(new EventEmitter() as never),
    events,
  );
}

describe("DEV-FIX-2F622F45761AA8DE: shared voice reservation window & hold pure helpers", () => {
  it("keeps RESERVATION_HOLD_VALID_TRANSITIONS matching origin/dev (including a83b829c)", () => {
    expect(RESERVATION_HOLD_VALID_TRANSITIONS).toEqual({
      none: ["requested"],
      requested: ["released", "redispatch_queue", "exception_hold"],
      released: ["redispatch_queue", "exception_hold"],
      redispatch_queue: ["requested", "released", "exception_hold"],
      exception_hold: ["requested", "released"],
    });
  });

  it("keeps newVoiceOrderDefaults as none/null/null", () => {
    const defaults = newVoiceOrderDefaults();
    expect(defaults.reservationHoldStatus).toBe("none");
    expect(defaults.reservationHoldId).toBeNull();
    expect(defaults.reservationHoldExpiresAt).toBeNull();
  });

  it("derives reservation window (+30 min) for scheduled and nulls for on_demand/invalid", () => {
    const start = "2026-12-26T08:00:00.000Z";
    expect(resolveVoiceReservationWindow("scheduled", start)).toEqual({
      reservationWindowStart: start,
      reservationWindowEnd: new Date(
        Date.parse(start) + VOICE_RESERVATION_WINDOW_MINUTES * 60_000,
      ).toISOString(),
    });
    expect(resolveVoiceReservationWindow("on_demand", start)).toEqual({
      reservationWindowStart: null,
      reservationWindowEnd: null,
    });
    expect(resolveVoiceReservationWindow("scheduled", "not-a-date")).toEqual({
      reservationWindowStart: null,
      reservationWindowEnd: null,
    });
  });

  it("resolves hold fields for create, on_demand<->scheduled change, non-timing edit, and dispatched edit", () => {
    const start = "2026-12-26T08:00:00.000Z";
    const end = "2026-12-26T08:30:00.000Z";
    const newStart = "2026-12-26T10:00:00.000Z";
    const newEnd = "2026-12-26T10:30:00.000Z";

    expect(
      resolveVoiceReservationHold({
        timingMode: "scheduled",
        reservationWindowStart: start,
        reservationWindowEnd: end,
        createHoldId: () => "hold-1",
      }),
    ).toEqual({
      reservationHoldStatus: "requested",
      reservationHoldId: "hold-1",
      reservationHoldExpiresAt: end,
    });

    expect(
      resolveVoiceReservationHold({
        timingMode: "on_demand",
        reservationWindowStart: null,
        reservationWindowEnd: null,
        createHoldId: () => "hold-unused",
      }),
    ).toEqual({
      reservationHoldStatus: "none",
      reservationHoldId: null,
      reservationHoldExpiresAt: null,
    });

    // Undispatched on_demand -> scheduled populates hold
    expect(
      resolveVoiceReservationHold({
        timingMode: "scheduled",
        reservationWindowStart: start,
        reservationWindowEnd: end,
        existing: {
          reservationHoldStatus: "none",
          reservationHoldId: null,
          reservationHoldExpiresAt: null,
        },
        dispatched: false,
        timingChanged: true,
        createHoldId: () => "hold-2",
      }),
    ).toEqual({
      reservationHoldStatus: "requested",
      reservationHoldId: "hold-2",
      reservationHoldExpiresAt: end,
    });

    // Undispatched scheduled -> on_demand clears hold
    expect(
      resolveVoiceReservationHold({
        timingMode: "on_demand",
        reservationWindowStart: null,
        reservationWindowEnd: null,
        existing: {
          reservationHoldStatus: "requested",
          reservationHoldId: "hold-2",
          reservationHoldExpiresAt: end,
        },
        dispatched: false,
        timingChanged: true,
      }),
    ).toEqual({
      reservationHoldStatus: "none",
      reservationHoldId: null,
      reservationHoldExpiresAt: null,
    });

    // Undispatched scheduled -> scheduled time change keeps status & holdId and refreshes expiry
    expect(
      resolveVoiceReservationHold({
        timingMode: "scheduled",
        reservationWindowStart: newStart,
        reservationWindowEnd: newEnd,
        existing: {
          reservationHoldStatus: "requested",
          reservationHoldId: "hold-2",
          reservationHoldExpiresAt: end,
        },
        dispatched: false,
        timingChanged: true,
      }),
    ).toEqual({
      reservationHoldStatus: "requested",
      reservationHoldId: "hold-2",
      reservationHoldExpiresAt: newEnd,
    });

    // Non-timing edit (location/notes) leaves hold unchanged
    expect(
      resolveVoiceReservationHold({
        timingMode: "scheduled",
        reservationWindowStart: start,
        reservationWindowEnd: end,
        existing: {
          reservationHoldStatus: "requested",
          reservationHoldId: "hold-2",
          reservationHoldExpiresAt: end,
        },
        dispatched: false,
        timingChanged: false,
      }),
    ).toEqual({
      reservationHoldStatus: "requested",
      reservationHoldId: "hold-2",
      reservationHoldExpiresAt: end,
    });

    // Dispatched order changing timing never reverts to requested
    const releasedAt = "2026-12-26T07:00:00.000Z";
    expect(
      resolveVoiceReservationHold({
        timingMode: "scheduled",
        reservationWindowStart: newStart,
        reservationWindowEnd: newEnd,
        existing: {
          reservationHoldStatus: "released",
          reservationHoldId: "hold-2",
          reservationHoldExpiresAt: releasedAt,
        },
        dispatched: true,
        timingChanged: true,
      }),
    ).toEqual({
      reservationHoldStatus: "released",
      reservationHoldId: "hold-2",
      reservationHoldExpiresAt: releasedAt,
    });

    // Dispatched on_demand -> scheduled gets a released hold (never none or requested)
    expect(
      resolveVoiceReservationHold({
        timingMode: "scheduled",
        reservationWindowStart: newStart,
        reservationWindowEnd: newEnd,
        existing: {
          reservationHoldStatus: "none",
          reservationHoldId: null,
          reservationHoldExpiresAt: null,
        },
        dispatched: true,
        timingChanged: true,
        createHoldId: () => "hold-dispatched-1",
        releasedAt,
      }),
    ).toEqual({
      reservationHoldStatus: "released",
      reservationHoldId: "hold-dispatched-1",
      reservationHoldExpiresAt: releasedAt,
    });

    // Dispatched on_demand staying on_demand remains none/null/null
    expect(
      resolveVoiceReservationHold({
        timingMode: "on_demand",
        reservationWindowStart: null,
        reservationWindowEnd: null,
        existing: {
          reservationHoldStatus: "none",
          reservationHoldId: null,
          reservationHoldExpiresAt: null,
        },
        dispatched: true,
        timingChanged: false,
      }),
    ).toEqual({
      reservationHoldStatus: "none",
      reservationHoldId: null,
      reservationHoldExpiresAt: null,
    });

    // Dispatched scheduled (released) -> on_demand preserves released hold metadata
    expect(
      resolveVoiceReservationHold({
        timingMode: "on_demand",
        reservationWindowStart: null,
        reservationWindowEnd: null,
        existing: {
          reservationHoldStatus: "released",
          reservationHoldId: "hold-2",
          reservationHoldExpiresAt: releasedAt,
        },
        dispatched: true,
        timingChanged: true,
      }),
    ).toEqual({
      reservationHoldStatus: "released",
      reservationHoldId: "hold-2",
      reservationHoldExpiresAt: releasedAt,
    });

    // Falls back to reservationWindowStart when reservationWindowEnd is null
    expect(
      resolveVoiceReservationHold({
        timingMode: "scheduled",
        reservationWindowStart: start,
        reservationWindowEnd: null,
        createHoldId: () => "hold-3",
      }),
    ).toEqual({
      reservationHoldStatus: "requested",
      reservationHoldId: "hold-3",
      reservationHoldExpiresAt: start,
    });
  });

  it("prepareVoiceOrder populates hold & window for scheduled orders and fixes SMS wording", () => {
    const scheduled = prepareVoiceOrder({
      commandId: "cmd_sched",
      callId: "call_sched",
      intentId: "intent_sched",
      resourceScopeId: SCOPE_ID,
      confirmationId: "conf_sched",
      recordingId: "rec_sched",
      checkpointId: "chk_sched",
      actorId: "actor_sched",
      snapshotHash: "hash_sched",
      snapshot: makeSnapshot("scheduled"),
    });
    expect(scheduled.dispatchSemantics).toBe("reservation");
    expect(scheduled.reservationHoldStatus).toBe("requested");
    expect(scheduled.reservationHoldId).toBeTruthy();
    expect(scheduled.reservationWindowStart).toBe(
      scheduled.bookingQualification?.requestedAt,
    );
    expect(scheduled.reservationWindowEnd).toBe(
      new Date(
        Date.parse(scheduled.reservationWindowStart!) + 30 * 60_000,
      ).toISOString(),
    );
    expect(scheduled.reservationHoldExpiresAt).toBe(
      scheduled.reservationWindowEnd,
    );
    expect(
      buildVoiceBookingResultSmsBody({
        bookingStatus: "succeeded",
        orderId: scheduled.orderId,
        errorCode: null,
        order: scheduled,
      }),
    ).toContain("預約時間 ");

    const realtime = prepareVoiceOrder({
      commandId: "cmd_rt",
      callId: "call_rt",
      intentId: "intent_rt",
      resourceScopeId: SCOPE_ID,
      confirmationId: "conf_rt",
      recordingId: "rec_rt",
      checkpointId: "chk_rt",
      actorId: "actor_rt",
      snapshotHash: "hash_rt",
      snapshot: makeSnapshot("on_demand"),
    });
    expect(realtime.dispatchSemantics).toBe("realtime");
    expect(realtime.reservationHoldStatus).toBe("none");
    expect(realtime.reservationHoldId).toBeNull();
    expect(realtime.reservationHoldExpiresAt).toBeNull();
    expect(realtime.reservationWindowStart).toBeNull();
    expect(realtime.reservationWindowEnd).toBeNull();
  });
});

describe("DEV-FIX-2F622F45761AA8DE: OwnedMobilityService dispatch & cancel on voice scheduled reservation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeQualifiedOwnedMobility(options: {
    withSupply: boolean;
    enableTaxiReservationPolicy?: boolean;
    activateTaxiReservationProduct?: boolean;
    taxiReservationTiming?: "reservation" | "realtime";
    vehicleLicenseType?: "multi_purpose_taxi" | "taxi";
    grantTaxiReservationVehicleCapability?: boolean;
    serviceAreaService?: ServiceAreaService;
    driverDispatchEligible?: boolean;
  }) {
    const nowIso = new Date().toISOString();
    const driverId = "drv-hold-qual-1";
    const vehicleId = "veh-hold-qual-1";
    const licenseType = options.vehicleLicenseType ?? "multi_purpose_taxi";
    const auditService = new AuditNotificationService();
    const callcenterService = new CallcenterService(auditService);
    const events = new OpsDispatchEventsService(new EventEmitter() as never);
    const serviceProductService = new ServiceProductService(
      auditService,
      undefined,
    );
    serviceProductService.upsertRuntimeProfilePolicy({
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
      active: true,
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveUntil: null,
    });
    if (options.activateTaxiReservationProduct) {
      serviceProductService.createServiceProduct({
        serviceProductId: "seed-taxi-reservation",
        serviceProductType: "taxi_reservation",
        displayName: "Taxi Reservation",
        timing: options.taxiReservationTiming ?? "reservation",
        active: true,
        allowedLicenseTypes: ["taxi", "multi_purpose_taxi"],
        meterRequired: true,
        fixedFareAllowed: false,
        defaultBillingMode: "meter",
        defaultProofRequirements: [],
      });
    } else if (options.taxiReservationTiming) {
      serviceProductService.createServiceProduct({
        serviceProductId: "seed-taxi-reservation",
        serviceProductType: "taxi_reservation",
        displayName: "Taxi Reservation",
        timing: options.taxiReservationTiming,
        active: false,
        allowedLicenseTypes: ["taxi", "multi_purpose_taxi"],
        meterRequired: true,
        fixedFareAllowed: false,
        defaultBillingMode: "meter",
        defaultProofRequirements: [],
      });
    }
    if (options.enableTaxiReservationPolicy) {
      serviceProductService.upsertRuntimeProfilePolicy({
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_reservation",
        active: true,
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveUntil: null,
      });
    }
    const drivers = [
      {
        driverId,
        name: "Qualified Voice Driver",
        supportedServiceBuckets: ["standard_taxi"],
        workState: "available",
        licensesValid: true,
        lifecycleStatus: "active",
        eligibilityBlockedReasons: [],
        dispatchEligible: options.driverDispatchEligible ?? true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: nowIso,
        activatedAt: "2026-01-01T00:00:00.000Z",
        suspendedAt: null,
        retiredAt: null,
        profileUpdatedAt: "2026-01-01T00:00:00.000Z",
        deviceBindings: [],
      },
    ];
    const vehicles = [
      {
        vehicleId,
        plateNo: "TDV-0001",
        licenseType,
        operatingArea: "taipei",
        supportedServiceBuckets: ["standard_taxi"],
        dispatchableFlag: true,
        exclusivityApproved: true,
        insuranceStatus: "valid",
        updatedAt: nowIso,
        supplyLifecycle: {
          contract: {
            contractId: "c-hold-1",
            lifecycleStatus: "active",
            startAt: "2026-01-01T00:00:00.000Z",
            endAt: null,
            updatedAt: nowIso,
          },
          insurance: {
            policyId: "p-hold-1",
            lifecycleStatus: "active",
            startAt: "2026-01-01T00:00:00.000Z",
            endAt: null,
            updatedAt: nowIso,
          },
          exclusivity: {
            lifecycleStatus: "approved",
            declarationStatus: "submitted",
            declarationFileId: "d-hold-1",
            reviewStatus: "approved",
            providerName: "DRTS",
            effectiveStart: "2026-01-01T00:00:00.000Z",
            effectiveEnd: null,
            reviewedAt: nowIso,
            updatedAt: nowIso,
          },
          dispatch: {
            eligible: true,
            blockedReasons: [],
            evaluatedAt: nowIso,
          },
          offboarding: {
            status: "none",
            reason: null,
            requestedAt: null,
            effectiveAt: null,
            completedAt: null,
            requestedBy: null,
            debrandingRequired: false,
            debrandingStatus: "not_required",
            debrandingDueAt: null,
            debrandingCompletedAt: null,
            debrandingTicketId: null,
            notes: null,
          },
          lastTrace: null,
        },
      },
    ];
    const candidate = {
      driverId,
      vehicleId,
      etaMinutes: 5,
      operatingArea: "taipei",
      serviceBuckets: ["standard_taxi"],
      currentLocation: {
        driverId,
        lat: 25.055,
        lng: 121.525,
        accuracyM: 15,
        recordedAt: nowIso,
        updatedAt: nowIso,
      },
    };
    const registry = {
      prepareMatchingSuppressions: () => undefined,
      assertCurrentMatchingSuppressionClear: () => undefined,
      hasActiveMatchingSuppression: () => false,
      getEligibleCandidates: () => (options.withSupply ? [candidate] : []),
      getVehicleDispatchability: () => true,
      getDriverAvailability: () => true,
      getVehicleLicenseType: (id: string) =>
        vehicles.find((v) => v.vehicleId === id)?.licenseType ?? null,
      getVehiclePassengerDisclosureProfile: () => null,
      getDriverPublicRegistrationCredential: () => null,
      listDrivers: () => drivers,
      listVehicles: () => vehicles,
      listLatestDriverLocations: () =>
        options.withSupply ? [candidate.currentLocation] : [],
    };
    const vehicleEligibilityService = new VehicleEligibilityService(
      registry as never,
      auditService,
      undefined,
      serviceProductService,
    );
    if (options.grantTaxiReservationVehicleCapability) {
      vehicleEligibilityService.updateMatrix(
        {
          items: vehicleEligibilityService.listMatrix().map((item) =>
            item.licenseType === licenseType
              ? {
                  ...item,
                  supportedProducts: [
                    ...item.supportedProducts,
                    "taxi_reservation",
                  ],
                }
              : item,
          ),
        },
        { actorId: "admin-hold-test", actorType: "platform_admin", tenantId: null },
      );
    }
    const contextResolver = new EligibilityContextResolver(
      registry as never,
      serviceProductService,
      vehicleEligibilityService,
    );
    const runtimeEligibilityEvaluator = new RuntimeEligibilityEvaluator(
      contextResolver,
      auditService,
      undefined,
    );
    const serviceAreaService =
      options.serviceAreaService ?? new ServiceAreaService(undefined, auditService);
    const service = new OwnedMobilityService(
      registry as never,
      auditService,
      callcenterService,
      new OwnedMobilityTaskEventsService(new EventEmitter() as never),
      events,
      undefined,
      undefined,
      vehicleEligibilityService,
      serviceProductService,
      undefined,
      runtimeEligibilityEvaluator,
      undefined,
      undefined,
      serviceAreaService,
    );
    return {
      service,
      driverId,
      vehicleId,
      serviceAreaService,
      serviceProductService,
    };
  }

  function prepareScheduledVoiceOrder(offsetMs: number, idSuffix: string) {
    return prepareVoiceOrder({
      commandId: `cmd_${idSuffix}`,
      callId: `call_${idSuffix}`,
      intentId: `intent_${idSuffix}`,
      resourceScopeId: SCOPE_ID,
      confirmationId: `conf_${idSuffix}`,
      recordingId: `rec_${idSuffix}`,
      checkpointId: `chk_${idSuffix}`,
      actorId: `actor_${idSuffix}`,
      snapshotHash: `hash_${idSuffix}`,
      snapshot: makeSnapshot("scheduled", offsetMs),
    });
  }

  it("assigns eligible supply when taxi_reservation is enabled and transitions hold to released", async () => {
    const { service, driverId, vehicleId } = makeQualifiedOwnedMobility({
      withSupply: true,
      activateTaxiReservationProduct: true,
      enableTaxiReservationPolicy: true,
      grantTaxiReservationVehicleCapability: true,
    });
    const prepared = prepareScheduledVoiceOrder(2 * 3600_000, "assign_ok");
    (service as unknown as { orders: OwnedOrderRecord[] }).orders = [prepared];
    try {
      const result = await service.executeAutoDispatch(prepared.orderId);
      expect(result.status).toBe("offered");
      expect(result.driverId).toBe(driverId);
      expect(result.vehicleId).toBe(vehicleId);
      const updated = service.getOrder(prepared.orderId);
      expect(updated.status).toBe("assigned");
      expect(updated.reservationHoldStatus).toBe("released");
    } finally {
      await service.onModuleDestroy();
    }
  });

  it("rejects scheduled voice dispatch when taxi_reservation is left at default inactive/unconfigured state", async () => {
    // 1. Default: neither runtime policy nor product active
    const defaultFx = makeQualifiedOwnedMobility({
      withSupply: true,
      activateTaxiReservationProduct: false,
      enableTaxiReservationPolicy: false,
      grantTaxiReservationVehicleCapability: true,
    });
    const orderDefault = prepareScheduledVoiceOrder(2 * 3600_000, "default_off");
    (defaultFx.service as unknown as { orders: OwnedOrderRecord[] }).orders = [
      orderDefault,
    ];
    try {
      await expect(
        defaultFx.service.executeAutoDispatch(orderDefault.orderId),
      ).rejects.toMatchObject({ code: "SERVICE_PRODUCT_INACTIVE" });
      expect(() =>
        (
          defaultFx.service as unknown as {
            assertQualifiedVoiceDispatch: (
              order: OwnedOrderRecord,
              dispatchJobId: string,
              vehicleId: string,
              driverId: string,
            ) => void;
          }
        ).assertQualifiedVoiceDispatch(
          orderDefault,
          "job-check",
          defaultFx.vehicleId,
          defaultFx.driverId,
        ),
      ).toThrowError(
        expect.objectContaining({ code: "MULTI_TAXI_SERVICE_PRODUCT_NOT_ALLOWED" }),
      );
    } finally {
      await defaultFx.service.onModuleDestroy();
    }

    // 2. Policy enabled, product still active=false (default) -> VOICE_PRODUCT_HANDOFF_REQUIRED
    const inactiveProductFx = makeQualifiedOwnedMobility({
      withSupply: true,
      activateTaxiReservationProduct: false,
      enableTaxiReservationPolicy: true,
      grantTaxiReservationVehicleCapability: true,
    });
    const orderInactive = prepareScheduledVoiceOrder(
      2 * 3600_000,
      "inactive_prod",
    );
    try {
      expect(() =>
        (
          inactiveProductFx.service as unknown as {
            assertQualifiedVoiceDispatch: (
              order: OwnedOrderRecord,
              dispatchJobId: string,
              vehicleId: string,
              driverId: string,
            ) => void;
          }
        ).assertQualifiedVoiceDispatch(
          orderInactive,
          "job-check",
          inactiveProductFx.vehicleId,
          inactiveProductFx.driverId,
        ),
      ).toThrowError(
        expect.objectContaining({ code: "VOICE_PRODUCT_HANDOFF_REQUIRED" }),
      );
    } finally {
      await inactiveProductFx.service.onModuleDestroy();
    }

    // 3. Policy enabled, product active=true but wrong timing -> VOICE_PRODUCT_HANDOFF_REQUIRED
    const wrongTimingFx = makeQualifiedOwnedMobility({
      withSupply: true,
      activateTaxiReservationProduct: true,
      taxiReservationTiming: "realtime",
      enableTaxiReservationPolicy: true,
      grantTaxiReservationVehicleCapability: true,
    });
    try {
      expect(() =>
        (
          wrongTimingFx.service as unknown as {
            assertQualifiedVoiceDispatch: (
              order: OwnedOrderRecord,
              dispatchJobId: string,
              vehicleId: string,
              driverId: string,
            ) => void;
          }
        ).assertQualifiedVoiceDispatch(
          orderInactive,
          "job-check",
          wrongTimingFx.vehicleId,
          wrongTimingFx.driverId,
        ),
      ).toThrowError(
        expect.objectContaining({ code: "VOICE_PRODUCT_HANDOFF_REQUIRED" }),
      );
    } finally {
      await wrongTimingFx.service.onModuleDestroy();
    }
  });

  it("rejects mismatched qualification/order tuples with VOICE_QUALIFICATION_STALE", async () => {
    const { service, vehicleId, driverId } = makeQualifiedOwnedMobility({
      withSupply: true,
      activateTaxiReservationProduct: true,
      enableTaxiReservationPolicy: true,
      grantTaxiReservationVehicleCapability: true,
    });
    const assertFn = (
      service as unknown as {
        assertQualifiedVoiceDispatch: (
          order: OwnedOrderRecord,
          dispatchJobId: string,
          vehicleId: string,
          driverId: string,
        ) => void;
      }
    ).assertQualifiedVoiceDispatch.bind(service);
    const sched = prepareScheduledVoiceOrder(2 * 3600_000, "stale_base");
    const rt = prepareVoiceOrder({
      commandId: "cmd_stale_rt",
      callId: "call_stale_rt",
      intentId: "intent_stale_rt",
      resourceScopeId: SCOPE_ID,
      confirmationId: "conf_stale_rt",
      recordingId: "rec_stale_rt",
      checkpointId: "chk_stale_rt",
      actorId: "actor_stale_rt",
      snapshotHash: "hash_stale_rt",
      snapshot: makeSnapshot("on_demand"),
    });
    const invalidOrders: OwnedOrderRecord[] = [
      // (reservation, on_demand, taxi_realtime)
      {
        ...rt,
        dispatchSemantics: "reservation",
      },
      // (realtime, scheduled, taxi_reservation)
      {
        ...sched,
        dispatchSemantics: "realtime",
      },
      // (reservation, scheduled, taxi_realtime)
      {
        ...sched,
        serviceProductCode: "taxi_realtime",
        bookingQualification: {
          ...sched.bookingQualification!,
          serviceProductCode: "taxi_realtime",
        },
      },
      // (realtime, on_demand, taxi_reservation)
      {
        ...rt,
        serviceProductCode: "taxi_reservation",
        bookingQualification: {
          ...rt.bookingQualification!,
          serviceProductCode: "taxi_reservation",
        },
      },
      // order.timingMode mismatch
      {
        ...sched,
        timingMode: "on_demand",
      },
      // mutated reservationWindowStart !== qualification.requestedAt
      {
        ...sched,
        reservationWindowStart: new Date(
          Date.parse(sched.reservationWindowStart!) + 15 * 60_000,
        ).toISOString(),
      },
      // non-ordinary_taxi runtimeProfileCode
      {
        ...sched,
        runtimeProfileCode: "multi_taxi_direct",
        bookingQualification: {
          ...sched.bookingQualification!,
          runtimeProfileCode: "multi_taxi_direct" as unknown as "ordinary_taxi",
        },
      },
    ];
    try {
      for (const badOrder of invalidOrders) {
        expect(() =>
          assertFn(badOrder, "job-stale", vehicleId, driverId),
        ).toThrowError(
          expect.objectContaining({ code: "VOICE_QUALIFICATION_STALE" }),
        );
      }
    } finally {
      await service.onModuleDestroy();
    }
  });

  it("evaluates service area at reservation pickup time rather than current wall-clock time", async () => {
    const now = new Date("2026-12-26T08:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const serviceAreaService = new ServiceAreaService();
    const denyStart = "2026-12-26T10:00:00.000Z";
    const denyEnd = "2026-12-26T12:00:00.000Z";
    const createdPolicy = await serviceAreaService.createStopPolicy(
      {
        policyCode: "SCHEDULED_PICKUP_DENY_WINDOW",
        displayName: "Future pickup curb block",
        direction: "pickup",
        effect: "deny",
        geometry: {
          type: "circle",
          center: { lat: 25.055, lng: 121.525 },
          radiusMeters: 200,
        },
        serviceAreaCodes: ["TAIPEI_CORE"],
        serviceProductTypes: ["taxi_reservation"],
        reasonCode: "PICKUP_NOT_ALLOWED",
        reasonMessage: "Pickup restricted during event window.",
        effectiveFrom: denyStart,
        effectiveUntil: denyEnd,
      },
      { actorId: "admin-hold-test", actorType: "platform_admin" },
    );
    await serviceAreaService.publishStopPolicy(
      createdPolicy.record.stopPolicyId,
      {},
      { actorId: "admin-hold-test", actorType: "platform_admin" },
    );

    const { service, vehicleId, driverId } = makeQualifiedOwnedMobility({
      withSupply: true,
      activateTaxiReservationProduct: true,
      enableTaxiReservationPolicy: true,
      grantTaxiReservationVehicleCapability: true,
      serviceAreaService,
    });
    try {
      // Pickup inside the future deny window (2.5h later) -> rejected even though `now` is serviceable
      const blocked = prepareScheduledVoiceOrder(150 * 60_000, "area_blocked");
      expect(() =>
        (
          service as unknown as {
            assertQualifiedVoiceDispatch: (
              order: OwnedOrderRecord,
              dispatchJobId: string,
              vehicleId: string,
              driverId: string,
            ) => void;
          }
        ).assertQualifiedVoiceDispatch(blocked, "job-area", vehicleId, driverId),
      ).toThrow();

      // Pickup outside the future deny window (5h later) -> allowed
      const allowed = prepareScheduledVoiceOrder(300 * 60_000, "area_allowed");
      expect(() =>
        (
          service as unknown as {
            assertQualifiedVoiceDispatch: (
              order: OwnedOrderRecord,
              dispatchJobId: string,
              vehicleId: string,
              driverId: string,
            ) => void;
          }
        ).assertQualifiedVoiceDispatch(allowed, "job-area-ok", vehicleId, driverId),
      ).not.toThrow();
    } finally {
      await service.onModuleDestroy();
    }
  });

  it("still rejects vehicles without taxi_reservation capability and ineligible drivers", async () => {
    const noVehicleCapFx = makeQualifiedOwnedMobility({
      withSupply: true,
      activateTaxiReservationProduct: true,
      enableTaxiReservationPolicy: true,
      grantTaxiReservationVehicleCapability: false,
    });
    const order1 = prepareScheduledVoiceOrder(2 * 3600_000, "no_veh_cap");
    try {
      expect(() =>
        (
          noVehicleCapFx.service as unknown as {
            assertQualifiedVoiceDispatch: (
              order: OwnedOrderRecord,
              dispatchJobId: string,
              vehicleId: string,
              driverId: string,
            ) => void;
          }
        ).assertQualifiedVoiceDispatch(
          order1,
          "job-cap",
          noVehicleCapFx.vehicleId,
          noVehicleCapFx.driverId,
        ),
      ).toThrowError(
        expect.objectContaining({ code: "BOOKING_REQUIREMENTS_NOT_MET" }),
      );
    } finally {
      await noVehicleCapFx.service.onModuleDestroy();
    }

    const ineligibleDriverFx = makeQualifiedOwnedMobility({
      withSupply: true,
      activateTaxiReservationProduct: true,
      enableTaxiReservationPolicy: true,
      grantTaxiReservationVehicleCapability: true,
      driverDispatchEligible: false,
    });
    const order2 = prepareScheduledVoiceOrder(2 * 3600_000, "no_drv_elig");
    try {
      expect(() =>
        (
          ineligibleDriverFx.service as unknown as {
            assertQualifiedVoiceDispatch: (
              order: OwnedOrderRecord,
              dispatchJobId: string,
              vehicleId: string,
              driverId: string,
            ) => void;
          }
        ).assertQualifiedVoiceDispatch(
          order2,
          "job-drv",
          ineligibleDriverFx.vehicleId,
          ineligibleDriverFx.driverId,
        ),
      ).toThrowError(
        expect.objectContaining({ code: "BOOKING_REQUIREMENTS_NOT_MET" }),
      );
    } finally {
      await ineligibleDriverFx.service.onModuleDestroy();
    }
  });

  it("enforces 30-minute confirmation window boundary for ordinary_taxi taxi_reservation and escalates once via scheduler sweep", async () => {
    const baseNow = new Date("2026-12-26T08:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(baseNow);

    const { service } = makeQualifiedOwnedMobility({
      withSupply: false,
      activateTaxiReservationProduct: true,
      enableTaxiReservationPolicy: true,
      grantTaxiReservationVehicleCapability: true,
    });
    try {
      // > 30 min (30m + 1s) -> redispatch_queue
      const outside = prepareScheduledVoiceOrder(
        30 * 60_000 + 1_000,
        "win_out",
      );
      // Exactly 30 min -> exception_hold
      const exact = prepareScheduledVoiceOrder(30 * 60_000, "win_exact");
      // < 30 min (10m) -> exception_hold
      const inside = prepareScheduledVoiceOrder(10 * 60_000, "win_in");
      (service as unknown as { orders: OwnedOrderRecord[] }).orders = [
        outside,
        exact,
        inside,
      ];

      await service.dispatchOrder(outside.orderId, { mode: "auto" });
      expect(service.getOrder(outside.orderId)).toMatchObject({
        status: "redispatch_required",
        reservationHoldStatus: "redispatch_queue",
        exceptionHold: null,
      });

      await service.dispatchOrder(exact.orderId, { mode: "auto" });
      expect(service.getOrder(exact.orderId)).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
        exceptionHold: expect.objectContaining({
          reasonCode: "no_eligible_supply",
        }),
      });

      await service.dispatchOrder(inside.orderId, { mode: "auto" });
      expect(service.getOrder(inside.orderId)).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
        exceptionHold: expect.objectContaining({
          reasonCode: "no_eligible_supply",
        }),
      });

      // Advance `outside` to exactly 30m before pickup -> sweep escalates once only
      vi.setSystemTime(Date.parse(outside.reservationWindowStart!) - 30 * 60_000);
      const sweep1 = await service.runDispatchSchedulerSweep();
      expect(sweep1.reservationHoldEscalations).toBe(1);
      expect(sweep1.failures).toBe(0);
      const escalated = service.getOrder(outside.orderId);
      expect(escalated).toMatchObject({
        status: "exception_hold",
        reservationHoldStatus: "exception_hold",
        exceptionHold: expect.objectContaining({
          reasonCode: "confirmation_window_expired",
        }),
      });
      const holdSnapshot = structuredClone(escalated.exceptionHold);
      const jobCountAfter1 = service
        .getReportingSnapshot()
        .dispatchJobs.filter((j) => j.orderId === outside.orderId).length;

      // Second sweep must be a no-op
      const sweep2 = await service.runDispatchSchedulerSweep();
      expect(sweep2.reservationHoldEscalations).toBe(0);
      expect(sweep2.failures).toBe(0);
      expect(service.getOrder(outside.orderId).exceptionHold).toEqual(
        holdSnapshot,
      );
      expect(
        service
          .getReportingSnapshot()
          .dispatchJobs.filter((j) => j.orderId === outside.orderId).length,
      ).toBe(jobCountAfter1);
    } finally {
      await service.onModuleDestroy();
    }
  });

  it("keeps realtime voice orders unchanged with supply and without supply", async () => {
    const withSupplyFx = makeQualifiedOwnedMobility({
      withSupply: true,
      activateTaxiReservationProduct: false,
      enableTaxiReservationPolicy: false,
    });
    const rtWithSupply = prepareVoiceOrder({
      commandId: "cmd_rt_ok",
      callId: "call_rt_ok",
      intentId: "intent_rt_ok",
      resourceScopeId: SCOPE_ID,
      confirmationId: "conf_rt_ok",
      recordingId: "rec_rt_ok",
      checkpointId: "chk_rt_ok",
      actorId: "actor_rt_ok",
      snapshotHash: "hash_rt_ok",
      snapshot: makeSnapshot("on_demand"),
    });
    (withSupplyFx.service as unknown as { orders: OwnedOrderRecord[] }).orders = [
      rtWithSupply,
    ];
    try {
      const assigned = await withSupplyFx.service.executeAutoDispatch(
        rtWithSupply.orderId,
      );
      expect(assigned.status).toBe("offered");
      expect(withSupplyFx.service.getOrder(rtWithSupply.orderId)).toMatchObject({
        status: "assigned",
        reservationHoldStatus: "none",
      });
    } finally {
      await withSupplyFx.service.onModuleDestroy();
    }

    const noSupplyFx = makeQualifiedOwnedMobility({
      withSupply: false,
    });
    const rtNoSupply = prepareVoiceOrder({
      commandId: "cmd_rt_ns",
      callId: "call_rt_ns",
      intentId: "intent_rt_ns",
      resourceScopeId: SCOPE_ID,
      confirmationId: "conf_rt_ns",
      recordingId: "rec_rt_ns",
      checkpointId: "chk_rt_ns",
      actorId: "actor_rt_ns",
      snapshotHash: "hash_rt_ns",
      snapshot: makeSnapshot("on_demand"),
    });
    (noSupplyFx.service as unknown as { orders: OwnedOrderRecord[] }).orders = [
      rtNoSupply,
    ];
    try {
      const result = await noSupplyFx.service.executeAutoDispatch(
        rtNoSupply.orderId,
      );
      expect(result.status).toBe("no_supply");
      expect(noSupplyFx.service.getOrder(rtNoSupply.orderId)).toMatchObject({
        reservationHoldStatus: "none",
        exceptionHold: null,
      });
    } finally {
      await noSupplyFx.service.onModuleDestroy();
    }
  });

  it("moves hold to redispatch_queue when no supply exists before confirmation window", async () => {
    const svc = makeOwnedMobility(false);
    const prepared = prepareVoiceOrder({
      commandId: "cmd_nosupply",
      callId: "call_nosupply",
      intentId: "intent_nosupply",
      resourceScopeId: SCOPE_ID,
      confirmationId: "conf_nosupply",
      recordingId: "rec_nosupply",
      checkpointId: "chk_nosupply",
      actorId: "actor_nosupply",
      snapshotHash: "hash_nosupply",
      snapshot: makeSnapshot("scheduled"),
    });
    (svc as unknown as { orders: OwnedOrderRecord[] }).orders = [prepared];
    try {
      const job = await svc.dispatchOrder(prepared.orderId, { mode: "auto" });
      expect(job.status).toBe("queued");
      const updated = svc.getOrder(prepared.orderId);
      expect(updated.status).toBe("redispatch_required");
      expect(updated.reservationHoldStatus).toBe("redispatch_queue");
    } finally {
      await svc.onModuleDestroy();
    }
  });

  it("releases hold on cancel and rejects subsequent dispatch", async () => {
    const svc = makeOwnedMobility(true);
    const prepared = prepareVoiceOrder({
      commandId: "cmd_cancel",
      callId: "call_cancel",
      intentId: "intent_cancel",
      resourceScopeId: SCOPE_ID,
      confirmationId: "conf_cancel",
      recordingId: "rec_cancel",
      checkpointId: "chk_cancel",
      actorId: "actor_cancel",
      snapshotHash: "hash_cancel",
      snapshot: makeSnapshot("scheduled"),
    });
    (svc as unknown as { orders: OwnedOrderRecord[] }).orders = [prepared];
    try {
      const cancelled = (await svc.cancelOwnedOrder(prepared.orderId, {
        reason: "passenger cancelled",
      })) as OwnedOrderRecord;
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.reservationHoldStatus).toBe("released");
      await expect(async () =>
        svc.dispatchOrder(prepared.orderId, { mode: "auto" }),
      ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
    } finally {
      await svc.onModuleDestroy();
    }
  });

  it("releases exception_hold on cancel, removes exception_hold_queue classification, and rejects redispatch", async () => {
    const svc = makeOwnedMobility(false);
    const prepared = prepareScheduledVoiceOrder(10 * 60_000, "cancel_ex_hold");
    (svc as unknown as { orders: OwnedOrderRecord[] }).orders = [prepared];
    try {
      await svc.dispatchOrder(prepared.orderId, { mode: "auto" });
      const held = svc.getOrder(prepared.orderId);
      expect(held.status).toBe("exception_hold");
      expect(held.reservationHoldStatus).toBe("exception_hold");
      expect(held.queueFamily).toBe("exception_hold_queue");

      const cancelled = (await svc.cancelOwnedOrder(prepared.orderId, {
        reason: "passenger cancelled in exception_hold",
      })) as OwnedOrderRecord;
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.reservationHoldStatus).toBe("released");
      expect(cancelled.queueFamily).not.toBe("exception_hold_queue");
      expect(cancelled.queueFamily).toBeNull();
      expect(svc.listDispatchTrace(prepared.orderId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            eventType: "reservation.hold.released",
            details: expect.objectContaining({
              reservationHoldId: prepared.reservationHoldId,
              reason: "order_cancelled",
            }),
          }),
        ]),
      );
      await expect(async () =>
        svc.dispatchOrder(prepared.orderId, { mode: "auto" }),
      ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
      await expect(async () =>
        svc.redispatchOrder(prepared.orderId, {
          reasonCode: "retry_after_cancel",
        }),
      ).rejects.toMatchObject({ code: "ORDER_NOT_READY_FOR_DISPATCH" });
    } finally {
      await svc.onModuleDestroy();
    }
  });
});
