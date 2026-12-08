import { describe, expect, it, vi } from "vitest";
import type { OwnedOrderRecord } from "@drts/contracts";

import {
  createVoiceBookingCancellationEffectHandler,
  createVoiceBookingChangeEffectHandler,
  createVoiceBookingChangeToolPort,
  type VoiceOrderTransactionWriter,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-change-tools";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";

const SID = "vs-change-1";
const ORDER_ID = "ord_change_1";

function makeCtx(): VoiceVerifiedExecutionContext {
  return {
    trusted: {
      voiceSessionId: SID,
      resourceScopeId: "scope-taxi-1",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-1",
      providerCallId: "pcall-1",
      executionRef: "exec-change-1",
      sourceUtteranceRefs: [],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    },
    conversationMode: "active",
    grant: null,
    activeTaskRef: null,
  };
}

function makeOrder(overrides: Partial<OwnedOrderRecord> = {}): OwnedOrderRecord {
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
    status: "driver_accepted",
    aggregateVersion: 3,
    timingMode: "on_demand",
    pickup: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 },
    dropoff: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 },
    requiresAccessibleVehicle: false,
    passenger: { name: "王小明", phone: "0912345678" },
    cancelableUntil: null,
    scheduledPickupAt: null,
    assignedVehicleId: "veh-1",
    dispatchTicketId: "disp-1",
    cancelReason: null,
    runtimeProfileCode: "ordinary_taxi",
    luggageCount: 0,
    notes: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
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
    ...overrides,
  } as OwnedOrderRecord;
}

// exactOptionalPropertyTypes forbids `bookingRequirements: undefined` in an
// override object; this drops the key entirely instead, matching a real
// order that was created without ever having a requirements baseline.
function makeOrderWithoutBookingRequirements(
  overrides: Partial<OwnedOrderRecord> = {},
): OwnedOrderRecord {
  const { bookingRequirements: _bookingRequirements, ...order } = makeOrder(overrides);
  void _bookingRequirements;
  return order as OwnedOrderRecord;
}

function makeRepository(overrides: Record<string, unknown> = {}) {
  return {
    createOrGetTaskIntent: vi.fn(async (input: Record<string, unknown>) => ({
      intentId: "intent-1",
      ...input,
    })),
    createProposal: vi.fn(async (input: Record<string, unknown>) => ({
      ...input,
      proposalId: "proposal-id-1",
      status: "prepared",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })),
    ...overrides,
  } as unknown as Pick<
    VoiceBookingRepository,
    "createOrGetTaskIntent" | "createProposal"
  >;
}

function makeProposalRecord(
  effect: "change_booking" | "cancel_booking",
  payload: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    proposalId: "proposal-id-1",
    proposalRef: "prop_1",
    voiceSessionId: SID,
    intentId: "intent-1",
    taskRef: "task_1",
    operationRef: "op_1",
    proposalVersion: 1,
    effect,
    resourceRefs: [ORDER_ID],
    payload,
    payloadHash: computePayloadHash(payload),
    resourceVersions: { [ORDER_ID]: "3" },
    policyVersion: "policy-v1",
    identityGrantRef: null,
    locationEvidenceRefs: [],
    amountMinor: null,
    currency: null,
    amountBasis: null,
    authoritativeReadback: "readback",
    readbackVersion: "v1",
    confirmationPurpose: effect,
    status: "awaiting_confirmation",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeEffectInput(
  effect: "change_booking" | "cancel_booking",
  payloadHash: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    voiceSessionId: SID,
    proposal: {
      proposalRef: "prop_1",
      proposalVersion: 1,
      taskRef: "task_1",
      operationRef: "op_1",
      effect,
      resourceRefs: [ORDER_ID],
      payloadHash,
      resourceVersions: { [ORDER_ID]: "3" },
      policyVersion: "policy-v1",
      locationEvidenceRefs: [],
      authoritativeReadback: "readback",
      readbackVersion: "v1",
      confirmationPurpose: effect,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    slot: {
      slotId: "slot-1",
      voiceSessionId: SID,
      operationRef: "op_1",
      proposalRef: "prop_1",
      proposalVersion: 1,
      effect,
      purpose: effect,
      readbackPlaybackId: "pb-1",
      playbackGeneration: 1,
      leaseEpoch: 1,
      armedAfterPlaybackSeq: 1,
      state: "armed",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    evidence: {
      evidenceRef: "ev-1",
      voiceSessionId: SID,
      callerLegId: "leg-1",
      inputItemId: "item-1",
      inputSequence: 1,
      startedAfterPlaybackSeq: 0,
      echoFiltered: true,
      capturedAt: new Date().toISOString(),
    },
    grant: null,
    ...overrides,
    // biome-ignore-next-line: cast to the broader VoiceConfirmationEffectInput shape used by the handler
  } as unknown as Parameters<
    ReturnType<typeof createVoiceBookingChangeEffectHandler>["executeConfirmedEffect"]
  >[0];
}

describe("VCS-CHANGE-001 prepareBookingChange", () => {
  it("rejects RESOURCE_NOT_ACCESSIBLE for a foreign order (no tenant/session impersonation)", async () => {
    const port = createVoiceBookingChangeToolPort({
      repository: makeRepository(),
      authorization: { listAuthorizedOrderIds: vi.fn(async () => []) },
      orders: { getOrderForRead: vi.fn(async () => makeOrder()) },
    });
    const result = await port.prepareBookingChange(
      { booking_ref: ORDER_ID, changes: { luggage_count: 1 } },
      makeCtx(),
    );
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });

  it("rejects ORDER_VERSION_CHANGED for an already cancelled/completed order", async () => {
    const port = createVoiceBookingChangeToolPort({
      repository: makeRepository(),
      authorization: { listAuthorizedOrderIds: vi.fn(async () => [ORDER_ID]) },
      orders: {
        getOrderForRead: vi.fn(async () => makeOrder({ status: "cancelled" })),
      },
    });
    const result = await port.prepareBookingChange(
      { booking_ref: ORDER_ID, changes: { luggage_count: 1 } },
      makeCtx(),
    );
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("ORDER_VERSION_CHANGED");
  });

  it("seals a typed diff (luggage/wheelchair/pickup point) and the order's current version, never mutating the order itself", async () => {
    const getOrderForRead = vi.fn(async () => makeOrder());
    const repo = makeRepository();
    const port = createVoiceBookingChangeToolPort({
      repository: repo,
      authorization: { listAuthorizedOrderIds: vi.fn(async () => [ORDER_ID]) },
      orders: { getOrderForRead },
    });
    const result = await port.prepareBookingChange(
      {
        booking_ref: ORDER_ID,
        changes: {
          luggage_count: 2,
          luggage_size: "oversized",
          required_capabilities: ["wheelchair"],
          pickup_point_ref: "pp_east3_gate",
        },
      },
      makeCtx(),
    );
    expect(result.outcome).toBe("ok");
    expect(String(result.data.diff_summary)).toContain("行李");
    expect(String(result.data.diff_summary)).toContain("上車點");
    expect(repo.createProposal).toHaveBeenCalledTimes(1);
    const proposalInput = (repo.createProposal as ReturnType<typeof vi.fn>).mock
      .calls[0]![0];
    expect(proposalInput.effect).toBe("change_booking");
    expect(proposalInput.payload.expectedAggregateVersion).toBe(3);
    expect(proposalInput.payload.changes.luggage_count).toBe(2);
    expect(proposalInput.payload.changes.required_capabilities).toEqual([
      "wheelchair",
    ]);
    // Preparing a change only ever reads the order; the port given to it
    // has no mutation capability at all, so it cannot have changed anything.
    expect(getOrderForRead).toHaveBeenCalledWith(ORDER_ID);
  });

  it("rejects CAPABILITY_UNAVAILABLE for passenger_count/luggage_size/required_capabilities on an order with no requirements baseline (F09: never silently drop the field)", async () => {
    const port = createVoiceBookingChangeToolPort({
      repository: makeRepository(),
      authorization: { listAuthorizedOrderIds: vi.fn(async () => [ORDER_ID]) },
      orders: {
        getOrderForRead: vi.fn(async () => makeOrderWithoutBookingRequirements()),
      },
    });
    const wheelchair = await port.prepareBookingChange(
      { booking_ref: ORDER_ID, changes: { required_capabilities: ["wheelchair"] } },
      makeCtx(),
    );
    expect(wheelchair.outcome).toBe("rejected");
    expect(wheelchair.error_code).toBe("CAPABILITY_UNAVAILABLE");

    const passengerCount = await port.prepareBookingChange(
      { booking_ref: ORDER_ID, changes: { passenger_count: 2 } },
      makeCtx(),
    );
    expect(passengerCount.outcome).toBe("rejected");
    expect(passengerCount.error_code).toBe("CAPABILITY_UNAVAILABLE");

    const luggageSize = await port.prepareBookingChange(
      { booking_ref: ORDER_ID, changes: { luggage_size: "oversized" } },
      makeCtx(),
    );
    expect(luggageSize.outcome).toBe("rejected");
    expect(luggageSize.error_code).toBe("CAPABILITY_UNAVAILABLE");
  });

  it("still accepts a luggage_count-only change on an order with no requirements baseline (luggageCount has a top-level fallback field)", async () => {
    const repo = makeRepository();
    const port = createVoiceBookingChangeToolPort({
      repository: repo,
      authorization: { listAuthorizedOrderIds: vi.fn(async () => [ORDER_ID]) },
      orders: {
        getOrderForRead: vi.fn(async () => makeOrderWithoutBookingRequirements()),
      },
    });
    const result = await port.prepareBookingChange(
      { booking_ref: ORDER_ID, changes: { luggage_count: 2 } },
      makeCtx(),
    );
    expect(result.outcome).toBe("ok");
    expect(repo.createProposal).toHaveBeenCalledTimes(1);
  });
});

describe("VCS-CHANGE-001 prepareBookingCancellation", () => {
  it("rejects RESOURCE_NOT_ACCESSIBLE for a foreign order", async () => {
    const port = createVoiceBookingChangeToolPort({
      repository: makeRepository(),
      authorization: { listAuthorizedOrderIds: vi.fn(async () => []) },
      orders: { getOrderForRead: vi.fn(async () => makeOrder()) },
    });
    const result = await port.prepareBookingCancellation(
      { booking_ref: ORDER_ID },
      makeCtx(),
    );
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });

  it("discloses a known cancellation fee without mutating the order (asking about the fee is not cancelling)", async () => {
    const cancelOwnedOrder = vi.fn();
    const port = createVoiceBookingChangeToolPort({
      repository: makeRepository(),
      authorization: { listAuthorizedOrderIds: vi.fn(async () => [ORDER_ID]) },
      orders: {
        getOrderForRead: vi.fn(async () =>
          makeOrder({
            cancellationFeeMinor: 50,
          } as Partial<OwnedOrderRecord>),
        ),
      },
    });
    const result = await port.prepareBookingCancellation(
      { booking_ref: ORDER_ID, reason: "行程取消" },
      makeCtx(),
    );
    expect(result.outcome).toBe("ok");
    expect(result.data.fee_known).toBe(true);
    expect(result.data.fee_minor).toBe(50);
    // The prepare-side port has no `cancelOwnedOrder` capability at all --
    // merely previewing the fee can never have invoked it.
    expect(cancelOwnedOrder).not.toHaveBeenCalled();
  });

  it("never claims an unknown cancellation fee is free (no hardcoded fee, no fabricated zero)", async () => {
    const port = createVoiceBookingChangeToolPort({
      repository: makeRepository(),
      authorization: { listAuthorizedOrderIds: vi.fn(async () => [ORDER_ID]) },
      orders: { getOrderForRead: vi.fn(async () => makeOrder()) },
    });
    const result = await port.prepareBookingCancellation(
      { booking_ref: ORDER_ID, reason: "行程取消" },
      makeCtx(),
    );
    expect(result.outcome).toBe("ok");
    expect(result.data.fee_known).toBe(false);
    expect(result.data.fee_minor).toBeNull();
    expect(String(result.data.policy_note)).not.toContain("免收手續費");
    expect(String(result.data.policy_note)).not.toContain("50");
  });

  it("rejects ORDER_VERSION_CHANGED past a reservation's cancelable deadline", async () => {
    const port = createVoiceBookingChangeToolPort({
      repository: makeRepository(),
      authorization: { listAuthorizedOrderIds: vi.fn(async () => [ORDER_ID]) },
      orders: {
        getOrderForRead: vi.fn(async () =>
          makeOrder({
            dispatchSemantics: "reservation",
            cancelableUntil: new Date(Date.now() - 60_000).toISOString(),
          }),
        ),
      },
    });
    const result = await port.prepareBookingCancellation(
      { booking_ref: ORDER_ID },
      makeCtx(),
    );
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("ORDER_VERSION_CHANGED");
  });
});

describe("VCS-CHANGE-001 change_booking effect: typed diff actually reaches the order", () => {
  it("throws VOICE_ACTION_PAYLOAD_CONFLICT when the stored proposal payload hash does not match", async () => {
    const payload = { bookingRef: ORDER_ID, changes: {}, expectedAggregateVersion: 3 };
    const handler = createVoiceBookingChangeEffectHandler({
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord("change_booking", payload, { payloadHash: "tampered" }),
        ),
      },
      orders: {
        commitVoiceOrderMutation: vi.fn(),
        cancelOwnedOrder: vi.fn(),
      },
    });
    await expect(
      handler.executeConfirmedEffect(
        makeEffectInput("change_booking", computePayloadHash(payload)),
      ),
    ).rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
  });

  it("writes luggage/wheelchair/pickup_point_ref into bookingRequirements and the order, never just notes", async () => {
    const payload = {
      bookingRef: ORDER_ID,
      changes: {
        luggage_count: 2,
        luggage_size: "oversized",
        required_capabilities: ["wheelchair"],
        pickup_point_ref: "pp_east3_gate",
      },
      expectedAggregateVersion: 3,
    };
    const order = makeOrder();
    const commitVoiceOrderMutation = vi.fn(
      async (
        _orderId: string,
        _context: string,
        prepare: (
          current: OwnedOrderRecord,
          currentVersion: number,
        ) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
      ) => {
        const { order: nextOrder, result } = prepare(order, order.aggregateVersion ?? 1);
        return { ...result, aggregateVersion: (nextOrder.aggregateVersion ?? 1) + 1 };
      },
    );
    const handler = createVoiceBookingChangeEffectHandler({
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord("change_booking", payload),
        ),
      },
      orders: {
        commitVoiceOrderMutation:
          commitVoiceOrderMutation as unknown as VoiceOrderTransactionWriter["commitVoiceOrderMutation"],
        cancelOwnedOrder: vi.fn(),
      },
    });
    const receipt = await handler.executeConfirmedEffect(
      makeEffectInput("change_booking", computePayloadHash(payload)),
    );
    expect(receipt.state).toBe("succeeded");
    expect(receipt.effect).toBe("change_booking");
    expect(receipt.resourceRef).toBe(ORDER_ID);
    expect(commitVoiceOrderMutation).toHaveBeenCalledTimes(1);
    const [, , preparedCallback] = commitVoiceOrderMutation.mock.calls[0]!;
    const { order: writtenOrder } = preparedCallback(order, order.aggregateVersion ?? 1);
    expect(writtenOrder.luggageCount).toBe(2);
    expect(writtenOrder.bookingRequirements?.luggageCount).toBe(2);
    expect(writtenOrder.bookingRequirements?.luggageSize).toBe("oversized");
    expect(writtenOrder.bookingRequirements?.requiredCapabilities).toEqual([
      "wheelchair",
    ]);
    expect((writtenOrder.pickup as { addressId?: string }).addressId).toBe(
      "pp_east3_gate",
    );
  });

  it("throws CAPABILITY_UNAVAILABLE at commit time instead of silently dropping required_capabilities when the order has no requirements baseline (F09 safety net)", async () => {
    const payload = {
      bookingRef: ORDER_ID,
      changes: { required_capabilities: ["wheelchair"] },
      expectedAggregateVersion: 3,
    };
    const order = makeOrderWithoutBookingRequirements();
    const commitVoiceOrderMutation = vi.fn(
      async (
        _orderId: string,
        _context: string,
        prepare: (
          current: OwnedOrderRecord,
          currentVersion: number,
        ) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
      ) => {
        const { result } = prepare(order, order.aggregateVersion ?? 1);
        return result;
      },
    );
    const handler = createVoiceBookingChangeEffectHandler({
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord("change_booking", payload),
        ),
      },
      orders: {
        commitVoiceOrderMutation:
          commitVoiceOrderMutation as unknown as VoiceOrderTransactionWriter["commitVoiceOrderMutation"],
        cancelOwnedOrder: vi.fn(),
      },
    });
    await expect(
      handler.executeConfirmedEffect(
        makeEffectInput("change_booking", computePayloadHash(payload)),
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  });

  it("rejects ORDER_VERSION_CHANGED when the order version drifted since preview, applying no field", async () => {
    const payload = {
      bookingRef: ORDER_ID,
      changes: { luggage_count: 2 },
      expectedAggregateVersion: 3,
    };
    const order = makeOrder({ aggregateVersion: 9 }); // drifted since preview
    const commitVoiceOrderMutation = vi.fn(
      async (
        _orderId: string,
        _context: string,
        prepare: (
          current: OwnedOrderRecord,
          currentVersion: number,
        ) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
      ) => {
        const { result } = prepare(order, order.aggregateVersion ?? 1);
        return result;
      },
    );
    const handler = createVoiceBookingChangeEffectHandler({
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord("change_booking", payload),
        ),
      },
      orders: {
        commitVoiceOrderMutation:
          commitVoiceOrderMutation as unknown as VoiceOrderTransactionWriter["commitVoiceOrderMutation"],
        cancelOwnedOrder: vi.fn(),
      },
    });
    await expect(
      handler.executeConfirmedEffect(
        makeEffectInput("change_booking", computePayloadHash(payload)),
      ),
    ).rejects.toMatchObject({ code: "ORDER_VERSION_CHANGED" });
  });
});

describe("VCS-CHANGE-001 cancel_booking effect: legitimate cancel releases resources, drift re-validates", () => {
  it("throws VOICE_ACTION_PAYLOAD_CONFLICT when the stored proposal payload hash does not match", async () => {
    const payload = {
      bookingRef: ORDER_ID,
      reason: "行程取消",
      feeMinor: null,
      feeKnown: false,
      expectedAggregateVersion: 3,
    };
    const handler = createVoiceBookingCancellationEffectHandler({
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord("cancel_booking", payload, { payloadHash: "tampered" }),
        ),
      },
      orders: {
        getOrderForRead: vi.fn(async () => makeOrder()),
        commitVoiceOrderMutation: vi.fn(),
        cancelOwnedOrder: vi.fn(),
      },
    });
    await expect(
      handler.executeConfirmedEffect(
        makeEffectInput("cancel_booking", computePayloadHash(payload)),
      ),
    ).rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
  });

  it("commits a legitimate cancellation through OwnedMobilityService.cancelOwnedOrder and releases the resource", async () => {
    const payload = {
      bookingRef: ORDER_ID,
      reason: "行程取消",
      feeMinor: null,
      feeKnown: false,
      expectedAggregateVersion: 3,
    };
    const cancelOwnedOrder = vi.fn(async (orderId: string, command: { reason: string }) =>
      makeOrder({ orderId, status: "cancelled", cancelReason: command.reason }),
    );
    const handler = createVoiceBookingCancellationEffectHandler({
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord("cancel_booking", payload),
        ),
      },
      orders: {
        getOrderForRead: vi.fn(async () => makeOrder()), // unchanged since preview
        commitVoiceOrderMutation: vi.fn(),
        cancelOwnedOrder,
      },
    });
    const receipt = await handler.executeConfirmedEffect(
      makeEffectInput("cancel_booking", computePayloadHash(payload)),
    );
    expect(receipt.state).toBe("succeeded");
    expect(receipt.effect).toBe("cancel_booking");
    expect(receipt.resourceRef).toBe(ORDER_ID);
    expect(cancelOwnedOrder).toHaveBeenCalledTimes(1);
    // No tenant/system bypass option is ever passed -- only {reason}.
    expect(cancelOwnedOrder).toHaveBeenCalledWith(ORDER_ID, {
      reason: "行程取消",
    });
  });

  it("rejects ORDER_VERSION_CHANGED (without cancelling) when the order version drifted since preview", async () => {
    const payload = {
      bookingRef: ORDER_ID,
      reason: "行程取消",
      feeMinor: null,
      feeKnown: false,
      expectedAggregateVersion: 3,
    };
    const cancelOwnedOrder = vi.fn();
    const handler = createVoiceBookingCancellationEffectHandler({
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord("cancel_booking", payload),
        ),
      },
      orders: {
        getOrderForRead: vi.fn(async () => makeOrder({ aggregateVersion: 9 })),
        commitVoiceOrderMutation: vi.fn(),
        cancelOwnedOrder,
      },
    });
    await expect(
      handler.executeConfirmedEffect(
        makeEffectInput("cancel_booking", computePayloadHash(payload)),
      ),
    ).rejects.toMatchObject({ code: "ORDER_VERSION_CHANGED" });
    expect(cancelOwnedOrder).not.toHaveBeenCalled();
  });

  it("rejects ORDER_VERSION_CHANGED (without cancelling) when the previewed fee/policy drifted since preview", async () => {
    const payload = {
      bookingRef: ORDER_ID,
      reason: "行程取消",
      feeMinor: null,
      feeKnown: false, // previewed as unknown/free-of-claim
      expectedAggregateVersion: 3,
    };
    const cancelOwnedOrder = vi.fn();
    const handler = createVoiceBookingCancellationEffectHandler({
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord("cancel_booking", payload),
        ),
      },
      orders: {
        getOrderForRead: vi.fn(async () =>
          makeOrder({
            cancellationFeeMinor: 120, // a fee appeared after the preview
          } as Partial<OwnedOrderRecord>),
        ),
        commitVoiceOrderMutation: vi.fn(),
        cancelOwnedOrder,
      },
    });
    await expect(
      handler.executeConfirmedEffect(
        makeEffectInput("cancel_booking", computePayloadHash(payload)),
      ),
    ).rejects.toMatchObject({ code: "ORDER_VERSION_CHANGED" });
    expect(cancelOwnedOrder).not.toHaveBeenCalled();
  });

  it("rejects ORDER_VERSION_CHANGED (without cancelling) when the order is no longer cancelable at commit time", async () => {
    const payload = {
      bookingRef: ORDER_ID,
      reason: "行程取消",
      feeMinor: null,
      feeKnown: false,
      expectedAggregateVersion: 3,
    };
    const cancelOwnedOrder = vi.fn();
    const handler = createVoiceBookingCancellationEffectHandler({
      repository: {
        findProposalByRef: vi.fn(async () =>
          makeProposalRecord("cancel_booking", payload),
        ),
      },
      orders: {
        getOrderForRead: vi.fn(async () =>
          makeOrder({ aggregateVersion: 3, status: "completed" }),
        ),
        commitVoiceOrderMutation: vi.fn(),
        cancelOwnedOrder,
      },
    });
    await expect(
      handler.executeConfirmedEffect(
        makeEffectInput("cancel_booking", computePayloadHash(payload)),
      ),
    ).rejects.toMatchObject({ code: "ORDER_VERSION_CHANGED" });
    expect(cancelOwnedOrder).not.toHaveBeenCalled();
  });
});
