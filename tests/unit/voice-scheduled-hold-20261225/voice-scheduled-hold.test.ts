import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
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
      address: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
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
          location: { lat: 25.0478, lng: 121.5191 },
          serviceAreaCodes: ["taipei-metro"],
          policyCodes: [],
          geometryVersionRefs: ["v1"],
          decision: "serviceable",
          reasonCodes: [],
          reasonMessages: [],
        },
        {
          kind: "dropoff",
          location: { lat: 25.0375, lng: 121.5637 },
          serviceAreaCodes: ["taipei-metro"],
          policyCodes: [],
          geometryVersionRefs: ["v1"],
          decision: "serviceable",
          reasonCodes: [],
          reasonMessages: [],
        },
      ],
      serviceAreaCodes: ["taipei-metro"],
      geometryVersionRefs: ["v1"],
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
  it("keeps RESERVATION_HOLD_VALID_TRANSITIONS unchanged", () => {
    expect(RESERVATION_HOLD_VALID_TRANSITIONS).toEqual({
      none: ["requested"],
      requested: ["released", "redispatch_queue", "exception_hold"],
      released: [],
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
  // Note: assigning a driver to a voice-qualified scheduled reservation
  // (`bookingQualification != null`, `dispatchSemantics: "reservation"`,
  // `serviceProductCode: "taxi_reservation"`) is blocked by
  // `owned-mobility.service.ts:15166-15248` (`assertQualifiedVoiceDispatch`),
  // and in-window `exception_hold` is blocked by
  // `owned-mobility.service.ts:14470-14484` (`isWithinConfirmationWindow`).
  // Both are outside this task's `write_scopes` and reproduced in
  // `.local/dev-fix-2f622f45761aa8de/owned-mobility-blockers-repro.jsonl`.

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
});
