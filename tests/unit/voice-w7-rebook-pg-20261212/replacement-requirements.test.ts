import type {
  BookingQualification,
  BookingRequirements,
  OwnedOrderRecord,
  VoiceResolvedLocation,
} from "@drts/contracts";
import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import {
  OwnedMobilityRepository,
  type OwnedMobilityQueryExecutor,
} from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { newVoiceOrderDefaults } from "../../../apps/api/src/modules/owned-mobility/voice-order-preparation";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import type {
  RebookKeys,
  RebookRows,
} from "../../integration/voice-customer-service/w7-rebook/operation-readback";
import {
  captureReplacementPlan,
  type ReplacementObservation,
} from "../../integration/voice-customer-service/w7-rebook/replacement-requirements";

const keys: RebookKeys = {
  session: { sid: "session", callId: "call", brandId: "brand" },
  originalOrderId: "old",
  original: { intentId: "original", operationRef: "op-original" },
  cancellation: { intentId: "cancel", operationRef: "op_cancel_rebook_1" },
  replacement: { intentId: "create", operationRef: "op_new_rebook_1" },
};
const taskRef = "task_rebook_1";
const callerPhone = "synthetic-caller";
const at = "2026-12-12T01:00:00.000Z";
const validUntil = "2026-12-12T01:02:00.000Z";
const requestedAt = "2026-12-12T03:00:00.000Z";

function location(name: string, lat: number): VoiceResolvedLocation {
  return {
    rawText: name,
    selectedCandidateId: name,
    entranceId: null,
    resolutionVersion: "1",
    validUntil,
    address: {
      address: name,
      lat,
      lng: 121.54,
      coordinateSource: "provider_candidate",
      geocodeConfidence: "exact",
      resolvedAt: at,
    },
  };
}

// Synthetic pre-confirmation input. The current qualification gate sends
// six people or a wheelchair to a human. These are serializer counterexamples,
// not a claim that taxi_reservation supplies an accessible vehicle.
const pickup = location("pickup", 25.05);
const dropoff = location("dropoff", 25.07);
const scope = { resourceScopeId: "scope", scopeVersion: 2 };
const area = new ServiceAreaService().evaluate({
  serviceProductType: "taxi_reservation",
  pickup: pickup.address,
  dropoff: dropoff.address,
  requestedAt,
});
const eligibility = {
  ...scope,
  runtimeProfileCode: "ordinary_taxi",
  serviceProductCode: "taxi_reservation",
  timingMode: "scheduled",
  timeZone: "Asia/Taipei",
  requestedAt,
  pickup,
  dropoff,
  serviceArea: { ...area, evaluatedAt: undefined },
} as const;
const needs: Omit<BookingRequirements, "validationReference"> = {
  passengerCount: 6,
  requiredCapabilities: ["wheelchair"],
  luggageCount: 1,
  luggageSize: "standard",
  bookerContact: { name: "booker", phone: callerPhone },
  passengerContact: { name: "passenger", phone: "synthetic-passenger" },
  driverContactRole: "passenger",
  policyVersion: "voice-v1:2:policy:product",
};

function proposal() {
  const payload = {
    rebook: {
      bookingRef: keys.originalOrderId,
      callId: keys.session.callId,
      product: eligibility.serviceProductCode,
      qualificationHash: computePayloadHash({
        ...eligibility,
        requirements: needs,
        callerPhone,
      }),
    },
    qualificationScope: { ...scope },
    passengerCount: needs.passengerCount,
    requiredCapabilities: [...needs.requiredCapabilities],
    productPreference: "ordinary_taxi",
  };
  return {
    voiceSessionId: keys.session.sid,
    ...keys.replacement,
    taskRef,
    effect: "create_booking",
    status: "prepared",
    resourceRefs: [keys.originalOrderId],
    policyVersion: needs.policyVersion,
    payload,
    payloadHash: computePayloadHash(payload),
  };
}

const plan = captureReplacementPlan(keys, proposal(), callerPhone);

describe("pre-confirmation replacement plan", () => {
  it("retains the selected product and requirements after the proposal changes", () => {
    const p = proposal();
    const captured = captureReplacementPlan(keys, p, callerPhone);
    p.payload.requiredCapabilities.length = 0;
    p.payload.passengerCount = 3;
    p.status = "consumed";
    expect(captured.capabilities).toEqual(["wheelchair"]);
    expect(captured.passengerCount).toBe(6);
    expect(captured.product).toBe("taxi_reservation");
    expect(() => captureReplacementPlan(keys, p, callerPhone)).toThrow(
      "already answered",
    );
  });

  it.each([
    ["wrong intent", { intentId: keys.original.intentId }],
    ["wrong operation", { operationRef: keys.cancellation.operationRef }],
    ["wrong session", { voiceSessionId: "foreign" }],
    ["wrong order", { resourceRefs: ["new"] }],
    ["modified payload", { payloadHash: "stale" }],
  ])("rejects a proposal with %s", (_, change) => {
    expect(() =>
      captureReplacementPlan(keys, { ...proposal(), ...change }, callerPhone),
    ).toThrow();
  });

  it.each([
    { passengerCount: 4 },
    { requiredCapabilities: [] },
    { requiredCapabilities: ["child_seat"] },
    { rebook: { ...proposal().payload.rebook, bookingRef: "new" } },
    { rebook: { ...proposal().payload.rebook, product: "" } },
  ])("rejects a resealed downgrade or misbinding %#", (change) => {
    const p = proposal();
    Object.assign(p.payload, change);
    p.payloadHash = computePayloadHash(p.payload);
    expect(() => captureReplacementPlan(keys, p, callerPhone)).toThrow();
  });
});
