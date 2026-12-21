/**
 * VOICE-LOCATION-SELECT-GUIDANCE-20261216.
 *
 * `prepare_booking`/`prepare_booking_change` must reject a
 * pickup/dropoff_location_ref that is not an actual, resolved
 * `location_ref` (e.g. a `candidate_ref` or `location_task_ref` the model
 * copied from a `resolve_location` search/refine/select response, or a
 * since-expired one) and must say so with the same
 * `suggested_next_actions: ["resolve_location"]` next step used
 * elsewhere, so the model can recover without a human. The real-call
 * defect (hosted run 49696507468) was exactly this: the backend already
 * rejected the bad ref with `LOCATION_AMBIGUOUS`, but gave the model no
 * pointer back to `resolve_location`.
 *
 * `findResolvedLocationByRef` (the only source of a valid resolved
 * location, keyed by the session + the actual `location_ref` column) is
 * the single repository seam both tools call through
 * (`VoiceDomainToolPorts.findLocationByLocationRef`); a `candidate_ref`,
 * `location_task_ref`, or an expired ref all collapse to that same "not
 * found" result, which is what the double below simulates.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
} from "@drts/contracts";

import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import type { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";

const SESSION_ID = "44444444-4444-4444-4444-444444444444";
const SCOPE_ID = "55555555-5555-5555-5555-555555555555";
const VALID_REF = "locref_select_success";

function claims(): VoiceCapabilityTokenClaims {
  return {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 60,
    servicePrincipalId: "svc-voice-media-worker",
    voiceSessionId: SESSION_ID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: ["session_execute", "address_resolve"],
  };
}

function trustedContext(): TrustedExecutionContext {
  return {
    voiceSessionId: SESSION_ID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    providerConnectionGeneration: 1,
    providerResponseId: "resp-1",
    providerCallId: "call-1",
    executionRef: "exec-1",
    sourceUtteranceRefs: ["utt-1"],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
  };
}

function context(authorizedOrderIds: string[] = []) {
  return {
    claims: claims(),
    trustedContext: trustedContext(),
    authorizedOrderIds,
    verifiedCallScope: null,
    signal: new AbortController().signal,
  };
}

function buildHandoffPorts(): VoiceHandoffToolPorts {
  const repository = {
    findSessionById: vi.fn(async () => null),
  } as unknown as VoiceBookingRepository;
  const handoffService = {
    enqueueWaitingHandoff: vi.fn(),
  } as unknown as VoiceHandoffService;
  return new VoiceHandoffToolPorts(repository, handoffService);
}

function bookingRepositoryDouble() {
  const resolvedLocations = new Map<string, Record<string, unknown>>([
    [
      VALID_REF,
      {
        address: {
          address: "示例市示例路1號",
          normalizedAddress: "示例市示例路1號",
        },
      },
    ],
  ]);
  const repository = {
    findSessionById: vi.fn(async () => ({
      voiceSessionId: SESSION_ID,
      callId: "call-1",
      resourceScopeId: SCOPE_ID,
    })),
    findResolvedLocationByRef: vi.fn(
      async (_sid: string, ref: string) => resolvedLocations.get(ref) ?? null,
    ),
    findResourceScopeById: vi.fn(async () => ({
      scopeId: SCOPE_ID,
      version: 1,
      status: "active",
    })),
    createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => ({
      intentId: "intent-1",
      ...input,
    })),
    createProposal: vi.fn(async (input: Record<string, unknown>) => ({
      proposalId: "pid-1",
      status: "prepared",
      ...input,
    })),
  } as unknown as VoiceBookingRepository;
  return { repository, resolvedLocations };
}

function bookingHarness() {
  const { repository } = bookingRepositoryDouble();
  return {
    sessions: {} as never,
    contacts: {} as never,
    repository,
    drafts: {} as never,
    confirmation: {} as never,
    credential: "test-cred",
  };
}

describe("prepare_booking rejects an unresolved pickup/dropoff_location_ref", () => {
  it("accepts once both refs are real, select-resolved location_refs (regression baseline)", async () => {
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      undefined,
      undefined,
      bookingHarness(),
    );
    const result = await ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: VALID_REF,
          dropoff_location_ref: VALID_REF,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      context(),
    );
    expect(result.outcome).toBe("ok");
    expect(result.data.effect).toBe("create_booking");
    expect(result.suggested_next_actions).toEqual(["present_confirmation"]);
  });

  it.each([
    [
      "a candidate_ref the model copied from a search/refine response",
      "candidate_example_a",
    ],
    [
      "a location_task_ref instead of the select-returned location_ref",
      "loc_pickup_example_1",
    ],
    [
      "an expired/unknown ref (not present in resolved storage)",
      "locref_expired_or_unknown",
    ],
  ])(
    "rejects %s and points back at resolve_location",
    async (_label, badRef) => {
      const ports = new VoiceDomainToolPorts(
        buildHandoffPorts(),
        undefined,
        undefined,
        bookingHarness(),
      );
      const result = await ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: badRef,
            dropoff_location_ref: VALID_REF,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        context(),
      );
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe("LOCATION_AMBIGUOUS");
      expect(result.suggested_next_actions).toEqual(["resolve_location"]);
      expect(result.error_message).toMatch(/mode=select/);
    },
  );
});

describe("prepare_booking_change rejects an unresolved pickup/dropoff_location_ref", () => {
  function changeHarness(orderStatus: string = "created") {
    const { repository } = bookingRepositoryDouble();
    const vehicleEligibility = new VehicleEligibilityService({} as never);
    const ownedMobility = {
      getOrderForRead: vi.fn(async () => ({
        orderId: "order-1",
        status: orderStatus,
        aggregateVersion: 1,
        serviceBucket: "standard_taxi",
        serviceProductCode: "taxi_realtime",
        runtimeProfileCode: "ordinary_taxi",
        luggageCount: 0,
        bookingRequirements: {
          passengerCount: 1,
          luggageCount: 0,
          luggageSize: "standard",
          requiredCapabilities: [],
          bookerContact: { name: "Fixture", phone: "0900000000" },
          passengerContact: { name: "Fixture", phone: "0900000000" },
          driverContactRole: "passenger",
          policyVersion: "fixture-v1",
          validationReference: "fixture-ref",
        },
      })),
    } as unknown as OwnedMobilityService;
    return {
      booking: {
        sessions: {} as never,
        contacts: {} as never,
        repository,
        drafts: {} as never,
        confirmation: {} as never,
        credential: "test-cred",
      },
      domain: {
        ownedMobility,
        vehicleEligibility,
        vehicleMatrix: { loadAll: async () => vehicleEligibility.listMatrix() },
      },
    };
  }

  it("leaves non-location changes unaffected (regression baseline)", async () => {
    const h = changeHarness();
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      undefined,
      undefined,
      h.booking,
      undefined,
      undefined,
      h.domain,
    );
    const result = await ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: { booking_ref: "order-1", changes: { passenger_count: 2 } },
      },
      context(["order-1"]),
    );
    expect(result.outcome).toBe("ok");
  });

  it("accepts a real, select-resolved location_ref change (regression baseline)", async () => {
    const h = changeHarness();
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      undefined,
      undefined,
      h.booking,
      undefined,
      undefined,
      h.domain,
    );
    const result = await ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: {
          booking_ref: "order-1",
          changes: { pickup_location_ref: VALID_REF },
        },
      },
      context(["order-1"]),
    );
    expect(result.outcome).toBe("ok");
  });

  it.each([
    ["a candidate_ref", "candidate_example_a"],
    ["a location_task_ref", "loc_pickup_example_1"],
    ["an expired/unknown ref", "locref_expired_or_unknown"],
  ])(
    "rejects a changes.pickup_location_ref that is %s and points back at resolve_location",
    async (_label, badRef) => {
      const h = changeHarness();
      const ports = new VoiceDomainToolPorts(
        buildHandoffPorts(),
        undefined,
        undefined,
        h.booking,
        undefined,
        undefined,
        h.domain,
      );
      const result = await ports.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: "order-1",
            changes: { pickup_location_ref: badRef },
          },
        },
        context(["order-1"]),
      );
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe("LOCATION_AMBIGUOUS");
      expect(result.suggested_next_actions).toEqual(["resolve_location"]);
    },
  );
});
