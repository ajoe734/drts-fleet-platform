import { describe, expect, it, vi } from "vitest";
import type {
  TrustedExecutionContext,
  VoiceCapabilityTokenClaims,
  VoiceDispatchProjectionView,
} from "@drts/contracts";

import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import type { VoiceHandoffService } from "../../../apps/api/src/modules/voice-booking/voice-handoff.service";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import type { VoiceDispatchProjectionService } from "../../../apps/api/src/modules/voice-booking/voice-dispatch-projection.service";

const SESSION_ID = "22222222-2222-2222-2222-222222222222";
const SCOPE_ID = "33333333-3333-3333-3333-333333333333";

function claims(
  overrides: Partial<VoiceCapabilityTokenClaims> = {},
): VoiceCapabilityTokenClaims {
  return {
    iss: "drts_voice_capability_issuer",
    aud: "voice-tool-gateway",
    exp: Math.floor(Date.now() / 1000) + 60,
    servicePrincipalId: "svc-voice-media-worker",
    voiceSessionId: SESSION_ID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: [
      "session_execute",
      "address_resolve",
      "order_read_bound",
      "handoff_request",
    ],
    ...overrides,
  };
}

function trustedContext(
  overrides: Partial<TrustedExecutionContext> = {},
): TrustedExecutionContext {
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
    ...overrides,
  };
}

function locationBookingHarness() {
  const tasks = new Map<string, Record<string, unknown>>();
  const repository = {
    findSessionById: vi.fn(async () => ({
      voiceSessionId: SESSION_ID,
      callId: "call-reg-1",
      resourceScopeId: SCOPE_ID,
    })),
    findLocationTaskByRef: vi.fn(async (ref: string) => tasks.get(ref) ?? null),
    upsertLocationTask: vi.fn(async (input: Record<string, unknown>) => {
      const existing = tasks.get(String(input.locationTaskRef));
      const next = {
        ...input,
        resolutionVersion: existing
          ? Number(existing.resolutionVersion) + 1
          : 1,
      };
      tasks.set(String(input.locationTaskRef), next);
      return next;
    }),
    invalidateProposalsForTask: vi.fn(async () => 0),
  } as unknown as VoiceBookingRepository;

  return {
    sessions: {} as never,
    contacts: {} as never,
    repository,
    drafts: {} as never,
    confirmation: {} as never,
    credential: "test-cred",
  };
}

function context(
  overrides: Partial<{
    authorizedOrderIds: string[];
    signal: AbortSignal;
  }> = {},
) {
  return {
    claims: claims(),
    trustedContext: trustedContext(),
    authorizedOrderIds: [],
    verifiedCallScope: null,
    signal: new AbortController().signal,
    ...overrides,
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

describe("VoiceDomainToolPorts.executeToolCall resolve_location", () => {
  it("lists up to three real GeoService candidates, mapped to the tool result contract", async () => {
    const search = vi.fn(async () => ({
      candidates: [
        {
          candidateId: "cand-1",
          provider: "google",
          placeId: "place-1",
          displayName: "台北車站",
          address: "台北市中正區北平西路3號",
          district: "中正區",
          confidence: "high" as const,
        },
        {
          candidateId: "cand-2",
          provider: "google",
          placeId: null,
          providerCandidateId: "provider-cand-2",
          displayName: "台北車站(東側)",
          address: "台北市中正區忠孝西路一段",
          locality: "台北市",
          confidence: "medium" as const,
        },
      ],
      provider: "google",
      generatedAt: "2026-10-18T00:00:00.000Z",
    }));
    const geo = {
      health: vi.fn(() => ({
        status: "healthy",
        failClosed: false,
        mode: "external",
      })),
      search,
    } as unknown as GeoService;
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      geo,
      undefined,
      locationBookingHarness(),
    );

    const result = await ports.executeToolCall(
      {
        name: "resolve_location",
        args: { mode: "search", field: "pickup", description: "台北車站" },
      },
      context(),
    );

    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        q: "台北車站",
        limit: 5,
        surface: "callcenter",
      }),
    );
    expect(result.outcome).toBe("needs_input");
    expect(result.data.candidates).toEqual([
      expect.objectContaining({ label: "台北車站", region: "中正區" }),
      expect.objectContaining({ label: "台北車站(東側)", region: "台北市" }),
    ]);
  });

  it("assigns stable opaque candidate_ref identifiers without empty values", async () => {
    const geo = {
      health: vi.fn(() => ({
        status: "healthy",
        failClosed: false,
        mode: "external",
      })),
      search: vi.fn(async () => ({
        candidates: [
          {
            candidateId: "cand-only",
            provider: "mock",
            displayName: "測試地點",
            address: "測試地址",
            confidence: "low" as const,
          },
        ],
        provider: "mock",
        generatedAt: "2026-10-18T00:00:00.000Z",
      })),
    } as unknown as GeoService;
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      geo,
      undefined,
      locationBookingHarness(),
    );

    const result = await ports.executeToolCall(
      {
        name: "resolve_location",
        args: { mode: "search", field: "pickup", description: "測試" },
      },
      context(),
    );

    const candidates = result.data.candidates as Array<{
      candidate_ref: string;
      label: string;
    }>;
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.candidate_ref).toMatch(/^cand_/);
    expect(candidates[0]!.label).toBe("測試地點");
  });

  it("fails closed with outcome unavailable when the provider is degraded/fixture", async () => {
    const geo = {
      health: vi.fn(() => ({
        status: "healthy",
        failClosed: false,
        mode: "fixture",
      })),
      search: vi.fn(),
    } as unknown as GeoService;
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      geo,
      undefined,
      locationBookingHarness(),
    );

    const result = await ports.executeToolCall(
      {
        name: "resolve_location",
        args: { mode: "search", field: "pickup", description: "台北車站" },
      },
      context(),
    );
    expect(result.outcome).toBe("unavailable");
    expect(geo.search).not.toHaveBeenCalled();
  });

  it("fails closed with outcome unavailable when no GeoService is wired", async () => {
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      undefined,
      undefined,
      locationBookingHarness(),
    );

    const result = await ports.executeToolCall(
      {
        name: "resolve_location",
        args: { mode: "search", field: "pickup", description: "台北車站" },
      },
      context(),
    );
    expect(result.outcome).toBe("unavailable");
  });
});

describe("VoiceDomainToolPorts.executeToolCall get_booking", () => {
  function dispatchView(
    overrides: Partial<VoiceDispatchProjectionView> = {},
  ): VoiceDispatchProjectionView {
    return {
      projection: "matching",
      announcement: "已受理，正在找車",
      orderId: "order-1",
      orderStatus: "created",
      orderVersion: 1,
      assignmentId: null,
      assignmentVersion: null,
      driverTaskId: null,
      driverTaskStatus: null,
      observedAt: "2026-10-18T00:00:00.000Z",
      acceptedAt: null,
      etaMinutes: null,
      etaSource: null,
      driverId: null,
      vehicleId: null,
      reasonCode: null,
      reasonNote: null,
      ...overrides,
    };
  }

  it("projects the real dispatch status when order is authorized", async () => {
    const projectDispatch = vi.fn(async () =>
      dispatchView({ projection: "accepted", announcement: "司機已接單" }),
    );
    const dispatchProjection = {
      projectDispatch,
    } as unknown as VoiceDispatchProjectionService;
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      undefined,
      dispatchProjection,
    );

    const result = await ports.executeToolCall(
      { name: "get_booking", args: { booking_ref: "order-1" } },
      context({ authorizedOrderIds: ["order-1"] }),
    );

    expect(projectDispatch).toHaveBeenCalledWith("order-1");
    expect(result.outcome).toBe("ok");
    expect(result.data).toMatchObject({
      booking_ref: "order-1",
      dispatch_announcement: "司機已接單",
    });
  });

  it("never calls dispatch projection when booking_ref is not authorized in this session", async () => {
    const projectDispatch = vi.fn();
    const dispatchProjection = {
      projectDispatch,
    } as unknown as VoiceDispatchProjectionService;
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      undefined,
      dispatchProjection,
    );

    const result = await ports.executeToolCall(
      { name: "get_booking", args: { booking_ref: "order-1" } },
      context({ authorizedOrderIds: [] }),
    );

    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
    expect(projectDispatch).not.toHaveBeenCalled();
  });

  it("rejects with RESOURCE_NOT_ACCESSIBLE when neither dispatchProjection nor ownedMobility is wired (defense in depth)", async () => {
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      undefined,
      undefined,
    );

    const result = await ports.executeToolCall(
      { name: "get_booking", args: { booking_ref: "order-1" } },
      context({ authorizedOrderIds: ["order-1"] }),
    );
    expect(result.outcome).toBe("rejected");
    expect(result.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });
});

describe("VoiceDomainToolPorts.executeToolCall fail-closed defaults & handoff delegation", () => {
  it("returns unavailable when booking continuation dependencies are absent", async () => {
    const ports = new VoiceDomainToolPorts(
      buildHandoffPorts(),
      undefined,
      undefined,
    );

    const prepareRes = await ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      context(),
    );
    expect(prepareRes.outcome).toBe("unavailable");
    expect(prepareRes.error_code).toBe("CAPABILITY_UNAVAILABLE");

    const presentRes = await ports.executeToolCall(
      { name: "present_confirmation", args: { proposal_ref: "prop-1" } },
      context(),
    );
    expect(presentRes.outcome).toBe("unavailable");
    expect(presentRes.error_code).toBe("CAPABILITY_UNAVAILABLE");
  });

  it("delegates request_handoff to VoiceHandoffToolPorts", async () => {
    const repository = {
      findSessionById: vi.fn(async () => ({
        voiceSessionId: claims().voiceSessionId,
        sessionVersion: 5,
        inputEpoch: 1,
      })),
    } as unknown as VoiceBookingRepository;
    const enqueueWaitingHandoff = vi.fn(async () => ({
      handoffRef: "handoff-1",
      handoffVersion: 1,
      status: "queued" as const,
      conversationMode: "handoff_wait",
      canCancel: true,
    }));
    const handoffService = {
      enqueueWaitingHandoff,
    } as unknown as VoiceHandoffService;
    const handoffPorts = new VoiceHandoffToolPorts(repository, handoffService);
    const ports = new VoiceDomainToolPorts(handoffPorts, undefined, undefined);

    const result = await ports.executeToolCall(
      {
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "customer_requested",
          customer_goal: "speak_with_human_agent",
        },
      },
      context(),
    );

    expect(enqueueWaitingHandoff).toHaveBeenCalled();
    expect(result.outcome).toBe("ok");
    expect(result.data).toMatchObject({
      status: "queued",
      handoff_ref: "handoff-1",
    });
  });
});
