import { describe, expect, it, vi } from "vitest";
import type { OwnedOrderRecord, TrustedExecutionContext, VoiceCapabilityTokenClaims } from "@drts/contracts";
import { applyVoiceBookingQualification } from "../../../apps/api/src/modules/owned-mobility/voice-booking-qualification";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

const SID = "55555555-5555-4555-8555-555555555555";
const SCOPE_ID = "66666666-6666-4666-8666-666666666666";
const CALL_ID = "call_r03_qual_test";
const ORDER_ID = "ord_r03_qual_1";

function makeClaims(): VoiceCapabilityTokenClaims {
  return {
    voiceSessionId: SID,
    resourceScopeId: SCOPE_ID,
    lineBindingId: "line_1",
    routeProfileId: "route_1",
    routeProfileVersion: 1,
    leaseEpoch: 1,
    servicePrincipalId: "ai-principal-test",
    audience: "voice-tool-gateway",
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  } as unknown as VoiceCapabilityTokenClaims;
}

function makeTrustedContext(executionRef: string): TrustedExecutionContext {
  return {
    voiceSessionId: SID,
    executionRef,
    turnId: "turn_1",
    sourceUtteranceRefs: ["utt_1"],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
    sessionVersion: 1,
  } as unknown as TrustedExecutionContext;
}

function makeOrder(overrides: Partial<OwnedOrderRecord> = {}): OwnedOrderRecord {
  return {
    orderId: ORDER_ID,
    orderNo: "VOICE-ORD-R03-1",
    orderDomain: "owned",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
    timingMode: "on_demand",
    tenantId: null,
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    status: "created",
    aggregateVersion: 1,
    pickup: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    dropoff: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    passenger: { name: "Voice Caller", phone: "0912345678" },
    bookingId: null,
    bookingType: null,
    etaSnapshot: null,
    callId: CALL_ID,
    recordingId: null,
    reservationWindowStart: null,
    reservationWindowEnd: null,
    recurrenceRule: null,
    modifiableUntil: null,
    cancelableUntil: null,
    bookedBy: null,
    onsiteContact: null,
    costCenter: null,
    vehiclePreference: null,
    benefitReference: null,
    direction: null,
    flightNo: null,
    terminal: null,
    luggageCount: 0,
    notes: null,
    fixedPrice: false,
    quotedFare: null,
    quotedFareSource: null,
    quotedFareRuleVersion: null,
    manualFareOverride: null,
    exceptionHold: null,
    proofRequirements: {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    },
    approvalState: "not_required",
    approvalRequestIds: [],
    complianceFlags: [],
    cancelledAt: null,
    cancelReason: null,
    reservationHoldStatus: "none",
    reservationHoldId: null,
    reservationHoldExpiresAt: null,
    dispatchAttemptCount: 0,
    lastDispatchFailureReason: null,
    noSupplyEscalation: null,
    dispatchTimeout: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      bookerContact: { name: "Voice Caller", phone: "0912345678" },
      passengerContact: { name: "Voice Caller", phone: "0912345678" },
      driverContactRole: "passenger",
      policyVersion: "scope-v1",
      validationReference: "prop_init",
    },
    bookingQualification: {
      resourceScopeId: SCOPE_ID,
      scopeVersion: 1,
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
      requestedAt: new Date().toISOString(),
      timeZone: "Asia/Taipei",
      timingMode: "on_demand",
      pickup: {
        rawText: "台北車站東三門",
        selectedCandidateId: "cand_1",
        entranceId: null,
        address: {
          address: "台北車站東三門",
          lat: 25.0478,
          lng: 121.5191,
          resolvedAt: new Date().toISOString(),
          coordinateSource: "geocoder",
          geocodeConfidence: "high",
        },
        resolutionVersion: "provider:now",
        validUntil: new Date(Date.now() + 110_000).toISOString(),
      },
      dropoff: {
        rawText: "台北市信義區市府路1號",
        selectedCandidateId: "cand_2",
        entranceId: null,
        address: {
          address: "台北市信義區市府路1號",
          lat: 25.0375,
          lng: 121.5637,
          resolvedAt: new Date().toISOString(),
          coordinateSource: "geocoder",
          geocodeConfidence: "high",
        },
        resolutionVersion: "provider:now",
        validUntil: new Date(Date.now() + 110_000).toISOString(),
      },
      serviceArea: {
        decision: "serviceable",
        serviceProductType: "taxi_realtime",
        evaluatedAt: new Date().toISOString(),
        stops: [],
        serviceAreaCodes: [],
        geometryVersionRefs: [],
        reasonCodes: [],
        reasonMessages: [],
      },
      validUntil: new Date(Date.now() + 110_000).toISOString(),
      validatedAt: new Date().toISOString(),
    },
    ...overrides,
  } as OwnedOrderRecord;
}

function makeHarness(options?: {
  locations?: Map<string, Record<string, unknown>>;
}) {
  const intents = new Map<string, Record<string, unknown>>();
  const proposals = new Map<string, Record<string, unknown>>();
  const orders = new Map<string, OwnedOrderRecord>([[ORDER_ID, makeOrder()]]);
  function makeLoc(
    overrides: Partial<Record<string, unknown>> & {
      address: Record<string, unknown>;
    },
  ): Record<string, unknown> {
    return {
      rawText: String(overrides.address.address ?? ""),
      selectedCandidateId: "cand_1",
      entranceId: null,
      resolutionVersion: "provider:now",
      validUntil: new Date(Date.now() + 110_000).toISOString(),
      ...overrides,
      address: {
        resolvedAt: new Date().toISOString(),
        coordinateSource: "geocoder",
        geocodeConfidence: "high",
        ...overrides.address,
      },
    };
  }
  const locations =
    options?.locations ??
    new Map<string, Record<string, unknown>>([
      [
        "loc_pickup_eligible",
        makeLoc({
          address: {
            address: "台北車站東三門",
            lat: 25.0478,
            lng: 121.5191,
          },
          operationalStatus: "eligible",
        }),
      ],
      [
        "loc_dropoff_eligible",
        makeLoc({
          address: {
            address: "台北市信義區市府路1號",
            lat: 25.0375,
            lng: 121.5637,
          },
          operationalStatus: "eligible",
        }),
      ],
      [
        "loc_pickup_needs_input",
        makeLoc({
          address: { address: "台北車站", lat: 25.0478, lng: 121.5191 },
          operationalStatus: "needs_input",
        }),
      ],
      [
        "loc_pickup_ineligible",
        makeLoc({
          address: { address: "禁停路段", lat: 25.01, lng: 121.5 },
          operationalStatus: "ineligible",
        }),
      ],
      [
        "loc_pickup_with_plan",
        makeLoc({
          address: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
          operationalStatus: "eligible",
          pickupPlan: { pickupPointRef: "pp_east3_gate" },
        }),
      ],
    ]);

  const repository = {
    findSessionById: vi.fn(async () => ({
      voiceSessionId: SID,
      callId: CALL_ID,
      resourceScopeId: SCOPE_ID,
      leaseEpoch: 1,
      controlOwner: "ai",
      dialogState: "active",
      sessionVersion: 1,
      inputEpoch: 1,
    })),
    findResourceScopeById: vi.fn(async () => ({
      scopeId: SCOPE_ID,
      status: "active",
      version: 1,
      runtimeMapping: {
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
      },
    })),
    findResolvedLocationByRef: vi.fn(async (_sid: string, ref: string) =>
      locations.get(ref) ?? null,
    ),
    createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => {
      const key = `${input.voiceSessionId}:${input.operationRef}`;
      if (!intents.has(key)) {
        intents.set(key, { intentId: `intent_${intents.size + 1}`, ...input, status: "open" });
      }
      return intents.get(key)!;
    }),
    createProposal: vi.fn(async (input: Record<string, unknown>) => {
      const ref = String(input.proposalRef);
      if (!proposals.has(ref)) {
        proposals.set(ref, { proposalId: `pid_${proposals.size + 1}`, status: "prepared", ...input });
      }
      return proposals.get(ref)!;
    }),
    bindIntentResource: vi.fn(async () => undefined),
    upsertCallResourceLink: vi.fn(async (input: Record<string, unknown>) => input),
    listActiveIdentityGrants: vi.fn(async () => [
      {
        grantRef: "grant_1",
        allowedResourceRefs: [ORDER_ID],
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    ]),
    appendApplicationEvent: vi.fn(async (ev: Record<string, unknown>) => ev),
  };

  const confirmation = {
    presentProposalConfirmation: vi.fn(async ({ proposalRef }: { proposalRef: string }) => {
      const p = proposals.get(proposalRef)!;
      p.status = "awaiting_confirmation";
      return { ok: true as const, confirmationId: `conf_${proposalRef}`, readbackPlaybackId: `pb_${proposalRef}`, proposal: p };
    }),
    respondToProposalConfirmation: vi.fn(
      async (input: {
        proposalRef: string;
        onConfirmed?: (tx: unknown, proposal: Record<string, unknown>, confirmationId: string) => Promise<unknown>;
      }) => {
        const p = proposals.get(input.proposalRef)!;
        p.status = "consumed";
        const confirmationId = `conf_${input.proposalRef}`;
        const executionResult = input.onConfirmed
          ? await input.onConfirmed({}, p, confirmationId)
          : undefined;
        return { ok: true as const, status: "accepted" as const, confirmationId, proposal: p, executionResult };
      },
    ),
  };

  const handoffService = { cancelHandoff: vi.fn(async () => ({ ok: true as const })) };

  const ownedMobility = {
    getOrderForRead: vi.fn(async (id: string) => orders.get(id) ?? null),
    createVoiceOrder: vi.fn(async (order: OwnedOrderRecord) => {
      const qualified = applyVoiceBookingQualification(order, {
        bookingQualification: order.bookingQualification!,
        bookingRequirements: order.bookingRequirements!,
      });
      orders.set(qualified.orderId, qualified);
      return qualified;
    }),
    commitVoiceOrderMutation: vi.fn(
      async (
        id: string,
        _actor: string,
        mutator: (cur: OwnedOrderRecord, ver: number) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
      ) => {
        const current = orders.get(id)!;
        const { order } = mutator(current, current.aggregateVersion ?? 1);
        orders.set(id, order);
        return order;
      },
    ),
    cancelOwnedOrder: vi.fn(async (id: string) => {
      const cur = orders.get(id)!;
      const next = { ...cur, status: "cancelled" as const };
      orders.set(id, next);
      return next;
    }),
  };

  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository as never, handoffService as never),
    undefined,
    undefined,
    {
      sessions: {} as never,
      sessionRepository: {
        findAssertedCallerPhone: vi.fn(async () => "0912345678"),
      } as never,
      contacts: {} as never,
      repository: repository as never,
      drafts: new VoiceBookingDraftService(
        repository as never,
        { resolve: vi.fn() } as never,
        {
          evaluate: vi.fn((cmd: { serviceProductType: string }) => ({
            decision: "serviceable" as const,
            serviceProductType: cmd.serviceProductType,
            evaluatedAt: new Date().toISOString(),
            stops: [
              { kind: "pickup" as const, location: { lat: 25.0478, lng: 121.5191 }, serviceAreaCodes: [], policyCodes: [], geometryVersionRefs: [], decision: "serviceable" as const, reasonCodes: [], reasonMessages: [] },
              { kind: "dropoff" as const, location: { lat: 25.0375, lng: 121.5637 }, serviceAreaCodes: [], policyCodes: [], geometryVersionRefs: [], decision: "serviceable" as const, reasonCodes: [], reasonMessages: [] },
            ],
            serviceAreaCodes: [],
            geometryVersionRefs: [],
            reasonCodes: [],
            reasonMessages: [],
          })),
        } as never,
        {
          getRuntimeServiceProductByType: vi.fn((type: string) => ({
            active: true,
            timing: type === "taxi_reservation" ? "reservation" : "realtime",
            updatedAt: "2026-01-01T00:00:00.000Z",
          })),
          assertRuntimeProfileServiceProductActive: vi.fn(() => ({
            updatedAt: "2026-01-01T00:00:00.000Z",
          })),
        } as never,
      ),
      confirmation: confirmation as never,
      credential: "cred-1",
    },
    undefined,
    undefined,
    {
      ownedMobility: ownedMobility as never,
      complaints: undefined as never,
      paymentRefund: undefined as never,
      callbacks: undefined as never,
      handoffService: handoffService as never,
    },
  );

  const ctx = (executionRef: string, authorizedOrderIds = [ORDER_ID]) => ({
    claims: makeClaims(),
    trustedContext: makeTrustedContext(executionRef),
    authorizedOrderIds,
    signal: new AbortController().signal,
    verifiedCallScope: {
      lineBindingId: "line_1",
      resourceScope: { brandId: "brand_1", runtimeMapping: {} },
    },
  });

  return { ports, ctx, orders, repository };
}

describe("VoiceDomainToolPorts location eligibility (VOICE-R03-QUALIFICATION-REQUALIFY-20261210 finding 3)", () => {
  it("rejects prepare_booking with LOCATION_AMBIGUOUS when the pickup location is needs_input", async () => {
    const h = makeHarness();
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_needs_input",
          dropoff_location_ref: "loc_dropoff_eligible",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("prep_needs_input"),
    );
    expect(prep.outcome).toBe("rejected");
    expect(prep.error_code).toBe("LOCATION_AMBIGUOUS");
  });

  it("rejects prepare_booking with LOCATION_AMBIGUOUS when the pickup location is ineligible", async () => {
    const h = makeHarness();
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_ineligible",
          dropoff_location_ref: "loc_dropoff_eligible",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("prep_ineligible"),
    );
    expect(prep.outcome).toBe("rejected");
    expect(prep.error_code).toBe("LOCATION_AMBIGUOUS");
  });

  it("accepts prepare_booking when both locations are eligible", async () => {
    const h = makeHarness();
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_eligible",
          dropoff_location_ref: "loc_dropoff_eligible",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("prep_eligible"),
    );
    expect(prep.outcome).toBe("ok");
  });

  it("rejects change_booking's pickup_point_ref with LOCATION_AMBIGUOUS when it does not match the resolved location's server-side pickup plan", async () => {
    const h = makeHarness();
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: {
          booking_ref: ORDER_ID,
          changes: {
            pickup_location_ref: "loc_pickup_with_plan",
            pickup_point_ref: "pp_wrong_gate",
          },
        },
      },
      h.ctx("chg_prep_mismatch"),
    );
    expect(prep.outcome).toBe("ok");
    const exec = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
      },
      h.ctx("chg_exec_mismatch"),
    );
    expect(exec.outcome).toBe("rejected");
    expect(exec.error_code).toBe("LOCATION_AMBIGUOUS");
  });

  it("accepts change_booking's pickup_point_ref when it matches the resolved location's server-side pickup plan", async () => {
    const h = makeHarness();
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: {
          booking_ref: ORDER_ID,
          changes: {
            pickup_location_ref: "loc_pickup_with_plan",
            pickup_point_ref: "pp_east3_gate",
          },
        },
      },
      h.ctx("chg_prep_match"),
    );
    expect(prep.outcome).toBe("ok");
    const exec = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
      },
      h.ctx("chg_exec_match"),
    );
    expect(exec.outcome).toBe("ok");
    const updated = h.orders.get(ORDER_ID)!;
    expect(updated.pickup.addressId).toBe("pp_east3_gate");
  });

  it("rejects change_booking when the newly-resolved pickup location is needs_input/ineligible", async () => {
    const h = makeHarness();
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: {
          booking_ref: ORDER_ID,
          changes: { pickup_location_ref: "loc_pickup_ineligible" },
        },
      },
      h.ctx("chg_prep_ineligible"),
    );
    expect(prep.outcome).toBe("ok");
    const exec = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
      },
      h.ctx("chg_exec_ineligible"),
    );
    expect(exec.outcome).toBe("rejected");
    expect(exec.error_code).toBe("LOCATION_AMBIGUOUS");
  });
});
