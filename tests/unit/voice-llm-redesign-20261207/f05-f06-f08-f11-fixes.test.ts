import { createCallbackFixture } from "../voice-r03-callback-recipient-20261210/callback-fixture";
import { describe, expect, it, vi } from "vitest";
import type {
  BookingQualification,
  BookingRequirements,
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
} from "@drts/contracts";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ComplaintService } from "../../../apps/api/src/modules/complaint/complaint.service";
import { OwnedOrderVersionConflictError } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { applyVoiceBookingQualification } from "../../../apps/api/src/modules/owned-mobility/voice-booking-qualification";
import { PaymentRefundService } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

const SID = "11111111-1111-4111-8111-111111111111";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";
const CALL_ID = "call_f05_f11_test";
const ORDER_ID = "ord_test_1";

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

function makeOrder(
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  return {
    orderId: ORDER_ID,
    orderNo: "VOICE-ORD-1",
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
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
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
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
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
  };
}

function makeHarness(options?: {
  assertedCallerPhone?: string | null;
  orders?: OwnedOrderRecord[];
  refundGrants?: Array<Record<string, unknown>>;
  extraGrants?: Array<Record<string, unknown>>;
  policyAutoMaxMinor?: number;
  complaintsOverride?: Record<string, unknown>;
  invokeOnConfirmed?: boolean;
  duringQualification?: () => void;
}) {
  const intents = new Map<string, Record<string, unknown>>();
  const proposals = new Map<string, Record<string, unknown>>();
  const links: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  const orders = new Map<string, OwnedOrderRecord>(
    (options?.orders ?? [makeOrder()]).map((o) => [o.orderId, o]),
  );
  const grants = [
    ...(options?.refundGrants ?? [
      {
        grantId: "grant_refund_1",
        grantRef: "grant_refund_1",
        voiceSessionId: SID,
        purpose: "refund_access",
        allowedResourceRefs: [ORDER_ID],
        revokedAt: null,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    ]),
    ...(options?.extraGrants ?? []),
  ];
  const locations = new Map<string, Record<string, unknown>>([
    [
      "loc_pickup_1",
      {
        rawText: "台北車站東三門",
        selectedCandidateId: "cand_1",
        entranceId: null,
        resolutionVersion: "provider:now",
        validUntil: new Date(Date.now() + 110_000).toISOString(),
        address: {
          address: "台北車站東三門",
          normalizedAddress: "台北市中正區北平西路3號東三門",
          lat: 25.0478,
          lng: 121.5191,
          resolvedAt: new Date().toISOString(),
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      },
    ],
    [
      "loc_dropoff_1",
      {
        rawText: "台北市信義區市府路1號",
        selectedCandidateId: "cand_2",
        entranceId: null,
        resolutionVersion: "provider:now",
        validUntil: new Date(Date.now() + 110_000).toISOString(),
        address: {
          address: "台北市信義區市府路1號",
          normalizedAddress: "台北市信義區市府路1號",
          lat: 25.0375,
          lng: 121.5637,
          resolvedAt: new Date().toISOString(),
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      },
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
      brandId: "brand_1",
      status: "active",
      version: 1,
      runtimeMapping: {
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
      },
    })),
    findResolvedLocationByRef: vi.fn(
      async (_sid: string, ref: string) => locations.get(ref) ?? null,
    ),
    findResolvedPickupByPointRef: vi.fn(async (_sid: string, ref: string) =>
      ref === "pp_east3_gate"
        ? {
            ...locations.get("loc_pickup_1"),
            pickupPlan: { pickupPointRef: ref },
          }
        : null,
    ),
    createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => {
      const key = `${input.voiceSessionId}:${input.operationRef}`;
      if (!intents.has(key)) {
        intents.set(key, {
          intentId: `intent_${intents.size + 1}`,
          ...input,
          status: "open",
        });
      }
      return intents.get(key)!;
    }),
    createProposal: vi.fn(async (input: Record<string, unknown>) => {
      const ref = String(input.proposalRef);
      if (!proposals.has(ref)) {
        proposals.set(ref, {
          proposalId: `pid_${proposals.size + 1}`,
          status: "prepared",
          ...input,
        });
      }
      return proposals.get(ref)!;
    }),
    updateProposalStatus: vi.fn(async (id: string, status: string) => {
      for (const p of proposals.values()) {
        if (p.proposalId === id) {
          p.status = status;
        }
      }
    }),
    bindIntentResource: vi.fn(async (input: Record<string, unknown>) => {
      for (const intent of intents.values()) {
        if (intent.intentId === input.intentId) {
          Object.assign(intent, input);
        }
      }
    }),
    upsertCallResourceLink: vi.fn(async (input: Record<string, unknown>) => {
      links.push(input);
      return input;
    }),
    listCallResourceLinks: vi.fn(async (sid: string, resourceType?: string) =>
      links.filter(
        (l) =>
          l.voiceSessionId === sid &&
          (!resourceType || l.resourceType === resourceType),
      ),
    ),
    listActiveIdentityGrants: vi.fn(async (sid: string, purpose?: string) =>
      grants.filter(
        (g) => g.voiceSessionId === sid && (!purpose || g.purpose === purpose),
      ),
    ),
    appendApplicationEvent: vi.fn(async (ev: Record<string, unknown>) => {
      events.push(ev);
      return ev;
    }),
    listApplicationEvents: vi.fn(async (sid: string, afterSequence = 0) =>
      events
        .filter((event) => event.voiceSessionId === sid)
        .slice(afterSequence),
    ),
  };

  // VOICE-R03-QUALIFICATION-REQUALIFY-20261210: create_booking's dispatch
  // follow-up enqueue now fails closed instead of silently skipping when
  // `tx`/`commands` are unavailable, so this harness must provide a
  // working transaction executor and command service (fixture capability
  // only -- this does not relax any production assertion).
  const fakeTx = { query: vi.fn(async () => ({ rows: [] })) };
  const commandsService = { enqueue: vi.fn(async () => undefined) };

  const confirmation = {
    presentProposalConfirmation: vi.fn(
      async ({ proposalRef }: { proposalRef: string }) => {
        const p = proposals.get(proposalRef)!;
        p.status = "awaiting_confirmation";
        return {
          ok: true as const,
          confirmationId: `conf_${proposalRef}`,
          readbackPlaybackId: `pb_${proposalRef}`,
          proposal: p,
        };
      },
    ),
    respondToProposalConfirmation: vi.fn(
      async (input: {
        proposalRef: string;
        onConfirmed?: (
          tx: unknown,
          proposal: Record<string, unknown>,
          confirmationId: string,
        ) => Promise<unknown>;
      }) => {
        const p = proposals.get(input.proposalRef)!;
        p.status = "consumed";
        const confirmationId = `conf_${input.proposalRef}`;
        const executionResult =
          options?.invokeOnConfirmed !== false && input.onConfirmed
            ? await input.onConfirmed(fakeTx, p, confirmationId)
            : undefined;
        return {
          ok: true as const,
          status: "accepted" as const,
          confirmationId,
          proposal: p,
          executionResult,
        };
      },
    ),
  };

  const handoffService = {
    cancelHandoff: vi.fn(async () => ({ ok: true as const })),
  };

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
        mutator: (
          cur: OwnedOrderRecord,
          ver: number,
        ) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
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

  const paymentRefund = {
    evaluateVoiceRefundEligibility: vi.fn(async () => ({
      eligibility: "eligible_auto",
      reason: "auto",
      refundableAmountMinor: 150,
      currency: "TWD",
      paymentStatus: "paid",
    })),
    executeVoicePolicyRefund: vi.fn(async () => ({
      success: true,
      refundId: "refund_1",
      amountMinor: 150,
    })),
  };

  const vehicleEligibility = new VehicleEligibilityService({} as never);
  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository as never, handoffService as never),
    undefined,
    undefined,
    {
      sessions: {} as never,
      sessionRepository: {
        findAssertedCallerPhone: vi.fn(async () =>
          options?.assertedCallerPhone === undefined
            ? "0912345678"
            : options.assertedCallerPhone,
        ),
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
              {
                kind: "pickup" as const,
                location: { lat: 25.0478, lng: 121.5191 },
                serviceAreaCodes: ["taipei-metro"],
                policyCodes: [],
                geometryVersionRefs: ["runtime-scope-default"],
                decision: "serviceable" as const,
                reasonCodes: [],
                reasonMessages: [],
              },
              {
                kind: "dropoff" as const,
                location: { lat: 25.0375, lng: 121.5637 },
                serviceAreaCodes: ["taipei-metro"],
                policyCodes: [],
                geometryVersionRefs: ["runtime-scope-default"],
                decision: "serviceable" as const,
                reasonCodes: [],
                reasonMessages: [],
              },
            ],
            serviceAreaCodes: ["taipei-metro"],
            geometryVersionRefs: ["runtime-scope-default"],
            reasonCodes: [],
            reasonMessages: [],
          })),
        } as never,
        {
          prepareRuntimeProfileServiceProduct: vi.fn(async () =>
            options?.duringQualification?.(),
          ),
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
      commands: commandsService as never,
    },
    undefined,
    undefined,
    {
      ownedMobility: ownedMobility as never,
      vehicleEligibility,
      vehicleMatrix: { loadAll: async () => vehicleEligibility.listMatrix() },
      complaints: options?.complaintsOverride as never,
      paymentRefund: paymentRefund as never,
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
      resourceScope: {
        brandId: "brand_1",
        runtimeMapping: {
          voiceAutoRefundMaxMinor: options?.policyAutoMaxMinor ?? 500,
        },
      },
    },
  });

  return {
    ports,
    ctx,
    orders,
    intents,
    proposals,
    links,
    events,
    repository,
    confirmation,
    handoffService,
    ownedMobility,
    paymentRefund,
  };
}

describe("F05/F06/F08/F09/F10/F11 audit fixes", () => {
  it("F05: passes real applyVoiceBookingQualification for both on_demand and scheduled bookings, and rejects missing caller phone", async () => {
    const h = makeHarness();

    for (const timing of [
      { mode: "on_demand" as const },
      {
        mode: "scheduled" as const,
        pickup_at: new Date(Date.now() + 3_600_000).toISOString(),
        time_zone: "Asia/Taipei" as const,
      },
    ]) {
      const prep = await h.ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: "loc_pickup_1",
            dropoff_location_ref: "loc_dropoff_1",
            timing,
            passenger_count: 2,
          },
        },
        h.ctx(`exec_${timing.mode}`),
      );
      expect(prep.outcome).toBe("ok");
      const exec = await h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: String(prep.data.proposal_ref),
            decision: "confirm",
          },
        },
        h.ctx(`confirm_${timing.mode}`),
      );
      expect(exec.outcome).toBe("ok");
      const created = h.orders.get(String(exec.data.booking_ref))!;
      expect(created.orderDomain).toBe("owned");
      expect(created.orderSource).toBe("phone");
      expect(created.serviceBucket).toBe("standard_taxi");
      expect(created.dispatchSemantics).toBe(
        timing.mode === "scheduled" ? "reservation" : "realtime",
      );
      expect(created.serviceProductCode).toBe(
        timing.mode === "scheduled" ? "taxi_reservation" : "taxi_realtime",
      );
      if (timing.mode === "scheduled") {
        expect(created.reservationWindowStart).toBe(
          new Date(timing.pickup_at).toISOString(),
        );
        expect(created.reservationWindowEnd).toBe(
          new Date(Date.parse(timing.pickup_at) + 30 * 60_000).toISOString(),
        );
      } else {
        expect(created.reservationWindowStart).toBeNull();
        expect(created.reservationWindowEnd).toBeNull();
      }
    }

    // Missing asserted caller phone must reject instead of fabricating +886900000000
    const noPhone = makeHarness({ assertedCallerPhone: null });
    const prepNoPhone = await noPhone.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_1",
          dropoff_location_ref: "loc_dropoff_1",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      noPhone.ctx("exec_no_phone"),
    );
    const execNoPhone = await noPhone.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(prepNoPhone.data.proposal_ref),
          decision: "confirm",
        },
      },
      noPhone.ctx("confirm_no_phone"),
    );
    expect(execNoPhone.outcome).toBe("rejected");
    expect(execNoPhone.error_code).toBe("IDENTITY_REQUIRED");

    // Cross-converting reservation -> taxi_realtime still throws VOICE_PRODUCT_HANDOFF_REQUIRED
    expect(() =>
      applyVoiceBookingQualification(
        makeOrder({
          dispatchSemantics: "reservation",
          serviceProductCode: "taxi_reservation",
          timingMode: "scheduled",
        }),
        {
          bookingQualification: {
            resourceScopeId: SCOPE_ID,
            scopeVersion: 1,
            runtimeProfileCode: "ordinary_taxi",
            serviceProductCode: "taxi_realtime",
            requestedAt: new Date().toISOString(),
            timeZone: "Asia/Taipei",
            timingMode: "on_demand",
            pickup: {
              address: makeOrder().pickup,
            } as BookingQualification["pickup"],
            dropoff: {
              address: makeOrder().dropoff,
            } as BookingQualification["dropoff"],
            serviceArea: {
              decision: "serviceable",
              serviceProductType: "taxi_realtime",
              evaluatedAt: new Date().toISOString(),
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
            validatedAt: new Date().toISOString(),
            validUntil: new Date(Date.now() + 60_000).toISOString(),
          },
          bookingRequirements: makeOrder()
            .bookingRequirements as BookingRequirements,
        },
      ),
    ).toThrow(ApiRequestError);
  });

  it("F06: validates V0147 proposal statuses in VoiceBookingRepository, wires onConfirmed, and deduplicates by executionRef", async () => {
    const realRepo = new VoiceBookingRepository();
    await expect(
      realRepo.updateProposalStatus("pid_1", "executed"),
    ).rejects.toMatchObject({ code: "INVALID_PROPOSAL_STATUS" });
    await expect(
      realRepo.updateProposalStatus("pid_1", "failed"),
    ).rejects.toMatchObject({ code: "INVALID_PROPOSAL_STATUS" });
    await expect(
      realRepo.updateProposalStatus("pid_1", "consumed"),
    ).resolves.toBeUndefined();

    const h = makeHarness({ invokeOnConfirmed: true });
    // Retry same prepare_booking with identical executionRef across two calls
    const prep1 = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_1",
          dropoff_location_ref: "loc_dropoff_1",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("same_exec_ref_1"),
    );
    const prep2 = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_1",
          dropoff_location_ref: "loc_dropoff_1",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("same_exec_ref_1"),
    );
    expect(prep1.data.operation_ref).toBe(prep2.data.operation_ref);
    expect(prep1.data.proposal_ref).toBe(prep2.data.proposal_ref);
    expect(h.intents.size).toBe(1);
    expect(h.proposals.size).toBe(1);

    // Confirmation runs onConfirmed and never writes 'executed' or 'failed' to updateProposalStatus
    const confirm = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(prep1.data.proposal_ref),
          decision: "confirm",
        },
      },
      h.ctx("confirm_same_exec"),
    );
    expect(confirm.outcome).toBe("ok");
    const callArg =
      h.confirmation.respondToProposalConfirmation.mock.calls[0]?.[0];
    expect(typeof callArg?.onConfirmed).toBe("function");
    expect(h.repository.updateProposalStatus).not.toHaveBeenCalled();
    expect(h.proposals.get(String(prep1.data.proposal_ref))?.status).toBe(
      "consumed",
    );
  });

  it("F08: checks callback capability/phone before cancelling handoff and invokes createCallbackDurable with parsed window", async () => {
    const hFail = await createCallbackFixture({
      claims: makeClaims(),
      callId: CALL_ID,
      withoutCallbacks: true,
    });
    const handoff = await hFail.requestHandoff();
    const cancel = vi.spyOn(hFail.handoffService, "cancelHandoff");
    const prepare = (contact_ref: string) =>
      hFail.execute({
        name: "prepare_callback",
        args: {
          contact_ref,
          callback_window: "2026-12-09T10:00:00+08:00",
          pending_goal: "改約回撥",
          replace_handoff_ref: handoff,
        },
      });
    expect(await prepare("unverified")).toMatchObject({
      outcome: "rejected",
      error_code: "IDENTITY_REQUIRED",
    });
    const prepCb = await prepare(await hFail.verify());
    expect(prepCb.outcome).toBe("ok");
    const confirmMissing = await hFail.present(
      String(prepCb.data.proposal_ref),
    );
    expect(await confirmMissing()).toMatchObject({
      outcome: "rejected",
      error_code: "CAPABILITY_UNAVAILABLE",
    });
    expect(cancel).not.toHaveBeenCalled();
    expect((await hFail.queue.getHandoffItem(handoff))?.status).toBe("queued");
    expect(hFail.tasks).toHaveLength(0);

    const hDurable = await createCallbackFixture({
      claims: makeClaims(),
      callId: CALL_ID,
    });
    const handoffRef = await hDurable.requestHandoff();
    const cancelDurable = vi.spyOn(hDurable.handoffService, "cancelHandoff");
    const durable = vi.spyOn(hDurable.callbacks, "createCallbackDurable");
    const prepDur = await hDurable.execute({
      name: "prepare_callback",
      args: {
        contact_ref: await hDurable.verify(),
        callback_window: "2026-12-09T10:00:00+08:00..2026-12-09T11:00:00+08:00",
        pending_goal: "改約回撥",
        replace_handoff_ref: handoffRef,
      },
    });
    expect(prepDur.outcome).toBe("ok");
    const confirmDurable = await hDurable.present(
      String(prepDur.data.proposal_ref),
    );
    const execDur = await confirmDurable();
    expect(execDur.outcome).toBe("ok");
    expect(hDurable.tasks).toHaveLength(1);
    expect(execDur.data.callback_ref).toBe(hDurable.tasks[0]!.task_id);
    expect(cancelDurable).toHaveBeenCalledTimes(1);
    expect((await hDurable.queue.getHandoffItem(handoffRef))?.status).toBe(
      "cancelled",
    );
    expect(durable.mock.calls[0]?.[0]).toMatchObject({
      scheduledAt: "2026-12-09T02:00:00.000Z",
      dueAt: "2026-12-09T03:00:00.000Z",
    });
  });

  function bookingGrant() {
    return {
      grantId: "grant_booking_f09",
      grantRef: "grant_booking_f09",
      voiceSessionId: SID,
      purpose: "booking_access",
      subjectRef: "phone:0912345678",
      actorRole: "passenger",
      verifiedMethod: "otp",
      accountVerified: false,
      allowedResourceRefs: [ORDER_ID],
      revokedAt: null,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
  }

  it.each(["preview", "commit"])(
    "F09: an input epoch change during %s rejects qualification without writing the order",
    async (stage) => {
      let changeEpoch = stage === "preview";
      const h = makeHarness({
        extraGrants: [bookingGrant()],
        duringQualification: () => {
          if (changeEpoch) {
            h.repository.findSessionById.mockResolvedValueOnce({
              voiceSessionId: SID,
              callId: CALL_ID,
              resourceScopeId: SCOPE_ID,
              leaseEpoch: 1,
              controlOwner: "ai",
              dialogState: "active",
              sessionVersion: 1,
              inputEpoch: 2,
            });
          }
        },
      });
      const before = structuredClone(h.orders.get(ORDER_ID));
      const preview = await h.ports.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: ORDER_ID,
            changes: { timing: { mode: "on_demand" } },
          },
        },
        h.ctx("epoch_preview"),
      );
      if (stage === "preview") {
        expect(preview).toMatchObject({
          outcome: "rejected",
          error_code: "PROPOSAL_EXPIRED",
        });
        expect(h.repository.createProposal).not.toHaveBeenCalled();
      } else {
        expect(preview.outcome).toBe("ok");
        changeEpoch = true;
        const result = await h.ports.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: {
              proposal_ref: String(preview.data.proposal_ref),
              decision: "confirm",
            },
          },
          h.ctx("epoch_commit"),
        );
        expect(result).toMatchObject({
          outcome: "rejected",
          error_code: "PROPOSAL_EXPIRED",
          data: { receipt_status: "failed" },
          suggested_next_actions: ["prepare_booking_change"],
        });
        expect(h.events).toMatchObject([
          { eventType: "change_booking_failed" },
        ]);
      }
      expect(h.ownedMobility.commitVoiceOrderMutation).not.toHaveBeenCalled();
      expect(h.orders.get(ORDER_ID)).toStrictEqual(before);
      expect(h.links).toHaveLength(0);
    },
  );

  it("F09: rejects a change confirmed with refund access alone", async () => {
    const refundOnly = makeHarness();
    const prepRefundOnly = await refundOnly.ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: {
          booking_ref: ORDER_ID,
          changes: { luggage_count: 2 },
        },
      },
      refundOnly.ctx("prep_chg_refund_only"),
    );
    expect(prepRefundOnly.outcome).toBe("ok");
    const execRefundOnly = await refundOnly.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(prepRefundOnly.data.proposal_ref),
          decision: "confirm",
        },
      },
      refundOnly.ctx("exec_chg_refund_only"),
    );
    expect(execRefundOnly).toMatchObject({
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
    });
    expect(refundOnly.orders.get(ORDER_ID)?.luggageCount).toBe(0);
  });

  it("F09: requires replacement preflight for wheelchair and oversized luggage before allowing cancellation", async () => {
    const original = makeOrder();
    const h = makeHarness({
      orders: [structuredClone(original)],
      extraGrants: [bookingGrant()],
    });
    const change = await h.ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: {
          booking_ref: ORDER_ID,
          changes: {
            luggage_size: "oversized",
            required_capabilities: ["wheelchair"],
          },
        },
      },
      h.ctx("prep_chg_unsupported"),
    );
    expect(change).toMatchObject({
      outcome: "ok",
      suggested_next_actions: ["prepare_booking"],
      data: {
        requires_rebooking: true,
        task_ref: expect.stringMatching(/\S/),
        booking_ref: ORDER_ID,
        order_version: original.aggregateVersion,
      },
    });
    expect(change.data.effect).toBeUndefined();
    expect(change.data.proposal_ref).toBeUndefined();
    expect(h.orders.get(ORDER_ID)).toStrictEqual(original);

    // Omitting the task must not turn a pending replacement into a standalone cancellation.
    for (const task of [{ task_ref: String(change.data.task_ref) }, {}]) {
      const cancel = await h.ports.executeToolCall(
        {
          name: "prepare_booking_cancellation",
          args: { booking_ref: ORDER_ID, ...task },
        },
        h.ctx(
          task.task_ref ? "cancel_before_preflight" : "cancel_without_task",
        ),
      );
      expect(cancel.outcome).toBe("unavailable");
      expect(cancel.error_code).toBe("CAPABILITY_UNAVAILABLE");
      expect(cancel.data.proposal_ref).toBeUndefined();
      expect(h.orders.get(ORDER_ID)).toStrictEqual(original);
    }
    expect(h.repository.createProposal).not.toHaveBeenCalled();
    expect(h.confirmation.respondToProposalConfirmation).not.toHaveBeenCalled();
    expect(h.repository.bindIntentResource).not.toHaveBeenCalled();
    expect(h.ownedMobility.commitVoiceOrderMutation).not.toHaveBeenCalled();
    expect(h.ownedMobility.cancelOwnedOrder).not.toHaveBeenCalled();
  });

  it("F09: persists requalified luggage and pickup edits, keeps unknown cancellation fees distinct from free and rejects version drift", async () => {
    const h = makeHarness({ extraGrants: [bookingGrant()] });
    const chgPrep = await h.ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: {
          booking_ref: ORDER_ID,
          changes: {
            luggage_count: 2,
            pickup_point_ref: "pp_east3_gate",
          },
        },
      },
      h.ctx("prep_chg_1"),
    );
    expect(chgPrep.outcome).toBe("ok");
    expect(chgPrep.data.effect).toBe("change_booking");
    const chgExec = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(chgPrep.data.proposal_ref),
          decision: "confirm",
        },
      },
      h.ctx("exec_chg_1"),
    );
    expect(chgExec.outcome).toBe("ok");
    const updatedOrder = h.orders.get(ORDER_ID)!;
    expect(updatedOrder.luggageCount).toBe(2);
    expect(updatedOrder.bookingRequirements?.luggageCount).toBe(2);
    expect(updatedOrder.pickup.addressId).toBe("pp_east3_gate");

    // Cancel preview with undefined cancellationFeeMinor must NOT claim free
    const cancelPrep = await h.ports.executeToolCall(
      {
        name: "prepare_booking_cancellation",
        args: { booking_ref: ORDER_ID, reason: "行程取消" },
      },
      h.ctx("prep_cancel_unknown_fee"),
    );
    expect(cancelPrep.outcome).toBe("ok");
    expect(cancelPrep.data.fee_known).toBe(false);
    expect(cancelPrep.data.fee_minor).toBeNull();
    expect(String(cancelPrep.data.policy_note)).not.toContain("免收手續費");

    // Mutate order version/fee after preview -> commit must reject
    const cur = h.orders.get(ORDER_ID)!;
    h.orders.set(ORDER_ID, {
      ...cur,
      aggregateVersion: 9,
      cancellationFeeMinor: 120,
    } as OwnedOrderRecord);
    const cancelCommit = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(cancelPrep.data.proposal_ref),
          decision: "confirm",
        },
      },
      h.ctx("exec_cancel_drifted"),
    );
    expect(cancelCommit.outcome).toBe("rejected");
    expect(cancelCommit.error_code).toBe("ORDER_VERSION_CHANGED");
    expect(h.orders.get(ORDER_ID)?.status).toBe("created");
  });

  type OrderMutation = "change_booking" | "cancel_booking";
  type Harness = ReturnType<typeof makeHarness>;

  async function prepareMutation(h: Harness, effect: OrderMutation) {
    const prep = await h.ports.executeToolCall(
      effect === "change_booking"
        ? {
            name: "prepare_booking_change",
            args: { booking_ref: ORDER_ID, changes: { luggage_count: 2 } },
          }
        : {
            name: "prepare_booking_cancellation",
            args: { booking_ref: ORDER_ID, reason: "行程取消" },
          },
      h.ctx(`v18_prep_${effect}`),
    );
    expect(prep.outcome).toBe("ok");
    return String(prep.data.proposal_ref);
  }

  function confirmMutation(h: Harness, proposalRef: string) {
    return h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: proposalRef, decision: "confirm" },
      },
      h.ctx(`v18_exec_${proposalRef}`),
    );
  }

  /** The harness cancels blindly; run the caller's check on the locked row. */
  function cancelLockedOrder(h: Harness) {
    h.ownedMobility.cancelOwnedOrder.mockImplementation((async (
      id: string,
      _command: unknown,
      _requestId: unknown,
      options: {
        verifyAggregatePrecondition: (order: OwnedOrderRecord) => void;
      },
    ) => {
      const current = h.orders.get(id)!;
      options.verifyAggregatePrecondition(current);
      const next = { ...current, status: "cancelled" as const };
      h.orders.set(id, next);
      return next;
    }) as never);
  }

  const closed = [
    { status: "completed" },
    { status: "cancelled" },
    { status: "completed", aggregateVersion: 2 },
    { status: "created", aggregateVersion: 2 },
  ] as const;
  const underway = [
    { status: "enroute_pickup" },
    { status: "enroute_pickup", aggregateVersion: 2 },
    { status: "arrived_pickup" },
    { status: "on_trip" },
    { status: "proof_pending" },
  ] as const;

  it.each(
    (["change_booking", "cancel_booking"] as const).flatMap((effect) =>
      (["before the read", "before the lock"] as const).flatMap((moment) => [
        ...closed.map((drift) => ({ effect, moment, drift, handoff: false })),
        ...underway.map((drift) => ({ effect, moment, drift, handoff: true })),
      ]),
    ),
  )(
    "V18: $effect rejects an order that became $drift $moment, without side effects",
    async ({ effect, moment, drift, handoff }) => {
      // A reservation has no status gate of its own in cancelOwnedOrder.
      const preview = makeOrder({ dispatchSemantics: "reservation" });
      const h = makeHarness({
        orders: [preview],
        extraGrants: [bookingGrant()],
      });
      cancelLockedOrder(h);
      const proposalRef = await prepareMutation(h, effect);
      const drifted = { ...preview, ...drift };
      h.orders.set(ORDER_ID, drifted);
      if (moment === "before the lock") {
        h.ownedMobility.getOrderForRead.mockResolvedValueOnce(preview);
      }

      const result = await confirmMutation(h, proposalRef);

      expect(result).toMatchObject({
        outcome: "rejected",
        error_code: "ORDER_VERSION_CHANGED",
      });
      expect(result.suggested_next_actions).toEqual(
        handoff ? ["request_handoff"] : undefined,
      );
      const write =
        effect === "change_booking"
          ? h.ownedMobility.commitVoiceOrderMutation
          : h.ownedMobility.cancelOwnedOrder;
      expect(write).toHaveBeenCalledTimes(moment === "before the lock" ? 1 : 0);
      expect(h.orders.get(ORDER_ID)).toBe(drifted);
      expect(h.links).toEqual([]);
      expect(h.repository.bindIntentResource).not.toHaveBeenCalled();
      expect(h.events.map((event) => event.eventType)).not.toContain(
        `${effect}_completed`,
      );
    },
  );

  it("V18: suggests an agent when the driver has already departed at the change preview", async () => {
    const h = makeHarness({
      orders: [makeOrder({ status: "enroute_pickup" })],
      extraGrants: [bookingGrant()],
    });
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: { booking_ref: ORDER_ID, changes: { luggage_count: 2 } },
      },
      h.ctx("v18_prep_departed"),
    );
    expect(prep).toMatchObject({
      outcome: "rejected",
      error_code: "ORDER_VERSION_CHANGED",
      suggested_next_actions: ["request_handoff"],
    });
    expect(h.proposals.size).toBe(0);
  });

  it("V18: still cancels a reservation whose journey was already under way in the preview", async () => {
    const h = makeHarness({
      orders: [
        makeOrder({
          status: "enroute_pickup",
          dispatchSemantics: "reservation",
        }),
      ],
      extraGrants: [bookingGrant()],
    });
    cancelLockedOrder(h);
    const result = await confirmMutation(
      h,
      await prepareMutation(h, "cancel_booking"),
    );
    expect(result.outcome).toBe("ok");
    expect(h.orders.get(ORDER_ID)?.status).toBe("cancelled");
  });

  it("V18: does not cancel a changed order from a proposal without a sealed version", async () => {
    const h = makeHarness({ extraGrants: [bookingGrant()] });
    const proposalRef = await prepareMutation(h, "cancel_booking");
    const proposal = h.proposals.get(proposalRef)!;
    const payload = { ...(proposal.payload as Record<string, unknown>) };
    delete payload.expectedAggregateVersion;
    Object.assign(proposal, {
      payload,
      payloadHash: computePayloadHash(payload),
    });
    h.orders.set(ORDER_ID, makeOrder({ aggregateVersion: 2 }));

    const result = await confirmMutation(h, proposalRef);

    expect(result).toMatchObject({
      outcome: "rejected",
      error_code: "ORDER_VERSION_CHANGED",
    });
    expect(h.ownedMobility.cancelOwnedOrder).not.toHaveBeenCalled();
  });

  it("V18: rejects a cancellation whose assignment was replaced while it waited for the order lock", async () => {
    const h = makeHarness({ extraGrants: [bookingGrant()] });
    const ownedMobilityRepository = {
      isEnabled: () => true,
      withTransaction: (work: (tx: unknown) => Promise<unknown>, tx: unknown) =>
        work(tx),
      loadOrderCancellationForUpdate: vi.fn(async () => {
        throw new OwnedOrderVersionConflictError(ORDER_ID, 1);
      }),
      updateOrderWithCas: vi.fn(),
      persistOrderWorkflow: vi.fn(),
    };
    const service: OwnedMobilityService = Object.assign(
      Object.create(OwnedMobilityService.prototype),
      { ownedMobilityRepository },
    );
    h.ownedMobility.cancelOwnedOrder.mockImplementation(
      service.cancelOwnedOrder.bind(service) as never,
    );
    const proposalRef = await prepareMutation(h, "cancel_booking");

    const result = await confirmMutation(h, proposalRef);

    expect(result).toMatchObject({
      outcome: "rejected",
      error_code: "ORDER_VERSION_CHANGED",
    });
    expect(
      ownedMobilityRepository.loadOrderCancellationForUpdate,
    ).toHaveBeenCalledTimes(1);
    expect(ownedMobilityRepository.updateOrderWithCas).not.toHaveBeenCalled();
    expect(ownedMobilityRepository.persistOrderWorkflow).not.toHaveBeenCalled();
    expect(h.links).toEqual([]);
  });

  it("F10: rejects unauthorized case_ref on append in both prepare and commit, and awaits ComplaintService persistence with captureAudit", async () => {
    const complaints = new ComplaintService(new AuditNotificationService());
    const otherCase = complaints.createComplaintCase({
      caseSource: "phone",
      relatedOrderId: "ord_someone_else",
      relatedCallId: "other_call",
      category: "driver_service",
      severity: "normal",
      description: "別人的案件",
    });
    const ownCase = complaints.createComplaintCase({
      caseSource: "phone",
      relatedOrderId: ORDER_ID,
      relatedCallId: CALL_ID,
      category: "lost_and_found",
      severity: "normal",
      description: "本通訂單遺失物",
    });

    const h = makeHarness({
      complaintsOverride: complaints as unknown as Record<string, unknown>,
    });

    // Unauthorized case append rejected at prepare
    const unauthPrep = await h.ports.executeToolCall(
      {
        name: "prepare_customer_case",
        args: {
          mode: "append",
          category: "complaint",
          case_ref: otherCase.caseNo,
          description: "嘗試越權補件",
        },
      },
      h.ctx("prep_unauth_case"),
    );
    expect(unauthPrep.outcome).toBe("rejected");
    expect(unauthPrep.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    // Authorized case (relatedOrderId in authorizedOrderIds) succeeds and unwraps captureAudit result
    const authPrep = await h.ports.executeToolCall(
      {
        name: "prepare_customer_case",
        args: {
          mode: "append",
          category: "lost_property",
          case_ref: ownCase.caseNo,
          description: "補充金色鑰匙扣",
        },
      },
      h.ctx("prep_auth_case"),
    );
    expect(authPrep.outcome).toBe("ok");
    const authCommit = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(authPrep.data.proposal_ref),
          decision: "confirm",
        },
      },
      h.ctx("exec_auth_case"),
    );
    expect(authCommit.outcome).toBe("ok");
    expect(authCommit.data.case_ref).toBe(ownCase.caseNo);
    const timeline = await complaints.getComplaintTimelineForOps(
      ownCase.caseNo,
    );
    expect(JSON.stringify(timeline)).toContain("金色鑰匙扣");
  });

  it("F11: rejects prepare_refund without active refund_access grant, rejects revoked/tightened grants at commit, and rejects call-bound: in PaymentRefundService", async () => {
    // 1. No refund_access grant -> prepare_refund rejects with IDENTITY_REQUIRED
    //    BEFORE evaluating or disclosing refund eligibility / payment_status (VA-S01)
    const noGrant = makeHarness({ refundGrants: [] });
    const prepNoGrant = await noGrant.ports.executeToolCall(
      {
        name: "prepare_refund",
        args: { booking_ref: ORDER_ID, reason: "司機未到" },
      },
      noGrant.ctx("prep_refund_no_grant"),
    );
    expect(prepNoGrant.outcome).toBe("rejected");
    expect(prepNoGrant.error_code).toBe("IDENTITY_REQUIRED");
    expect(
      noGrant.paymentRefund.evaluateVoiceRefundEligibility,
    ).not.toHaveBeenCalled();

    const wrongOrderGrant = makeHarness({
      refundGrants: [
        {
          grantId: "g_ref_other",
          grantRef: "g_ref_other",
          voiceSessionId: SID,
          purpose: "refund_access",
          allowedResourceRefs: ["ord_other"],
          revokedAt: null,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      ],
    });
    const prepWrongOrderGrant = await wrongOrderGrant.ports.executeToolCall(
      {
        name: "prepare_refund",
        args: { booking_ref: ORDER_ID, reason: "司機未到" },
      },
      wrongOrderGrant.ctx("prep_refund_wrong_order"),
    );
    expect(prepWrongOrderGrant.outcome).toBe("rejected");
    expect(prepWrongOrderGrant.error_code).toBe("IDENTITY_REQUIRED");
    expect(
      wrongOrderGrant.paymentRefund.evaluateVoiceRefundEligibility,
    ).not.toHaveBeenCalled();

    // 2. Grant revoked between prepare and commit -> commit rejects with IDENTITY_REQUIRED
    const grants = [
      {
        grantId: "g_ref_1",
        grantRef: "g_ref_1",
        voiceSessionId: SID,
        purpose: "refund_access",
        allowedResourceRefs: [ORDER_ID],
        revokedAt: null as string | null,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    ];
    const revoking = makeHarness({ refundGrants: grants });
    const prepValid = await revoking.ports.executeToolCall(
      {
        name: "prepare_refund",
        args: { booking_ref: ORDER_ID, reason: "司機未到" },
      },
      revoking.ctx("prep_refund_valid"),
    );
    expect(prepValid.outcome).toBe("ok");
    grants[0]!.revokedAt = new Date().toISOString();
    const commitRevoked = await revoking.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: {
          proposal_ref: String(prepValid.data.proposal_ref),
          decision: "confirm",
        },
      },
      revoking.ctx("exec_refund_revoked"),
    );
    expect(commitRevoked.outcome).toBe("rejected");
    expect(commitRevoked.error_code).toBe("IDENTITY_REQUIRED");

    // 3. Real PaymentRefundService rejects synthetic call-bound: grantRef
    const refundService = new PaymentRefundService({} as never, {} as never);
    await expect(
      refundService.executeVoicePolicyRefund({
        voiceSessionId: SID,
        grantRef: `call-bound:${SID}`,
        orderId: ORDER_ID,
        reason: "司機未到",
        policyAutoMaxMinor: 500,
      }),
    ).rejects.toMatchObject({ code: "REFUND_NOT_ELIGIBLE" });
  });
});
