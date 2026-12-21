import { describe, expect, it, vi } from "vitest";
import {
  voiceAgentToolArgsSchemas,
  voiceAgentToolCallSchema,
  type OwnedOrderRecord,
} from "@drts/contracts";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import type { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { prepareVoiceOrder } from "../../../apps/api/src/modules/owned-mobility/voice-order-preparation";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { VehicleEligibilityService } from "../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import type {
  VoiceBookingRepository,
  VoiceProposalRecord,
  VoiceQueryExecutor,
} from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { voiceCommandFixture } from "../../support/voice-booking-command-fixture";
import { context } from "../voice-w7-sip-replay-prep/seams";

const changesSchema =
  voiceAgentToolArgsSchemas.prepare_booking_change.shape.changes;
type Changes = ReturnType<typeof changesSchema.parse>;

const examples = {
  pickup_location_ref: "loc_pickup",
  pickup_point_ref: "point_north",
  dropoff_location_ref: "loc_dropoff",
  timing: {
    mode: "scheduled",
    pickup_at: new Date(Date.now() + 3_600_000).toISOString(),
    time_zone: "Asia/Taipei",
  },
  passenger_count: 3,
  luggage_count: 2,
  // Ordinary taxis can only requalify standard luggage and no special equipment.
  luggage_size: "standard",
  required_capabilities: [],
  passenger_instructions: "請在北門等候",
} satisfies Required<Changes>;

function taxiProducts() {
  const products = new ServiceProductService(new AuditNotificationService());
  products.createServiceProduct({
    serviceProductType: "taxi_reservation",
    displayName: "Taxi Reservation",
    timing: "reservation",
    defaultBillingMode: "meter",
    active: true,
  });
  for (const code of ["taxi_realtime", "taxi_reservation"] as const) {
    products.upsertRuntimeProfilePolicy({
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: code,
      active: true,
      effectiveFrom: "2020-01-01T00:00:00.000Z",
    });
  }
  return products;
}

function changeStorage(
  fixture: ReturnType<typeof voiceCommandFixture>,
  orderId: string,
) {
  const { request, authority, scopeId, callId, snapshot, now } = fixture;
  const { voiceSessionId } = request;
  const stop = (address: string, lat: number, lng: number) => ({
    ...snapshot.bookingQualification.pickup,
    rawText: address,
    selectedCandidateId: `candidate-${address}`,
    address: {
      ...snapshot.bookingQualification.pickup.address,
      address,
      normalizedAddress: address,
      lat,
      lng,
    },
  });
  const pickup = stop("中山區北門", 25.055, 121.525);
  const locations = new Map([
    [examples.pickup_location_ref, pickup],
    [examples.dropoff_location_ref, stop("市府路一號", 25.0375, 121.5637)],
  ]);
  const scope = {
    scopeId,
    brandId: authority.brandId,
    status: "active",
    version: 1,
    runtimeMapping: {
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
    },
  };
  const proposals = new Map<string, VoiceProposalRecord>();
  const repository = {
    isEnabled: () => false,
    findSessionById: async () => ({
      voiceSessionId,
      callId,
      resourceScopeId: scopeId,
      controlOwner: "ai",
      dialogState: "active",
      sessionVersion: 1,
      inputEpoch: 1,
    }),
    findResourceScopeById: async () => scope,
    listSessionIntents: async () => [
      {
        intentId: request.intentId,
        action: "create_owned_order",
        boundOrderId: orderId,
      },
    ],
    findReceiptByActionKey: async () => ({ status: "succeeded", orderId }),
    findResolvedLocationByRef: async (sid: string, ref: string) =>
      sid === voiceSessionId ? (locations.get(ref) ?? null) : null,
    findResolvedPickupByPointRef: async (sid: string, ref: string) =>
      sid === voiceSessionId && ref === examples.pickup_point_ref
        ? { ...pickup, pickupPlan: { pickupPointRef: ref } }
        : null,
    createOrGetTaskIntent: async (
      input: Parameters<VoiceBookingRepository["createOrGetTaskIntent"]>[0],
    ) => ({
      ...input,
      intentId: "change",
      status: "drafting",
      boundOrderId: null,
    }),
    createProposal: async (
      input: Parameters<VoiceBookingRepository["createProposal"]>[0],
    ) => {
      const proposal = {
        identityGrantRef: null,
        amountMinor: null,
        amountBasis: null,
        currency: null,
        ...input,
        proposalId: "proposal",
        status: "prepared",
        createdAt: now,
        updatedAt: now,
      };
      proposals.set(input.proposalRef, proposal);
      return proposal;
    },
    findProposalByRef: async (ref: string) => proposals.get(ref) ?? null,
    bindIntentResource: async () => undefined,
    upsertCallResourceLink: async () => undefined,
    appendApplicationEvent: async () => undefined,
  } as unknown as VoiceBookingRepository;

  // Substitute playback and transaction storage, but execute the domain
  // callback against the exact proposal saved by prepare_booking_change.
  const tx: VoiceQueryExecutor = {
    query: async () => ({
      command: "SELECT",
      oid: 0,
      fields: [],
      rows: [],
      rowCount: 0,
    }),
  };
  const confirmation = {
    async respondToProposalConfirmation(
      input: Parameters<
        VoiceConfirmationService["respondToProposalConfirmation"]
      >[0],
    ) {
      expect(input.decision).toBe("confirm");
      const proposal = proposals.get(input.proposalRef)!;
      await input.onConfirmed!(tx, proposal, "confirmation");
      return {
        ok: true,
        status: "accepted",
        proposal,
        confirmationId: "confirmation",
      };
    },
  };
  return { repository, scope, confirmation, proposals };
}

async function prepareChange(changes: Changes) {
  const fixture = voiceCommandFixture();
  const { request, authority, scopeId, callId, checkpointId, snapshot } =
    fixture;
  const { voiceSessionId } = request;
  const initial = prepareVoiceOrder({
    commandId: "original",
    callId,
    intentId: request.intentId,
    resourceScopeId: scopeId,
    confirmationId: request.confirmationId,
    recordingId: "recording",
    checkpointId,
    actorId: authority.actorId,
    snapshotHash: request.snapshotHash,
    snapshot,
  });
  const { orderId } = initial;
  const state: { order: OwnedOrderRecord } = {
    order: { ...initial, aggregateVersion: 3 },
  };
  const { repository, scope, confirmation, proposals } = changeStorage(
    fixture,
    orderId,
  );
  const getOrderForRead = vi.fn(async () => state.order);
  const commitVoiceOrderMutation = vi.fn(
    async (
      _id: string,
      _reason: string,
      apply: Parameters<OwnedMobilityService["commitVoiceOrderMutation"]>[2],
    ) => {
      const version = state.order.aggregateVersion!;
      const { order } = apply(state.order, version);
      state.order = { ...order, aggregateVersion: version + 1 };
      return { order: state.order };
    },
  );
  const products = taxiProducts();
  const drafts = new VoiceBookingDraftService(
    repository,
    {} as never,
    new ServiceAreaService(),
    products,
  );
  const qualify = vi.spyOn(drafts, "qualifyResolved");
  // Keep these edits on the ordinary change path when #3887 checks capacity.
  const vehicleEligibility = new VehicleEligibilityService(
    {} as never,
    undefined,
    undefined,
    products,
  );
  const taxi = vehicleEligibility
    .listMatrix()
    .find((row) => row.licenseType === "taxi")!;
  taxi.supportedProducts.push("taxi_reservation");
  const domain = {
    ownedMobility: {
      getOrderForRead,
      commitVoiceOrderMutation,
    } as unknown as OwnedMobilityService,
    vehicleEligibility,
    vehicleMatrix: { loadAll: async () => [taxi] },
  };
  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository, {} as never),
    undefined,
    undefined,
    {
      sessions: {} as never,
      contacts: {} as never,
      repository,
      drafts,
      confirmation: confirmation as unknown as VoiceConfirmationService,
      credential: "test",
    },
    undefined,
    undefined,
    domain,
  );
  const run = (
    name: "prepare_booking_change" | "respond_to_confirmation",
    args: unknown,
  ) =>
    ports.executeToolCall(voiceAgentToolCallSchema.parse({ name, args }), {
      claims: {
        iss: "drts_voice_capability_issuer",
        aud: "voice-tool-gateway",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
        servicePrincipalId: authority.actorId,
        voiceSessionId,
        resourceScopeId: scopeId,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute", "order_read_bound"],
      },
      trustedContext: {
        ...context(name).trusted,
        voiceSessionId,
        resourceScopeId: scopeId,
      },
      verifiedCallScope: { lineBindingId: "line", resourceScope: scope },
      authorizedOrderIds: [orderId],
      signal: new AbortController().signal,
    });

  const original = structuredClone(state.order);
  const prepared = await run("prepare_booking_change", {
    booking_ref: orderId,
    changes,
  });
  expect(prepared).toMatchObject({
    outcome: "ok",
    data: { effect: "change_booking", proposal_ref: expect.any(String) },
  });
  const ref = String(prepared.data.proposal_ref);
  const proposal = proposals.get(ref)!;
  expect(proposal.payload.expectedAggregateVersion).toBe(
    original.aggregateVersion,
  );
  expect(proposal.payload.changes).toStrictEqual(changes);
  expect(state.order).toStrictEqual(original);
  expect(qualify).not.toHaveBeenCalled();
  expect(commitVoiceOrderMutation).not.toHaveBeenCalled();
  getOrderForRead.mockClear();
  return {
    state,
    qualify,
    commitVoiceOrderMutation,
    async confirm() {
      const result = await run("respond_to_confirmation", {
        proposal_ref: ref,
        decision: "confirm",
      });
      expect(getOrderForRead).toHaveBeenCalledWith(orderId);
      return result;
    },
  };
}

describe.each(changesSchema.keyof().options)(
  "V17 change_booking / %s",
  (field) => {
    const changes = changesSchema.parse({ [field]: examples[field] });

    it("requalifies and commits once with both snapshots", async () => {
      const h = await prepareChange(changes);
      const before = h.state.order;
      expect(await h.confirm()).toMatchObject({
        outcome: "ok",
        data: { effect: "change_booking", receipt_status: "succeeded" },
      });
      expect(h.qualify).toHaveBeenCalledTimes(1);
      expect(h.commitVoiceOrderMutation).toHaveBeenCalledTimes(1);
      expect(h.state.order.aggregateVersion).toBe(before.aggregateVersion! + 1);
      expect(h.state.order.bookingRequirements?.validationReference).not.toBe(
        before.bookingRequirements?.validationReference,
      );
    });

    it.each(["bookingQualification", "bookingRequirements"] as const)(
      "rejects a missing %s at confirmation without changing the order",
      async (missing) => {
        const h = await prepareChange(changes);
        // Lose exactly one snapshot after preview, keeping the sealed version.
        expect(h.state.order.bookingQualification).toBeDefined();
        expect(h.state.order.bookingRequirements).toBeDefined();
        h.state.order = structuredClone(h.state.order);
        delete h.state.order[missing];
        const before = structuredClone(h.state.order);
        expect(await h.confirm()).toMatchObject({
          outcome: "rejected",
          error_code: "CAPABILITY_UNAVAILABLE",
          error_message: expect.stringContaining(
            "missing a qualification snapshot",
          ),
        });
        expect(h.qualify).not.toHaveBeenCalled();
        expect(h.commitVoiceOrderMutation).not.toHaveBeenCalled();
        expect(h.state.order.aggregateVersion).toBe(before.aggregateVersion);
        expect(h.state.order).toStrictEqual(before);
      },
    );
  },
);
