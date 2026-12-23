/**
 * VOICE-LOCATION-REJECT-DEGRADED-20261223: one simulated call in memory.
 *
 * Real: the tool contract schema, VoiceDomainToolPorts, VoiceLocationService
 * and the media worker's own NativeProviderRecovery bookkeeping.
 * In memory: the geocoding provider and the repository rows. The rows follow
 * voice.location_task: one row per call, task and stop, and every write
 * compares and advances resolution_version. Locking, constraints, the gateway
 * and order creation are covered by
 * tests/integration/voice-customer-service/r03-location-reject-degraded.integration.test.ts.
 */
import {
  voiceAgentToolCallSchema,
  type GeocodeCandidate,
  type GeoPoint,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { NativeProviderRecovery } from "../../../apps/voice-media-worker/src/server/native-provider-recovery";

const SID = "44444444-4444-4444-8444-444444444444";
const SCOPE_ID = "55555555-5555-4555-8555-555555555555";

export type Field = "pickup" | "dropoff";
export type Row = Record<string, unknown> & {
  locationTaskRef: string;
  voiceSessionId: string;
  taskRef: string;
  field: Field;
  resolutionVersion: number;
  resolutionState: string;
  candidates: Record<string, unknown>[];
  rejectedCandidateRefs: string[];
  selectedCandidateRef: string | null;
  locationRef: string | null;
  operationalStatus: string;
  expiresAt: string | null;
};
export type Found = {
  task_ref: string;
  location_task_ref: string;
  resolution_version: number;
  candidates: { candidate_ref: string; label: string }[];
};
export type Step = {
  status: string;
  fill?: string[];
  next_call: { name: string; args: Record<string, unknown> };
};

/** How the provider lets a search down. */
export type Outage = "unhealthy" | "degraded" | "throws" | "timeout";

function place(id: string, location: GeoPoint): GeocodeCandidate {
  return {
    candidateId: `provider-${id}`,
    providerCandidateId: `provider-${id}`,
    placeId: `stable-${id}`,
    provider: "google",
    displayName: `測試地點${id}`,
    address: `測試市測試路${id}號`,
    location,
    confidence: "exact",
    metadata: { curbsideStopAllowed: true },
  };
}
export const P1 = place("P1", { lat: 25.06, lng: 121.52 });
export const P2 = place("P2", { lat: 25.061, lng: 121.521 });
export const D1 = place("D1", { lat: 25.062, lng: 121.523 });

export const refOf = (found: Found, index = 0) =>
  found.candidates[index]!.candidate_ref;
export const stepOf = (result: VoiceToolExecutionResult, field: Field) =>
  (result.data.locations as Record<Field, Step>)[field];

export function startCall() {
  const answers: Record<Field, GeocodeCandidate[]> = {
    pickup: [P1],
    dropoff: [D1],
  };
  const geo = {
    outage: undefined as Outage | undefined,
    searches: 0,
    resolved: 0,
    /** Runs while a select waits for the provider, before it writes. */
    duringResolve: undefined as (() => Promise<void>) | undefined,
    /** Lets a search that hangs under "timeout" answer after all. */
    answerLate: () => {},
  };
  const turn = { cancel: () => {} };
  const provider = {
    health: () =>
      geo.outage === "unhealthy"
        ? { status: "degraded", failClosed: true, mode: "external" }
        : { status: "healthy", failClosed: false, mode: "external" },
    search: async ({ q }: { q: string }) => {
      geo.searches++;
      const candidates = answers[q.includes("上車") ? "pickup" : "dropoff"];
      if (geo.outage === "degraded") return { degraded: true, candidates };
      if (geo.outage === "throws") throw new Error("synthetic outage");
      if (geo.outage === "timeout") {
        const late = new Promise<void>((resolve) => {
          geo.answerLate = resolve;
        });
        turn.cancel();
        await late;
      }
      return { degraded: false, candidates };
    },
    resolve: async ({ placeId }: { placeId: string }) => {
      const during = geo.duringResolve;
      geo.duringResolve = undefined;
      await during?.();
      geo.resolved++;
      const found = [P1, P2, D1].find((c) => c.placeId === placeId)!;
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

  // Rows in the order they were last written, like updated_at.
  const rows = new Map<string, Row>();
  const intents: Record<string, unknown>[] = [];
  const proposals: Record<string, unknown>[] = [];
  const session = {
    voiceSessionId: SID,
    callId: "call-1",
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    sessionVersion: 1,
    inputEpoch: 1,
    controlOwner: "ai",
    dialogState: "collecting",
    confirmationState: "absent",
    commitStatus: "none",
    conversationMode: "active",
  };
  const tx = {
    query: async (sql: string, values: unknown[]) => {
      if (sql.includes("SET resolution_version = resolution_version - 1")) {
        const row = rows.get(String(values[0]));
        if (
          row?.voiceSessionId !== values[1] ||
          row?.resolutionVersion !== values[2]
        )
          return { rows: [], rowCount: 0 };
        row!.resolutionVersion--;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE voice.confirmation")) return { rows: [] };
      const [sid, value] = values;
      const mine = [...rows.values()].filter((r) => r.voiceSessionId === sid);
      const refs = (found: Row[]) => ({
        rows: found.map((r) => ({ location_task_ref: r.locationTaskRef })),
      });
      if (sql.includes("SELECT rejected_candidate_refs"))
        return {
          rows: mine
            .filter((r) => r.field === value)
            .map((r) => ({ rejected_candidate_refs: r.rejectedCandidateRefs })),
        };
      if (sql.includes("location_ref = $2"))
        return refs(mine.filter((r) => r.locationRef === value));
      if (sql.includes("field = $2"))
        return refs(mine.filter((r) => r.field === value).slice(-1));
      throw new Error(`Unexpected query in the offline double: ${sql}`);
    },
  };
  const repository = Object.assign(
    Object.create(VoiceBookingRepository.prototype) as VoiceBookingRepository,
    {
      isEnabled: () => true,
      withTransaction: async <T>(run: (executor: typeof tx) => Promise<T>) => {
        const before = structuredClone([...rows]);
        try {
          return await run(tx);
        } catch (error) {
          rows.clear();
          for (const [ref, row] of before) rows.set(ref, row);
          throw error;
        }
      },
      findSessionById: async (sid: string) => (sid === SID ? session : null),
      findResourceScopeById: async () => ({
        scopeId: SCOPE_ID,
        version: 1,
        status: "active",
      }),
      findLocationTaskByRef: async (ref: string) =>
        structuredClone(rows.get(ref) ?? null),
      upsertLocationTask: async ({
        expectedVersion,
        ...input
      }: Row & { expectedVersion?: number }) => {
        // Like uq_voice_location_task_field, a search reuses its task's row.
        const current =
          expectedVersion === undefined
            ? [...rows.values()].find(
                (r) =>
                  r.voiceSessionId === input.voiceSessionId &&
                  r.taskRef === input.taskRef &&
                  r.field === input.field,
              )
            : rows.get(input.locationTaskRef);
        if (
          expectedVersion !== undefined &&
          current?.resolutionVersion !== expectedVersion
        )
          return null;
        const next = structuredClone({
          ...input,
          locationTaskRef: current?.locationTaskRef ?? input.locationTaskRef,
          resolutionVersion: (current?.resolutionVersion ?? 0) + 1,
        }) as Row;
        rows.delete(next.locationTaskRef);
        rows.set(next.locationTaskRef, next);
        return structuredClone(next);
      },
      findResolvedLocationByRef: async (sid: string, ref: string) => {
        const row = [...rows.values()].find(
          (r) => r.voiceSessionId === sid && r.locationRef === ref,
        );
        return row &&
          row.operationalStatus === "eligible" &&
          Date.parse(String(row.expiresAt)) > Date.now()
          ? {
              ...(row.resolvedLocation as Record<string, unknown>),
              pickupPlan: row.pickupPlan,
              operationalStatus: row.operationalStatus,
            }
          : null;
      },
      listSessionIntents: async () => intents,
      findProposalByRef: async (ref: string) =>
        proposals.find((p) => p.proposalRef === ref) ?? null,
      findActiveSessionConfirmation: async () => null,
      createOrGetTaskIntent: async (input: Record<string, unknown>) => {
        const intent = {
          intentId: `intent-${intents.length + 1}`,
          status: "drafting",
          ...input,
        };
        intents.push(intent);
        return intent;
      },
      createProposal: async (input: Record<string, unknown>) => {
        const proposal = {
          proposalId: `pid-${proposals.length + 1}`,
          status: "prepared",
          ...input,
        };
        proposals.push(proposal);
        return proposal;
      },
      invalidateProposalsForTask: async (_sid: string, taskRef: string) => {
        for (const proposal of proposals)
          if (proposal.taskRef === taskRef) proposal.status = "invalidated";
      },
    },
  ) as unknown as VoiceBookingRepository;

  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(repository, {} as never),
    undefined,
    undefined,
    {
      sessions: {} as never,
      contacts: {} as never,
      repository,
      drafts: {} as never,
      confirmation: {} as never,
      credential: "test",
    },
    undefined,
    undefined,
    { locationService: new VoiceLocationService(provider) } as never,
  );
  /** Decides which stops the worker can still offer after a reconnect. */
  const { tasks: worker } = new NativeProviderRecovery(
    { signal: new AbortController().signal, api: {} as never } as never,
    session as never,
    {
      isConnected: () => true,
      isTerminated: () => false,
      getConnectionGeneration: () => 1,
    } as never,
    () => true,
    () => undefined,
    () => undefined,
  );

  let calls = 0;
  async function tool(raw: unknown): Promise<VoiceToolExecutionResult> {
    const id = `call-${++calls}`;
    const call = voiceAgentToolCallSchema.parse(raw);
    const cancelled = new AbortController();
    // Like the gateway: the turn ends at once, whatever is still running.
    const ended = new Promise<never>((_, reject) =>
      cancelled.signal.addEventListener("abort", () =>
        reject(new Error("voice_aborted")),
      ),
    );
    turn.cancel = () => cancelled.abort();
    const running = ports.executeToolCall(call, {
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
        executionRef: `exec_${id}`,
        sourceUtteranceRefs: ["utt-1"],
        inputEpoch: 1,
        lastProcessedInputSequence: 1,
      },
      authorizedOrderIds: [],
      verifiedCallScope: null,
      signal: cancelled.signal,
    });
    running.catch(() => undefined);
    const result = await Promise.race([running, ended]);
    worker.record(call, id, result, false);
    return result;
  }
  const locate = (args: Record<string, unknown>) =>
    tool({ name: "resolve_location", args });

  const search = async (field: Field, taskRef?: string) =>
    (
      await locate({
        mode: "search",
        field,
        description: field === "pickup" ? "上車地點" : "下車地點",
        ...(taskRef ? { task_ref: taskRef } : {}),
      })
    ).data as Found;
  /** The caller says these places are wrong. */
  const reject = (
    field: Field,
    found: Found,
    refs = [refOf(found)],
    over: Record<string, unknown> = {},
  ) =>
    locate({
      mode: "refine",
      field,
      location_task_ref: found.location_task_ref,
      expected_resolution_version: found.resolution_version,
      description: field === "pickup" ? "上車不是那裡" : "下車不是那裡",
      clue_updates: [],
      reject_candidate_refs: refs,
      ...over,
    });
  /** The same, while the provider cannot answer. */
  async function rejectDuring(
    outage: Outage,
    field: Field,
    found: Found,
    refs?: string[],
  ) {
    geo.outage = outage;
    const result = await reject(field, found, refs).catch(
      (error: Error) => error,
    );
    geo.outage = undefined;
    geo.answerLate();
    // Whatever the late answer still does has happened by now.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return result;
  }
  const select = (field: Field, found: Found, over = {}) =>
    locate({
      mode: "select",
      field,
      location_task_ref: found.location_task_ref,
      expected_resolution_version: found.resolution_version,
      candidate_ref: refOf(found),
      ...over,
    });
  const book = (pickup: string, dropoff: string) =>
    tool({
      name: "prepare_booking",
      args: {
        pickup_location_ref: pickup,
        dropoff_location_ref: dropoff,
        timing: { mode: "on_demand" },
        passenger_count: 1,
      },
    });
  /** What the worker offers for a stop after its provider reconnects. */
  const afterReconnect = (found: Found) => {
    const row = rows.get(found.location_task_ref)!;
    return worker.restoreLocation(
      row.locationTaskRef,
      {
        task_ref: row.taskRef,
        location_task_ref: row.locationTaskRef,
        field: row.field,
        resolution_version: row.resolutionVersion,
        expires_at: row.expiresAt,
        operational_status: row.operationalStatus,
        location_ref: row.locationRef,
        current_clues: [],
        candidates: row.candidates,
      },
      [{ taskRef: row.taskRef, kind: "booking", status: "collecting" }],
    );
  };
  return {
    provider,
    answers,
    geo,
    rows,
    proposals,
    locate,
    search,
    reject,
    rejectDuring,
    select,
    book,
    afterReconnect,
  };
}
