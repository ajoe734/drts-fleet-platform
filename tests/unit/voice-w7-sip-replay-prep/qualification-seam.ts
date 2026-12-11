import type {
  BookingQualification,
  BookingRequirements,
  OwnedOrderRecord,
  ResolvedAddressPayload,
} from "@drts/contracts";
import { applyVoiceBookingQualification } from "../../../apps/api/src/modules/owned-mobility/voice-booking-qualification";

/** Pure production mapping and validation only; never creates an order. Geometry
 * serviceability and contacts below are synthetic boundary preconditions. */
export function qualifyPreparedBooking(payload: Record<string, unknown>) {
  const timing = payload.timing as {
    mode: "scheduled" | "on_demand";
    pickup_at?: string;
  };
  const scheduled = timing.mode === "scheduled";
  const requirements: BookingRequirements = {
    passengerCount: Number(payload.passengerCount),
    luggageCount: Number(payload.luggageCount),
    luggageSize: "standard",
    requiredCapabilities:
      payload.requiredCapabilities as BookingRequirements["requiredCapabilities"],
    bookerContact: { name: "synthetic", phone: "synthetic" },
    passengerContact: { name: "synthetic", phone: "synthetic" },
    driverContactRole: "passenger",
    policyVersion: "synthetic-policy",
    validationReference: "synthetic-validation",
  };
  const validUntil = new Date(Date.now() + 60000).toISOString();
  const location = (field: "pickupLocation" | "dropoffLocation") => ({
    rawText: "synthetic",
    selectedCandidateId: "synthetic-provider",
    entranceId: "synthetic-entrance",
    address: (payload[field] as { address: ResolvedAddressPayload }).address,
    resolutionVersion: "1",
    validUntil,
  });
  const qualification: BookingQualification = {
    resourceScopeId: "synthetic-scope",
    scopeVersion: 1,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: scheduled ? "taxi_reservation" : "taxi_realtime",
    requestedAt: timing.pickup_at ?? new Date().toISOString(),
    timeZone: "Asia/Taipei",
    timingMode: timing.mode,
    pickup: location("pickupLocation"),
    dropoff: location("dropoffLocation"),
    validatedAt: new Date().toISOString(),
    validUntil,
    serviceArea: {
      decision: "serviceable",
      serviceProductType: scheduled ? "taxi_reservation" : "taxi_realtime",
      evaluatedAt: new Date().toISOString(),
      stops: [
        {
          kind: "pickup",
          location: { lat: 25.04, lng: 121.51 },
          serviceAreaCodes: ["synthetic"],
          policyCodes: [],
          geometryVersionRefs: [],
          decision: "serviceable",
          reasonCodes: [],
          reasonMessages: [],
        },
      ],
      reasonCodes: [],
      reasonMessages: [],
      policyVersions: {},
      geometryVersionRefs: [],
      serviceable: true,
    },
  };
  const order = {
    orderId: "synthetic-mapping-only",
    orderDomain: "owned",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    dispatchSemantics: scheduled ? "reservation" : "realtime",
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: qualification.serviceProductCode,
    reservationWindowStart: scheduled ? timing.pickup_at : null,
    reservationWindowEnd: null,
  } as OwnedOrderRecord;
  try {
    const output = applyVoiceBookingQualification(order, {
      bookingQualification: qualification,
      bookingRequirements: requirements,
    });
    return { outcome: "qualified" as const, output };
  } catch (error) {
    return {
      outcome: "rejected" as const,
      code: (error as { code: string }).code,
    };
  }
}
