/**
 * One call against the formal VoiceLocationService and VoiceDomainToolPorts.
 * In memory: the geocoding provider and the repository rows. Everything that
 * decides what is said, shortened or refused is production code.
 */
import {
  voiceAgentToolCallSchema,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import type { UpdateServiceProductCommand } from "../../../apps/api/src/modules/service-product/service-product.types";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import type { Field, Stops } from "./fixture";

const SID = "44444444-4444-4444-8444-444444444444";
const SCOPE_ID = "55555555-5555-4555-8555-555555555555";
export const ORDER_ID = "3f2a9c1b-7d4e-4a52-9b1c-0d6e8f7a1234";

/** How the passenger looks. A readback that is too long may leave out this, and
 * nothing else that the caller said. */
export const LOOKS = Array(2)
  .fill(
    "乘客穿深紅色外套和黑色長褲，戴白色帽子和黑色眼鏡，背綠色背包和灰色圍巾",
  )
  .join("，");

type Row = Record<string, unknown> & {
  locationTaskRef: string;
  taskRef: string;
  field: Field;
  resolutionVersion: number;
  locationRef: string | null;
  pickupPlan: Record<string, unknown> | null;
  resolvedLocation: { address: Record<string, unknown> } | null;
};

/** What the proposal keeps when an immediate taxi is sold by the meter alone. */
export const METER = {
  defaultBillingMode: "meter",
  meterRequired: true,
  fixedFareAllowed: false,
  allowedLicenseTypes: ["multi_purpose_taxi", "taxi"],
  priced: false,
};

/** The production service catalog, in memory. By default an immediate taxi is
 * sold by the meter, as in a deployment that takes voice bookings. */
export function taxiCatalog(
  over: UpdateServiceProductCommand = {},
  policy: { active?: boolean; effectiveUntil?: string } = {},
) {
  const products = new ServiceProductService({
    recordAuditLog: () => undefined,
  } as never);
  products.createServiceProduct({
    serviceProductType: "taxi_realtime",
    displayName: "一般計程車即時叫車",
    timing: "realtime",
    defaultBillingMode: "meter",
    ...over,
  } as never);
  products.upsertRuntimeProfilePolicy({
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
    active: true,
    effectiveFrom: "2026-01-01T00:00:00.000Z",
    ...policy,
  });
  return products;
}

export interface CallOptions {
  /** Null when the catalog is not wired. */
  products?: ServiceProductService | null;
  /** Fields of the stored resource scope. */
  scope?: Record<string, unknown>;
  orderId?: string;
  /** Fields of the stored order, e.g. a known cancellation fee. */
  order?: Record<string, unknown>;
  /** A customer case that this call may add to. */
  caseRef?: string;
}

export function startCall(
  stops: Stops,
  {
    products = taxiCatalog(),
    scope = {},
    orderId = ORDER_ID,
    order = {},
    caseRef = "",
  }: CallOptions = {},
) {
  const places = Object.values(stops).map((stop) => stop.place);
  const geo = {
    health: () => ({ status: "healthy", failClosed: false, mode: "external" }),
    search: async ({ q }: { q: string }) => ({
      degraded: false,
      candidates: [stops[q.includes("上車處") ? "pickup" : "dropoff"].place],
    }),
    resolve: async ({ placeId }: { placeId: string }) => {
      const found = places.find((p) => p.placeId === placeId)!;
      return {
        provider: "google",
        resolvedAt: new Date().toISOString(),
        address: {
          address: found.address,
          normalizedAddress: found.address,
          ...found.location,
          placeId,
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      };
    },
  } as unknown as GeoService;
  const rows = new Map<string, Row>();
  const proposals: Record<string, unknown>[] = [];
  const resolved = (row: Row | undefined) =>
    row?.resolvedLocation
      ? {
          ...row.resolvedLocation,
          pickupPlan: row.pickupPlan,
          operationalStatus: "eligible",
        }
      : null;
  const repository = {
    // Row locking and task binding are proven by the PostgreSQL suite.
    isEnabled: () => false,
    findSessionById: async () => ({
      voiceSessionId: SID,
      callId: "call-1",
      resourceScopeId: SCOPE_ID,
      sessionVersion: 1,
      leaseEpoch: 1,
      controlOwner: "ai",
      dialogState: "collecting",
      conversationMode: "active",
    }),
    findResourceScopeById: async () => ({
      scopeId: SCOPE_ID,
      version: 1,
      status: "active",
      runtimeMapping: {
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
      },
      ...scope,
    }),
    findLocationTaskByRef: async (ref: string) => rows.get(ref) ?? null,
    upsertLocationTask: async (input: Row) => {
      const next = {
        ...input,
        resolutionVersion:
          (rows.get(input.locationTaskRef)?.resolutionVersion ?? 0) + 1,
      };
      rows.set(next.locationTaskRef, next);
      return next;
    },
    findResolvedLocationByRef: async (_sid: string, ref: string) =>
      resolved([...rows.values()].find((r) => r.locationRef === ref)),
    findResolvedPickupByPointRef: async (_sid: string, ref: string) =>
      resolved(
        [...rows.values()].find((r) => r.pickupPlan?.pickupPointRef === ref),
      ),
    listActiveIdentityGrants: async () => [],
    listCallResourceLinks: async () => [{ resourceRef: caseRef }],
    createOrGetTaskIntent: async (input: Record<string, unknown>) => ({
      intentId: "intent-1",
      status: "drafting",
      ...input,
    }),
    createProposal: async (input: Record<string, unknown>) => {
      const proposal = { proposalId: "pid-1", status: "prepared", ...input };
      proposals.push(proposal);
      return proposal;
    },
  } as unknown as VoiceBookingRepository;
  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository, {} as never),
    undefined,
    undefined,
    { repository, sessions: {}, contacts: {}, drafts: {} } as never,
    undefined,
    undefined,
    {
      ...(products ? { products } : {}),
      locationService: new VoiceLocationService(geo),
      ownedMobility: {
        getOrderForRead: async () => ({
          orderId,
          status: "created",
          aggregateVersion: 1,
          ...order,
        }),
      },
    } as never,
  );

  let calls = 0;
  const tool = (raw: unknown): Promise<VoiceToolExecutionResult> => {
    const id = `call-${++calls}`;
    return ports.executeToolCall(voiceAgentToolCallSchema.parse(raw), {
      claims: {
        iss: "test",
        aud: "voice-tool-gateway",
        exp: Math.floor(Date.now() / 1000) + 60,
        servicePrincipalId: "svc-voice-media-worker",
        voiceSessionId: SID,
        resourceScopeId: SCOPE_ID,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute"],
      },
      trustedContext: {
        voiceSessionId: SID,
        resourceScopeId: SCOPE_ID,
        routeProfileVersion: 1,
        controlOwner: "ai",
        leaseEpoch: 1,
        sessionVersion: 1,
        providerConnectionGeneration: 1,
        providerResponseId: `resp-${id}`,
        providerCallId: id,
        executionRef: `exec-${id}`,
        sourceUtteranceRefs: ["utt-1"],
        inputEpoch: 1,
        lastProcessedInputSequence: 1,
      },
      authorizedOrderIds: [orderId],
      verifiedCallScope: null,
      signal: new AbortController().signal,
    });
  };

  /** Search and select a stop with the caller's clues, as the model does. */
  async function stop(field: Field) {
    const { clues, point } = stops[field];
    const found = await tool({
      name: "resolve_location",
      args: {
        mode: "search",
        field,
        description: field === "pickup" ? "上車處" : "下車處",
        ...(clues ? { clues } : {}),
      },
    });
    const [candidate] = found.data.candidates as { candidate_ref: string }[];
    const selected = await tool({
      name: "resolve_location",
      args: {
        mode: "select",
        field,
        location_task_ref: found.data.location_task_ref,
        expected_resolution_version: found.data.resolution_version,
        candidate_ref: candidate!.candidate_ref,
        ...(point ? { pickup_point_ref: point } : {}),
      },
    });
    if (selected.outcome !== "ok") throw new Error(JSON.stringify(selected));
    const row = rows.get(String(found.data.location_task_ref))!;
    return {
      ref: String(selected.data.location_ref),
      driver: String(row.resolvedLocation!.address.address),
    };
  }

  return { tool, stop, proposals };
}

/** Select both stops and prepare the booking. */
export async function book(
  stops: Stops,
  over: Record<string, unknown> = {},
  options: CallOptions = {},
) {
  const call = startCall(stops, options);
  const pickup = await call.stop("pickup");
  const dropoff = await call.stop("dropoff");
  const result = await call.tool({
    name: "prepare_booking",
    args: {
      pickup_location_ref: pickup.ref,
      dropoff_location_ref: dropoff.ref,
      timing: { mode: "on_demand" },
      passenger_count: 1,
      ...over,
    },
  });
  return {
    result,
    readback: String(result.data.authoritative_readback ?? ""),
    driver: { pickup: pickup.driver, dropoff: dropoff.driver },
    proposals: call.proposals,
  };
}
