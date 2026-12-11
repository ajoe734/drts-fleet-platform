import { describe, expect, it, vi } from "vitest";
import type { OwnedOrderRecord, TrustedExecutionContext, VoiceCapabilityTokenClaims } from "@drts/contracts";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

/**
 * VOICE-R03-QUALIFICATION-REQUALIFY-20261210: end-to-end regressions for
 * create_booking/change_booking's confirm effects now running the formal
 * `VoiceBookingDraftService.qualifyResolved` core (instead of a hardcoded
 * scopeVersion/runtimeProfileCode and an ad hoc service-area check), and
 * for create_booking's fail-closed tx/commands behavior. Driven through
 * `VoiceDomainToolPorts.executeToolCall` with a real `VoiceBookingDraftService`
 * -- only the repository/location/area/product/command boundaries are mocked.
 */

const SID = "77777777-7777-4777-8777-777777777777";
const SCOPE_ID = "88888888-8888-4888-8888-888888888888";
const CALL_ID = "call_core_qual_test";
const ORDER_ID = "ord_core_qual_1";
const OUT_OF_AREA_LAT = 99;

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

function makeLoc(overrides: Partial<Record<string, unknown>> & { address: Record<string, unknown> }) {
  return {
    rawText: String(overrides.address.address ?? ""),
    selectedCandidateId: "cand_1",
    entranceId: null,
    resolutionVersion: "provider:now",
    validUntil: new Date(Date.now() + 110_000).toISOString(),
    operationalStatus: "eligible",
    ...overrides,
    address: {
      resolvedAt: new Date().toISOString(),
      coordinateSource: "geocoder",
      geocodeConfidence: "high",
      ...overrides.address,
    },
  };
}

function makeHarness(options?: {
  scopeVersion?: number;
  operatingAuthorizationId?: string | null;
  secondScopeVersion?: number;
  withCommands?: boolean;
}) {
  const withCommands = options?.withCommands ?? true;
  const intents = new Map<string, Record<string, unknown>>();
  const proposals = new Map<string, Record<string, unknown>>();
  const orders = new Map<string, OwnedOrderRecord>();
  const locations = new Map<string, Record<string, unknown>>([
    [
      "loc_pickup_ok",
      makeLoc({ address: { address: "台北車站東三門", lat: 25.0478, lng: 121.5191 } }),
    ],
    [
      "loc_dropoff_ok",
      makeLoc({ address: { address: "台北市信義區市府路1號", lat: 25.0375, lng: 121.5637 } }),
    ],
    [
      "loc_pickup_out_of_area",
      makeLoc({ address: { address: "區外地點", lat: OUT_OF_AREA_LAT, lng: 121.5 } }),
    ],
  ]);

  let scopeCallCount = 0;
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
    findResourceScopeById: vi.fn(async () => {
      scopeCallCount += 1;
      const isSecondCall = scopeCallCount === 2;
      return {
        scopeId: SCOPE_ID,
        status: "active",
        version:
          isSecondCall && options?.secondScopeVersion !== undefined
            ? options.secondScopeVersion
            : options?.scopeVersion ?? 1,
        runtimeMapping: {
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: "taxi_realtime",
          ...(options?.operatingAuthorizationId !== undefined
            ? { operatingAuthorizationId: options.operatingAuthorizationId }
            : {}),
        },
      };
    }),
    findResolvedLocationByRef: vi.fn(async (_sid: string, ref: string) => locations.get(ref) ?? null),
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
        const fakeTx = { query: vi.fn(async () => ({ rows: [] })) };
        const executionResult = input.onConfirmed
          ? await input.onConfirmed(fakeTx, p, `conf_${input.proposalRef}`)
          : undefined;
        p.status = "consumed";
        return { ok: true as const, status: "accepted" as const, confirmationId: `conf_${input.proposalRef}`, proposal: p, executionResult };
      },
    ),
  };

  const ownedMobility = {
    getOrderForRead: vi.fn(async (id: string) => orders.get(id) ?? null),
    createVoiceOrder: vi.fn(async (order: OwnedOrderRecord) => {
      orders.set(order.orderId, { ...order, aggregateVersion: 1 });
      return orders.get(order.orderId)!;
    }),
    findOrderByVoiceIntentOrCallId: vi.fn(async () => null),
    commitVoiceOrderMutation: vi.fn(
      async (
        id: string,
        _actor: string,
        mutator: (cur: OwnedOrderRecord, ver: number) => { order: OwnedOrderRecord; result: OwnedOrderRecord },
      ) => {
        const current = orders.get(id)!;
        const { order } = mutator(current, current.aggregateVersion ?? 1);
        const next = { ...order, aggregateVersion: (current.aggregateVersion ?? 1) + 1 };
        orders.set(id, next);
        return next;
      },
    ),
  };

  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository as never, { cancelHandoff: vi.fn() } as never),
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
          evaluate: vi.fn((cmd: { pickup: { lat: number }; dropoff: { lat: number } }) => {
            const serviceable = cmd.pickup.lat !== OUT_OF_AREA_LAT && cmd.dropoff.lat !== OUT_OF_AREA_LAT;
            return {
              decision: serviceable ? ("serviceable" as const) : ("not_serviceable" as const),
              serviceProductType: "taxi_realtime" as const,
              evaluatedAt: new Date().toISOString(),
              stops: [
                { kind: "pickup" as const, location: cmd.pickup, serviceAreaCodes: [], policyCodes: [], geometryVersionRefs: [], decision: serviceable ? ("serviceable" as const) : ("not_serviceable" as const), reasonCodes: [], reasonMessages: [] },
                { kind: "dropoff" as const, location: cmd.dropoff, serviceAreaCodes: [], policyCodes: [], geometryVersionRefs: [], decision: "serviceable" as const, reasonCodes: [], reasonMessages: [] },
              ],
              serviceAreaCodes: [],
              geometryVersionRefs: [],
              reasonCodes: serviceable ? [] : ["OUT_OF_SERVICE_AREA"],
              reasonMessages: serviceable ? [] : ["Pickup is outside the serviceable area."],
            };
          }),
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
      ...(withCommands ? { commands: { enqueue: vi.fn(async () => undefined) } as never } : {}),
    },
    undefined,
    undefined,
    {
      ownedMobility: ownedMobility as never,
      complaints: undefined as never,
      paymentRefund: undefined as never,
      callbacks: undefined as never,
      handoffService: undefined as never,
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

  return { ports, ctx, orders, proposals };
}

describe("create_booking/change_booking confirm effects run the formal qualification core (VOICE-R03-QUALIFICATION-REQUALIFY-20261210)", () => {
  it("rejects a multi-fleet scope with VOICE_PRODUCT_HANDOFF_REQUIRED and does not create an order", async () => {
    const h = makeHarness({ operatingAuthorizationId: "auth_multi_1" });
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_ok",
          dropoff_location_ref: "loc_dropoff_ok",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("prep_multi_fleet"),
    );
    expect(prep.outcome).toBe("ok");
    await expect(
      h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
        },
        h.ctx("exec_multi_fleet"),
      ),
    ).rejects.toMatchObject({ code: "VOICE_PRODUCT_HANDOFF_REQUIRED" });
    expect(h.orders.size).toBe(0);
  });

  it("rejects with VOICE_QUALIFICATION_STALE when the scope version changes mid-flight and does not create an order", async () => {
    const h = makeHarness({ scopeVersion: 1, secondScopeVersion: 2 });
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_ok",
          dropoff_location_ref: "loc_dropoff_ok",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("prep_stale"),
    );
    expect(prep.outcome).toBe("ok");
    await expect(
      h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
        },
        h.ctx("exec_stale"),
      ),
    ).rejects.toMatchObject({ code: "VOICE_QUALIFICATION_STALE" });
    expect(h.orders.size).toBe(0);
  });

  it("persists the current live scope version on qualification instead of a hardcoded scopeVersion", async () => {
    const h = makeHarness({ scopeVersion: 7 });
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_ok",
          dropoff_location_ref: "loc_dropoff_ok",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("prep_live_version"),
    );
    expect(prep.outcome).toBe("ok");
    const exec = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
      },
      h.ctx("exec_live_version"),
    );
    expect(exec.outcome).toBe("ok");
    const created = h.orders.get(String(exec.data.booking_ref))!;
    expect(created.bookingQualification?.scopeVersion).toBe(7);
  });

  it("rejects a wheelchair requirement with BOOKING_REQUIREMENTS_UNSUPPORTED and does not create an order", async () => {
    const h = makeHarness();
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_ok",
          dropoff_location_ref: "loc_dropoff_ok",
          timing: { mode: "on_demand" },
          passenger_count: 1,
          required_capabilities: ["wheelchair"],
        },
      },
      h.ctx("prep_wheelchair"),
    );
    expect(prep.outcome).toBe("ok");
    await expect(
      h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
        },
        h.ctx("exec_wheelchair"),
      ),
    ).rejects.toMatchObject({ code: "BOOKING_REQUIREMENTS_UNSUPPORTED" });
    expect(h.orders.size).toBe(0);
  });

  it("rejects change_booking to an out-of-area pickup with PICKUP_NOT_SERVICEABLE and leaves the order unchanged", async () => {
    const h = makeHarness();
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_ok",
          dropoff_location_ref: "loc_dropoff_ok",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("prep_base"),
    );
    const exec = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
      },
      h.ctx("exec_base"),
    );
    expect(exec.outcome).toBe("ok");
    const bookingRef = String(exec.data.booking_ref);

    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const chgPrep = await h.ports.executeToolCall(
      {
        name: "prepare_booking_change",
        args: {
          booking_ref: bookingRef,
          changes: {
            timing: { mode: "scheduled", pickup_at: futureIso, time_zone: "Asia/Taipei" },
            pickup_location_ref: "loc_pickup_out_of_area",
          },
        },
      },
      h.ctx("prep_chg_out_of_area", [bookingRef]),
    );
    expect(chgPrep.outcome).toBe("ok");
    const chgExec = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: String(chgPrep.data.proposal_ref), decision: "confirm" },
      },
      h.ctx("exec_chg_out_of_area", [bookingRef]),
    );
    expect(chgExec.outcome).toBe("rejected");
    expect(chgExec.error_code).toBe("PICKUP_NOT_SERVICEABLE");
    expect(h.orders.get(bookingRef)?.timingMode).toBe("on_demand");
  });

  it("fails closed without tx/commands: respond_to_confirmation rejects create_booking and leaves no orphan order", async () => {
    const h = makeHarness({ withCommands: false });
    const prep = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc_pickup_ok",
          dropoff_location_ref: "loc_dropoff_ok",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.ctx("prep_no_commands"),
    );
    expect(prep.outcome).toBe("ok");
    const exec = await h.ports.executeToolCall(
      {
        name: "respond_to_confirmation",
        args: { proposal_ref: String(prep.data.proposal_ref), decision: "confirm" },
      },
      h.ctx("exec_no_commands"),
    );
    expect(exec.outcome).toBe("rejected");
    expect(exec.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(h.orders.size).toBe(0);
  });
});
