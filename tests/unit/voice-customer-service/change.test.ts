import { describe, expect, it, vi } from "vitest";
import type {
  BookingQualification,
  BookingRequirements,
  OwnedOrderRecord,
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
  VoiceResolvedLocation,
} from "@drts/contracts";

import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import type { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import type { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import type {
  VoiceBookingRepository,
  VoiceProposalRecord,
  VoiceQueryExecutor,
  VoiceSessionRecord,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

const SID = "vs-change-1";
const ORDER_ID = "ord_change_1";
const SCOPE_ID = "scope-taxi-1";

function makeClaims(): VoiceCapabilityTokenClaims {
  return {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 300,
    iat: Math.floor(Date.now() / 1000),
    servicePrincipalId: "voice-worker-principal",
    voiceSessionId: SID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: ["session_execute", "order_read_bound"],
  };
}

function makeTrusted(executionRef = "exec-change-1"): TrustedExecutionContext {
  return {
    voiceSessionId: SID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    providerConnectionGeneration: 1,
    providerResponseId: "resp-1",
    providerCallId: "pcall-1",
    executionRef,
    sourceUtteranceRefs: ["utt-1"],
    confirmationEvidenceRef: "utt-1",
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
  };
}

function makeResolvedStop(
  rawText: string,
  address: string,
  selectedCandidateId: string,
): VoiceResolvedLocation {
  const validUntil = new Date(Date.now() + 600_000).toISOString();
  return {
    rawText,
    selectedCandidateId,
    entranceId: null,
    address: {
      address,
      lat: 25.0478,
      lng: 121.5191,
      coordinateSource: "provider_candidate",
      geocodeConfidence: "exact",
      resolvedAt: new Date().toISOString(),
    },
    resolutionVersion: "v1",
    validUntil,
  };
}

function makeOrder(
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  const now = new Date().toISOString();
  const validUntil = new Date(Date.now() + 600_000).toISOString();
  const pickupStop = makeResolvedStop(
    "台北車站東三門",
    "台北車站東三門",
    "cand_p",
  );
  const dropoffStop = makeResolvedStop(
    "台北市信義區市府路1號",
    "台北市信義區市府路1號",
    "cand_d",
  );
  return {
    orderId: ORDER_ID,
    orderNo: "VOICE-CHG-1",
    orderDomain: "owned",
    orderSource: "phone",
    tenantId: "tenant-1",
    partnerId: null,
    partnerProgramId: null,
    partnerEntrySlug: null,
    eligibilityVerificationId: null,
    issuerAuthorizationRef: null,
    passengerDisclosure: null,
    serviceBucket: "standard_taxi",
    dispatchSemantics: "realtime",
    businessDispatchSubtype: null,
    serviceProductCode: "taxi_realtime",
    status: "created",
    aggregateVersion: 3,
    timingMode: "on_demand",
    pickup: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    dropoff: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    requiresAccessibleVehicle: false,
    passenger: { name: "王小明", phone: "0912345678" },
    cancelableUntil: null,
    scheduledPickupAt: null,
    assignedVehicleId: null,
    dispatchTicketId: null,
    cancelReason: null,
    runtimeProfileCode: "ordinary_taxi",
    luggageCount: 0,
    notes: null,
    createdAt: now,
    updatedAt: now,
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      bookerContact: { name: "王小明", phone: "0912345678" },
      passengerContact: { name: "王小明", phone: "0912345678" },
      driverContactRole: "passenger",
      policyVersion: "scope-v1",
      validationReference: "prop_init",
    },
    bookingQualification: {
      resourceScopeId: SCOPE_ID,
      scopeVersion: 1,
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
      requestedAt: now,
      timeZone: "Asia/Taipei",
      timingMode: "on_demand",
      pickup: pickupStop,
      dropoff: dropoffStop,
      serviceArea: {
        decision: "serviceable",
        serviceProductType: "taxi_realtime",
        evaluatedAt: now,
        stops: [],
        serviceAreaCodes: ["taipei-metro"],
        geometryVersionRefs: ["v1"],
        reasonCodes: [],
        reasonMessages: [],
      },
      validatedAt: now,
      validUntil,
    },
    ...overrides,
  } as OwnedOrderRecord;
}

function makeOrderWithoutBookingRequirements(
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  const {
    bookingRequirements: _req,
    bookingQualification: _qual,
    ...order
  } = makeOrder(overrides);
  void _req;
  void _qual;
  return order as OwnedOrderRecord;
}

function makeChangeHarness(options: {
  initialOrder: OwnedOrderRecord;
  authorizedOrderIds?: string[];
  pickupPointStop?: VoiceResolvedLocation | null;
  cancelOwnedOrder?: ReturnType<typeof vi.fn>;
  commitVoiceOrderMutation?: ReturnType<typeof vi.fn>;
}) {
  let currentOrder = options.initialOrder;
  const proposals = new Map<string, VoiceProposalRecord>();
  const applicationEvents: Record<string, unknown>[] = [];
  const vehicleEligibility = new VehicleEligibilityService({} as never);
  const makeTx = () =>
    ({
      query: vi.fn(async () => ({
        command: "SELECT",
        oid: 0,
        fields: [],
        rows: [],
        rowCount: 0,
      })),
    }) as unknown as VoiceQueryExecutor;

  const setOrder = (next: OwnedOrderRecord) => {
    currentOrder = next;
  };

  const repository = {
    isEnabled: () => false,
    withTransaction: vi.fn(
      async <T>(fn: (tx: VoiceQueryExecutor) => Promise<T>) => fn(makeTx()),
    ),
    findSessionById: vi.fn(
      async () =>
        ({
          voiceSessionId: SID,
          callId: "call-chg-1",
          resourceScopeId: SCOPE_ID,
          conversationMode: "active",
          leaseEpoch: 1,
          controlOwner: "ai",
          dialogState: "active",
        }) as VoiceSessionRecord,
    ),
    findResourceScopeById: vi.fn(async () => ({
      scopeId: SCOPE_ID,
      resourceScopeId: SCOPE_ID,
      brandId: "brand-1",
      version: 1,
      status: "active",
      runtimeMapping: {},
    })),
    listSessionIntents: vi.fn(async () => [
      {
        intentId: "intent-owned",
        action: "create_owned_order",
        boundOrderId: ORDER_ID,
      },
    ]),
    findReceiptByActionKey: vi.fn(async () => ({
      status: "succeeded",
      orderId: ORDER_ID,
    })),
    listCallResourceLinks: vi.fn(async () => []),
    listActiveIdentityGrants: vi.fn(async () => []),
    findResolvedPickupByPointRef: vi.fn(
      async () => options.pickupPointStop ?? null,
    ),
    createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => ({
      intentId: "intent-1",
      voiceSessionId: SID,
      boundOrderId: null,
      status: "drafting",
      ...input,
    })),
    createProposal: vi.fn(async (input: Record<string, unknown>) => {
      const stored = {
        ...input,
        proposalId: "proposal-id-1",
        status: "prepared",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as VoiceProposalRecord;
      proposals.set(stored.proposalRef, stored);
      return stored;
    }),
    bindIntentResource: vi.fn(async () => undefined),
    upsertCallResourceLink: vi.fn(async () => undefined),
    listApplicationEvents: vi.fn(async () => [...applicationEvents]),
    appendApplicationEvent: vi.fn(
      async (
        input: Record<string, unknown>,
        _executor?: VoiceQueryExecutor,
        beforeInsert?: (tx: VoiceQueryExecutor) => Promise<void>,
      ) => {
        if (beforeInsert) await beforeInsert(makeTx());
        const record = {
          ...input,
          eventSequence: applicationEvents.length + 1,
        };
        applicationEvents.push(record);
        return record;
      },
    ),
  } as unknown as VoiceBookingRepository;

  const getOrderForRead = vi.fn(async () => currentOrder);
  const cancelOwnedOrder =
    options.cancelOwnedOrder ??
    vi.fn(
      async (
        orderId: string,
        _input: unknown,
        _actor: unknown,
        opts?: { verifyAggregatePrecondition?: (o: OwnedOrderRecord) => void },
      ) => {
        opts?.verifyAggregatePrecondition?.(currentOrder);
        const next: OwnedOrderRecord = {
          ...currentOrder,
          orderId,
          status: "cancelled",
          aggregateVersion: (currentOrder.aggregateVersion ?? 1) + 1,
        };
        currentOrder = next;
        return next;
      },
    );
  const commitVoiceOrderMutation =
    options.commitVoiceOrderMutation ??
    vi.fn(
      async (
        _orderId: string,
        _reason: string,
        mutator: (
          current: OwnedOrderRecord,
          version: number,
        ) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
      ) => {
        const { order } = mutator(
          currentOrder,
          currentOrder.aggregateVersion ?? 1,
        );
        currentOrder = {
          ...order,
          aggregateVersion: (currentOrder.aggregateVersion ?? 1) + 1,
        };
        return { order: currentOrder };
      },
    );

  const ownedMobility = {
    getOrderForRead,
    cancelOwnedOrder,
    commitVoiceOrderMutation,
  } as unknown as OwnedMobilityService;

  const drafts = {
    previewChange: vi.fn(async () => undefined),
    qualifyResolved: vi.fn(
      async (
        _sid: string,
        input: {
          pickup: VoiceResolvedLocation;
          dropoff: VoiceResolvedLocation;
          timingMode: "on_demand" | "scheduled";
          requestedAt: string;
          requirements: Omit<
            BookingRequirements,
            "policyVersion" | "validationReference"
          >;
        },
      ) => {
        const bookingRequirements: BookingRequirements = {
          ...input.requirements,
          policyVersion: "scope-v1",
          validationReference: "qual-ref-2",
        };
        const bookingQualification: BookingQualification = {
          ...(currentOrder.bookingQualification as BookingQualification),
          pickup: input.pickup,
          dropoff: input.dropoff,
          timingMode: input.timingMode,
          requestedAt: input.requestedAt,
        };
        return { bookingRequirements, bookingQualification };
      },
    ),
  };

  const confirmationTx = makeTx();
  const confirmation = {
    respondToProposalConfirmation: vi.fn(
      async (input: {
        proposalRef: string;
        onConfirmed: (
          tx: VoiceQueryExecutor,
          proposal: VoiceProposalRecord,
          confirmationId: string,
        ) => Promise<void>;
      }) => {
        const stored = proposals.get(input.proposalRef)!;
        await input.onConfirmed(confirmationTx, stored, "conf-1");
        return {
          ok: true as const,
          status: "accepted" as const,
          confirmationId: "conf-1",
          proposal: stored,
          idempotentReplay: false,
        };
      },
    ),
  };

  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository, {} as never),
    undefined,
    undefined,
    {
      sessions: {} as never,
      repository,
      contacts: {} as never,
      drafts: drafts as never,
      confirmation: confirmation as never,
      credential: "cred",
    },
    undefined,
    undefined,
    {
      ownedMobility,
      ownedMobilityRepository: {
        findOrderForUpdate: vi.fn(async () => ({ order: currentOrder })),
      } as unknown as OwnedMobilityRepository,
      vehicleEligibility,
      vehicleMatrix: { loadAll: async () => vehicleEligibility.listMatrix() },
    },
  );

  const run = (
    name: Parameters<VoiceDomainToolPorts["executeToolCall"]>[0]["name"],
    args: Record<string, unknown>,
    execRef = "exec-change-1",
  ) =>
    ports.executeToolCall({ name, args } as never, {
      claims: makeClaims(),
      trustedContext: makeTrusted(execRef),
      authorizedOrderIds: options.authorizedOrderIds ?? [ORDER_ID],
      verifiedCallScope: {
        lineBindingId: "line-1",
        resourceScope: {
          brandId: "brand-1",
          runtimeMapping: {},
        },
      },
      signal: new AbortController().signal,
    });

  return {
    ports,
    repository,
    confirmationTx,
    proposals,
    getOrderForRead,
    cancelOwnedOrder,
    commitVoiceOrderMutation,
    drafts,
    setOrder,
    getCurrentOrder: () => currentOrder,
    run,
  };
}

describe("existing voice order location evidence", () => {
  function expiredPickup() {
    const stop = makeResolvedStop(
      "台北市政府",
      "台北市政府（乘客描述：北門）",
      "candidate",
    );
    const old = new Date(Date.now() - 130_000).toISOString();
    stop.validUntil = new Date(Date.parse(old) + 120_000).toISOString();
    stop.resolutionVersion = `provider:${old}`;
    stop.entranceId = "north";
    stop.address = {
      ...stop.address,
      placeId: "city-hall",
      addressId: "gate",
      normalizedAddress: "台北市政府",
      resolvedAt: old,
    };
    return stop;
  }

  function fixture() {
    const stop = expiredPickup();
    const resolvedAt = new Date(Date.now() - 4000).toISOString();
    const response = {
      provider: "provider",
      resolvedAt,
      address: { ...stop.address, address: "台北市政府", resolvedAt },
    };
    const resolve = vi.fn(async () => response);
    const service = new VoiceLocationService({
      health: () => ({
        status: "healthy",
        mode: "external",
        failClosed: false,
      }),
      resolve,
    } as never);
    return { stop, response, service, resolve };
  }

  it("uses the provider resolution clock while preserving the approved stop and passenger notes", async () => {
    const { stop, response, service, resolve } = fixture();
    const before = structuredClone(stop);
    const verified = await service.revalidateCommitted(stop);
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ placeId: "city-hall", surface: "callcenter" }),
    );
    expect(verified).toMatchObject({
      entranceId: "north",
      address: {
        address: stop.address.address,
        addressId: "gate",
        resolvedAt: response.resolvedAt,
      },
      resolutionVersion: `provider:${response.resolvedAt}`,
      validUntil: new Date(
        Date.parse(response.resolvedAt) + 120_000,
      ).toISOString(),
    });
    expect(stop).toStrictEqual(before);
  });
  it.each(["identity", "coordinates", "stale", "provider", "missing"])(
    "does not renew %s evidence",
    async (failure) => {
      const { stop, response, service, resolve } = fixture();
      if (failure === "identity") response.address.placeId = "another-place";
      if (failure === "coordinates") response.address.lat += 0.1;
      if (failure === "stale") {
        response.resolvedAt = stop.address.resolvedAt;
        response.address.resolvedAt = stop.address.resolvedAt;
      }
      if (failure === "provider") response.provider = "different";
      if (failure === "missing") delete stop.address.placeId;
      await expect(service.revalidateCommitted(stop)).rejects.toMatchObject({
        code: "LOCATION_AMBIGUOUS",
      });
      if (failure === "missing") expect(resolve).not.toHaveBeenCalled();
      expect(Date.parse(stop.validUntil)).toBeLessThan(Date.now());
    },
  );
});

describe("VCS-CHANGE-001 VoiceDomainToolPorts prepare_booking_change", () => {
  it("rejects RESOURCE_NOT_ACCESSIBLE for a foreign order (no tenant/session impersonation)", async () => {
    const h = makeChangeHarness({
      initialOrder: makeOrder(),
      authorizedOrderIds: [],
    });
    const result = await h.run("prepare_booking_change", {
      booking_ref: ORDER_ID,
      changes: { luggage_count: 1 },
    });
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });

  it("rejects ORDER_VERSION_CHANGED for an already cancelled/completed order", async () => {
    for (const status of ["cancelled", "completed"] as const) {
      const h = makeChangeHarness({
        initialOrder: makeOrder({ status }),
      });
      const result = await h.run("prepare_booking_change", {
        booking_ref: ORDER_ID,
        changes: { luggage_count: 1 },
      });
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe("ORDER_VERSION_CHANGED");
    }
  });

  it("seals a typed diff (luggage/passenger/pickup point) and the order's current version, never mutating the order itself", async () => {
    const pickupPointStop = {
      ...makeResolvedStop("台北車站東三門", "台北車站東三門", "cand_p"),
      pickupPlan: { pickupPointRef: "pp_east3_gate" },
    };
    const h = makeChangeHarness({ initialOrder: makeOrder(), pickupPointStop });
    const result = await h.run("prepare_booking_change", {
      booking_ref: ORDER_ID,
      changes: {
        luggage_count: 2,
        passenger_count: 2,
        pickup_point_ref: "pp_east3_gate",
      },
    });
    expect(result.outcome).toBe("ok");
    expect(String(result.data.diff_summary)).toContain("行李");
    expect(String(result.data.diff_summary)).toContain("上車點");
    expect(h.repository.createProposal).toHaveBeenCalledTimes(1);
    const proposal = h.proposals.get(String(result.data.proposal_ref))!;
    expect(proposal.effect).toBe("change_booking");
    expect(proposal.payload.expectedAggregateVersion).toBe(3);
    expect(
      (proposal.payload.changes as Record<string, unknown>).luggage_count,
    ).toBe(2);
    expect(
      (proposal.payload.changes as Record<string, unknown>).passenger_count,
    ).toBe(2);
    expect(
      (proposal.payload.changes as Record<string, unknown>).pickup_point_ref,
    ).toBe("pp_east3_gate");
    expect(h.getOrderForRead).toHaveBeenCalledWith(ORDER_ID);
    expect(h.commitVoiceOrderMutation).not.toHaveBeenCalled();
  });

  it("routes unsupported standard-taxi wheelchair/oversized requests to replacement preflight without creating a change proposal", async () => {
    const h = makeChangeHarness({ initialOrder: makeOrder() });
    const result = await h.run("prepare_booking_change", {
      booking_ref: ORDER_ID,
      changes: {
        luggage_size: "oversized",
        required_capabilities: ["wheelchair"],
      },
    });
    expect(result.outcome).toBe("ok");
    expect(result.data.requires_rebooking).toBe(true);
    expect(result.suggested_next_actions).toContain("prepare_booking");
    expect(h.repository.createProposal).not.toHaveBeenCalled();
    expect(h.commitVoiceOrderMutation).not.toHaveBeenCalled();
  });

  it("asks for a new time, without a proposal, when the requested one has passed or is too close", async () => {
    const h = makeChangeHarness({ initialOrder: makeOrder() });
    for (const minutes of [-60, 4]) {
      const result = await h.run("prepare_booking_change", {
        booking_ref: ORDER_ID,
        changes: {
          timing: {
            mode: "scheduled",
            pickup_at: new Date(Date.now() + minutes * 60_000).toISOString(),
            time_zone: "Asia/Taipei",
          },
          passenger_count: 2,
        },
      });
      expect(result.outcome).toBe("rejected");
      expect(result.error_code).toBe("PICKUP_NOT_SERVICEABLE");
      expect(result.data.reason).toBe("pickup_time_out_of_range");
      expect(result.error_message).toContain("prepare_booking_change");
    }
    expect(h.repository.createProposal).not.toHaveBeenCalled();
    expect(h.commitVoiceOrderMutation).not.toHaveBeenCalled();
  });
});

describe("VCS-CHANGE-001 VoiceDomainToolPorts prepare_booking_cancellation", () => {
  it("rejects RESOURCE_NOT_ACCESSIBLE for a foreign order", async () => {
    const h = makeChangeHarness({
      initialOrder: makeOrder(),
      authorizedOrderIds: [],
    });
    const result = await h.run("prepare_booking_cancellation", {
      booking_ref: ORDER_ID,
      reason: "行程取消",
    });
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });

  it("discloses a known cancellation fee without mutating the order (asking about the fee is not cancelling)", async () => {
    const h = makeChangeHarness({
      initialOrder: makeOrder({ cancellationFeeMinor: 50 } as never),
    });
    const result = await h.run("prepare_booking_cancellation", {
      booking_ref: ORDER_ID,
      reason: "先確認取消費用",
    });
    expect(result.outcome).toBe("ok");
    expect(result.data.fee_known).toBe(true);
    expect(result.data.fee_minor).toBe(50);
    expect(h.cancelOwnedOrder).not.toHaveBeenCalled();
  });

  it("never claims an unknown cancellation fee is free (no hardcoded fee, no fabricated zero)", async () => {
    const h = makeChangeHarness({ initialOrder: makeOrder() });
    const result = await h.run("prepare_booking_cancellation", {
      booking_ref: ORDER_ID,
      reason: "改搭高鐵",
    });
    expect(result.outcome).toBe("ok");
    expect(result.data.fee_known).toBe(false);
    expect(result.data.fee_minor).toBeNull();
    expect(String(result.data.policy_note)).toContain("不能預先宣稱免費");
    expect(String(result.data.policy_note)).not.toContain("免收");
  });

  it("rejects ORDER_VERSION_CHANGED past a reservation's cancelable deadline", async () => {
    const h = makeChangeHarness({
      initialOrder: makeOrder({
        dispatchSemantics: "reservation",
        cancelableUntil: new Date(Date.now() - 60_000).toISOString(),
      }),
    });
    const result = await h.run("prepare_booking_cancellation", {
      booking_ref: ORDER_ID,
      reason: "行程取消",
    });
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("ORDER_VERSION_CHANGED");
  });
});

describe("V18 respond_to_confirmation after a valid order pre-read", () => {
  async function confirmWithLockedOrder(
    effect: "change_booking" | "cancel_booking",
    status: OwnedOrderRecord["status"],
    aggregateVersion: number,
  ) {
    const preview = makeOrder({ status: "created", aggregateVersion: 3 });
    const lockedOrder = {
      ...structuredClone(preview),
      status,
      aggregateVersion,
    };
    const finalize = vi.fn(async () => undefined);
    const persist = vi.fn((order: OwnedOrderRecord) => ({
      order: { ...order, aggregateVersion: aggregateVersion + 1 },
      finalize,
    }));

    // Only the domain callbacks see the locked row. Record their synchronous
    // result before the tool maps service errors to public rejection codes.
    type Mutation = Parameters<
      OwnedMobilityService["commitVoiceOrderMutation"]
    >;
    type Cancellation = Parameters<OwnedMobilityService["cancelOwnedOrder"]>;
    const mutateLocked = vi.fn((mutator: Mutation[2]) =>
      mutator(lockedOrder, lockedOrder.aggregateVersion),
    );
    const verifyLocked = vi.fn(
      ({ verifyAggregatePrecondition }: Cancellation[3]) =>
        verifyAggregatePrecondition!(lockedOrder),
    );
    const h = makeChangeHarness({
      initialOrder: structuredClone(preview),
      commitVoiceOrderMutation: vi.fn(async (...args: Mutation) => {
        const { order, result } = mutateLocked(args[2]);
        return { ...persist(order), result };
      }),
      cancelOwnedOrder: vi.fn(async (...args: Cancellation) => {
        verifyLocked(args[3]);
        return persist({ ...lockedOrder, status: "cancelled" });
      }),
    });

    const prep =
      effect === "change_booking"
        ? await h.run("prepare_booking_change", {
            booking_ref: ORDER_ID,
            changes: { luggage_count: 2 },
          })
        : await h.run("prepare_booking_cancellation", {
            booking_ref: ORDER_ID,
            reason: "行程取消",
          });
    expect(prep.outcome).toBe("ok");
    const proposalRef = String(prep.data.proposal_ref);
    expect(h.proposals.get(proposalRef)).toMatchObject({
      effect,
      payload: { expectedAggregateVersion: 3 },
    });
    h.getOrderForRead.mockClear();
    const confirm = await h.run("respond_to_confirmation", {
      proposal_ref: proposalRef,
      decision: "confirm",
    });

    if (effect === "change_booking") {
      expect(h.commitVoiceOrderMutation).toHaveBeenCalledExactlyOnceWith(
        ORDER_ID,
        expect.any(String),
        expect.any(Function),
        h.confirmationTx,
      );
      expect(h.cancelOwnedOrder).not.toHaveBeenCalled();
    } else {
      expect(h.cancelOwnedOrder).toHaveBeenCalledExactlyOnceWith(
        ORDER_ID,
        { reason: "行程取消" },
        undefined,
        expect.objectContaining({
          executor: h.confirmationTx,
          verifyAggregatePrecondition: expect.any(Function),
        }),
      );
      expect(h.commitVoiceOrderMutation).not.toHaveBeenCalled();
    }
    const callback = effect === "change_booking" ? mutateLocked : verifyLocked;
    expect(h.getOrderForRead).toHaveBeenCalledExactlyOnceWith(ORDER_ID);
    expect(h.getOrderForRead).toHaveResolvedWith(preview);
    expect(h.getOrderForRead).toHaveBeenCalledBefore(callback);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(lockedOrder).toEqual({ ...preview, status, aggregateVersion });
    return { confirm, callback, persist, finalize, h };
  }

  it.each([
    ["change_booking", "completed", 3],
    ["change_booking", "cancelled", 3],
    ["change_booking", "enroute_pickup", 3],
    ["change_booking", "created", 4],
    ["cancel_booking", "completed", 3],
    ["cancel_booking", "cancelled", 3],
    ["cancel_booking", "created", 4],
  ] as const)(
    "%s rejects locked %s v%i without order or resource writes",
    async (effect, status, version) => {
      const { confirm, callback, persist, finalize, h } =
        await confirmWithLockedOrder(effect, status, version);
      expect(callback.mock.results).toMatchObject([
        {
          type: "throw",
          value: { status: 409, code: "ORDER_VERSION_CHANGED" },
        },
      ]);
      expect(confirm).toMatchObject({
        outcome: "rejected",
        error_code: "ORDER_VERSION_CHANGED",
      });
      expect(persist).not.toHaveBeenCalled();
      expect(finalize).not.toHaveBeenCalled();
      expect(h.repository.bindIntentResource).not.toHaveBeenCalled();
      expect(h.repository.upsertCallResourceLink).not.toHaveBeenCalled();
      for (const [event] of vi.mocked(h.repository.appendApplicationEvent).mock
        .calls) {
        expect(event?.eventType).not.toBe(`${effect}_completed`);
      }
    },
  );

  it.each([
    ["change_booking", "created", 2],
    ["cancel_booking", "cancelled", 0],
  ] as const)(
    "%s commits once when the locked order still matches the preview",
    async (effect, status, luggageCount) => {
      const { confirm, callback, persist, finalize, h } =
        await confirmWithLockedOrder(effect, "created", 3);
      expect(callback).toHaveReturnedTimes(1);
      expect(confirm).toMatchObject({
        outcome: "ok",
        data: {
          effect,
          booking_ref: ORDER_ID,
          status,
          receipt_status: "succeeded",
        },
      });
      expect(persist).toHaveBeenCalledTimes(1);
      expect(persist).toHaveReturnedWith({
        order: expect.objectContaining({
          orderId: ORDER_ID,
          status,
          luggageCount,
          aggregateVersion: 4,
        }),
        finalize,
      });
      expect(finalize).toHaveBeenCalledTimes(1);
      expect(h.repository.bindIntentResource).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          boundOrderId: ORDER_ID,
          status: "committed",
        }),
        h.confirmationTx,
      );
      expect(
        h.repository.upsertCallResourceLink,
      ).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          resourceType: "order",
          resourceRef: ORDER_ID,
        }),
        h.confirmationTx,
      );
      expect(h.repository.appendApplicationEvent).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: `${effect}_completed` }),
        h.confirmationTx,
      );
      const completedCalls = vi
        .mocked(h.repository.appendApplicationEvent)
        .mock.calls.filter(
          ([event]) => event?.eventType === `${effect}_completed`,
        );
      expect(completedCalls).toHaveLength(1);
    },
  );
});

describe("VCS-CHANGE-001 VoiceDomainToolPorts change_booking confirm: requalified diff reaches the order", () => {
  it("writes luggage_count, passenger_count, and pickup_point_ref into bookingRequirements and the order", async () => {
    const pickupPointStop = {
      ...makeResolvedStop("台北車站東三門", "台北車站東三門", "cand_p"),
      pickupPlan: { pickupPointRef: "pp_east3_gate" },
    } as unknown as VoiceResolvedLocation;
    const h = makeChangeHarness({
      initialOrder: makeOrder(),
      pickupPointStop,
    });
    const prep = await h.run("prepare_booking_change", {
      booking_ref: ORDER_ID,
      changes: {
        luggage_count: 2,
        passenger_count: 2,
        pickup_point_ref: "pp_east3_gate",
      },
    });
    expect(prep.outcome).toBe("ok");

    const confirm = await h.run("respond_to_confirmation", {
      proposal_ref: String(prep.data.proposal_ref),
      decision: "confirm",
    });
    expect(confirm.outcome).toBe("ok");
    expect(h.commitVoiceOrderMutation).toHaveBeenCalledTimes(1);
    const updated = h.getCurrentOrder();
    expect(updated.luggageCount).toBe(2);
    expect(updated.bookingRequirements?.luggageCount).toBe(2);
    expect(updated.bookingRequirements?.passengerCount).toBe(2);
    expect(updated.pickup.addressId).toBe("pp_east3_gate");
  });

  it("previews a time change without a qualification snapshot but rejects confirmation without writing the order", async () => {
    const initialOrder = makeOrder();
    delete initialOrder.bookingQualification;
    const h = makeChangeHarness({ initialOrder });
    const prep = await h.run("prepare_booking_change", {
      booking_ref: ORDER_ID,
      changes: {
        timing: {
          mode: "scheduled",
          pickup_at: new Date(Date.now() + 3_600_000).toISOString(),
          time_zone: "Asia/Taipei",
        },
      },
    });
    expect(prep.outcome).toBe("ok");
    expect(h.drafts.previewChange).not.toHaveBeenCalled();

    const confirm = await h.run("respond_to_confirmation", {
      proposal_ref: String(prep.data.proposal_ref),
      decision: "confirm",
    });
    expect(confirm).toMatchObject({
      outcome: "rejected",
      error_code: "CAPABILITY_UNAVAILABLE",
      data: { receipt_status: "failed" },
    });
    expect(h.drafts.qualifyResolved).not.toHaveBeenCalled();
    expect(h.commitVoiceOrderMutation).not.toHaveBeenCalled();
  });

  it("routes vehicle-need changes on orders missing baseline to replacement preflight, and rejects CAPABILITY_UNAVAILABLE at confirm time when baseline is absent (F09/R03)", async () => {
    for (const changes of [
      { required_capabilities: ["wheelchair"] },
      { passenger_count: 2 },
      { luggage_count: 1 },
    ]) {
      const h = makeChangeHarness({
        initialOrder: makeOrderWithoutBookingRequirements(),
      });
      const prep = await h.run("prepare_booking_change", {
        booking_ref: ORDER_ID,
        changes,
      });
      expect(prep.outcome).toBe("ok");
      expect(prep.data.requires_rebooking).toBe(true);
      expect(h.repository.createProposal).not.toHaveBeenCalled();
      expect(h.commitVoiceOrderMutation).not.toHaveBeenCalled();
    }

    const hNoBaseline = makeChangeHarness({
      initialOrder: makeOrderWithoutBookingRequirements(),
    });
    const prepNote = await hNoBaseline.run("prepare_booking_change", {
      booking_ref: ORDER_ID,
      changes: { passenger_instructions: "東三門等候" },
    });
    expect(prepNote.outcome).toBe("ok");
    const confirmNote = await hNoBaseline.run("respond_to_confirmation", {
      proposal_ref: String(prepNote.data.proposal_ref),
      decision: "confirm",
    });
    expect(confirmNote.outcome).toBe("rejected");
    expect(confirmNote.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(hNoBaseline.commitVoiceOrderMutation).not.toHaveBeenCalled();

    for (const changes of [{ passenger_count: 2 }, { luggage_count: 1 }]) {
      const h = makeChangeHarness({ initialOrder: makeOrder() });
      const prep = await h.run("prepare_booking_change", {
        booking_ref: ORDER_ID,
        changes,
      });
      expect(prep.outcome).toBe("ok");
      h.setOrder(makeOrderWithoutBookingRequirements());
      const confirm = await h.run("respond_to_confirmation", {
        proposal_ref: String(prep.data.proposal_ref),
        decision: "confirm",
      });
      expect(confirm.outcome).toBe("rejected");
      expect(confirm.error_code).toBe("CAPABILITY_UNAVAILABLE");
      expect(h.commitVoiceOrderMutation).not.toHaveBeenCalled();
    }
  });

  it("rejects ORDER_VERSION_CHANGED when the order version drifted since preview, applying no field", async () => {
    const h = makeChangeHarness({ initialOrder: makeOrder() });
    const prep = await h.run("prepare_booking_change", {
      booking_ref: ORDER_ID,
      changes: { luggage_count: 2 },
    });
    expect(prep.outcome).toBe("ok");
    h.setOrder(makeOrder({ aggregateVersion: 9 }));

    const confirm = await h.run("respond_to_confirmation", {
      proposal_ref: String(prep.data.proposal_ref),
      decision: "confirm",
    });
    expect(confirm.outcome).toBe("rejected");
    expect(confirm.error_code).toBe("ORDER_VERSION_CHANGED");
    expect(h.commitVoiceOrderMutation).not.toHaveBeenCalled();
    expect(h.getCurrentOrder().luggageCount).toBe(0);
  });
});

describe("VCS-CHANGE-001 VoiceDomainToolPorts cancel_booking confirm: legitimate cancel & drift re-validation", () => {
  it("commits a legitimate cancellation through OwnedMobilityService.cancelOwnedOrder and releases the resource", async () => {
    const h = makeChangeHarness({ initialOrder: makeOrder() });
    const prep = await h.run("prepare_booking_cancellation", {
      booking_ref: ORDER_ID,
      reason: "行程取消",
    });
    expect(prep.outcome).toBe("ok");

    const confirm = await h.run("respond_to_confirmation", {
      proposal_ref: String(prep.data.proposal_ref),
      decision: "confirm",
    });
    expect(confirm.outcome).toBe("ok");
    expect(confirm.data).toMatchObject({
      effect: "cancel_booking",
      booking_ref: ORDER_ID,
      status: "cancelled",
      receipt_status: "succeeded",
    });
    expect(h.cancelOwnedOrder).toHaveBeenCalledWith(
      ORDER_ID,
      { reason: "行程取消" },
      undefined,
      expect.objectContaining({
        executor: expect.anything(),
        verifyAggregatePrecondition: expect.any(Function),
      }),
    );
  });

  it("rejects ORDER_VERSION_CHANGED (without cancelling) when the order version drifted since preview", async () => {
    const h = makeChangeHarness({ initialOrder: makeOrder() });
    const prep = await h.run("prepare_booking_cancellation", {
      booking_ref: ORDER_ID,
      reason: "行程取消",
    });
    h.setOrder(makeOrder({ aggregateVersion: 9 }));

    const confirm = await h.run("respond_to_confirmation", {
      proposal_ref: String(prep.data.proposal_ref),
      decision: "confirm",
    });
    expect(confirm.outcome).toBe("rejected");
    expect(confirm.error_code).toBe("ORDER_VERSION_CHANGED");
    expect(h.cancelOwnedOrder).not.toHaveBeenCalled();
  });

  it("rejects ORDER_VERSION_CHANGED (without cancelling) when the previewed fee/policy drifted at the same version", async () => {
    const h = makeChangeHarness({ initialOrder: makeOrder() });
    const prep = await h.run("prepare_booking_cancellation", {
      booking_ref: ORDER_ID,
      reason: "行程取消",
    });
    expect(prep.data.fee_known).toBe(false);

    // Same aggregateVersion=3, but fee changed from unknown to 120.
    h.setOrder(
      makeOrder({ aggregateVersion: 3, cancellationFeeMinor: 120 } as never),
    );
    const confirm = await h.run("respond_to_confirmation", {
      proposal_ref: String(prep.data.proposal_ref),
      decision: "confirm",
    });
    expect(confirm.outcome).toBe("rejected");
    expect(confirm.error_code).toBe("ORDER_VERSION_CHANGED");
    expect(h.cancelOwnedOrder).not.toHaveBeenCalled();
  });

  it("rejects ORDER_VERSION_CHANGED (without cancelling) when the order is no longer cancelable at commit time", async () => {
    const h = makeChangeHarness({ initialOrder: makeOrder() });
    const prep = await h.run("prepare_booking_cancellation", {
      booking_ref: ORDER_ID,
      reason: "行程取消",
    });
    h.setOrder(makeOrder({ aggregateVersion: 3, status: "completed" }));

    const confirm = await h.run("respond_to_confirmation", {
      proposal_ref: String(prep.data.proposal_ref),
      decision: "confirm",
    });
    expect(confirm.outcome).toBe("rejected");
    expect(confirm.error_code).toBe("ORDER_VERSION_CHANGED");
    expect(h.cancelOwnedOrder).not.toHaveBeenCalled();
  });
});
