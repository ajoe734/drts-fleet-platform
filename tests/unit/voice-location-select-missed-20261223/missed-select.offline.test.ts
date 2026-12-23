/**
 * VOICE-LOCATION-SELECT-MISSED-20261223, without a database, so the hosted
 * unit gate runs it on every candidate.
 *
 * Tool calls go through the formal contract schema into the formal
 * VoiceDomainToolPorts and VoiceLocationService. Only the geocoding provider
 * and the repository rows are in memory. Locking, constraints, the gateway,
 * the media worker and order creation are covered by
 * missed-select.postgres.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  voiceAgentToolCallSchema,
  type GeocodeCandidate,
  type GeoPoint,
  type VoiceToolExecutionResult,
} from "@drts/contracts";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceDomainToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";

const SID = "44444444-4444-4444-8444-444444444444";
const OTHER_SID = "44444444-4444-4444-8444-555555555555";
const SCOPE_ID = "55555555-5555-4555-8555-555555555555";

type Field = "pickup" | "dropoff";
type Row = Record<string, unknown> & {
  locationTaskRef: string;
  voiceSessionId: string;
  taskRef: string;
  field: Field;
  resolutionVersion: number;
  candidates: Record<string, unknown>[];
  rejectedCandidateRefs: string[];
  locationRef: string | null;
  operationalStatus: string;
  expiresAt: string | null;
};
type Search = {
  task_ref: string;
  location_task_ref: string;
  resolution_version: number;
  candidates: { candidate_ref: string }[];
};
type Step = {
  status: string;
  fill?: string[];
  location_ref?: string;
  next_call: { name: string; args: Record<string, unknown> };
};

function place(
  id: string,
  location: GeoPoint,
  metadata: Record<string, unknown> = { curbsideStopAllowed: true },
): GeocodeCandidate {
  return {
    candidateId: `provider-${id}`,
    providerCandidateId: `provider-${id}`,
    placeId: `stable-${id}`,
    provider: "google",
    displayName: `測試地點${id}`,
    address: `測試市測試路${id}號`,
    location,
    confidence: "exact",
    metadata,
  };
}
const P1 = place("P1", { lat: 25.06, lng: 121.52 });
const P2 = place("P2", { lat: 25.061, lng: 121.521 });
const D1 = place("D1", { lat: 25.062, lng: 121.523 });

function startCall() {
  const answers: Record<Field, GeocodeCandidate[]> = {
    pickup: [P1],
    dropoff: [D1],
  };
  const geo = {
    resolved: 0,
    failure: undefined as Error | undefined,
    /** How long the provider takes to answer a resolve. */
    delayMs: 0,
  };
  const provider = {
    health: () => ({ status: "healthy", failClosed: false, mode: "external" }),
    search: async ({ q }: { q: string }) => ({
      degraded: false,
      candidates: answers[q.includes("上車") ? "pickup" : "dropoff"],
    }),
    resolve: async ({ placeId }: { placeId: string }) => {
      if (geo.failure) throw geo.failure;
      if (geo.delayMs)
        await new Promise((resolve) => setTimeout(resolve, geo.delayMs));
      geo.resolved++;
      const found = Object.values(answers)
        .flat()
        .find((c) => c.placeId === placeId)!;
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
    query: async (sql: string, [sid, value]: string[]) => {
      const mine = [...rows.values()].filter((r) => r.voiceSessionId === sid);
      if (sql.includes("SELECT rejected_candidate_refs"))
        return {
          rows: mine
            .filter((r) => r.field === value)
            .map((r) => ({ rejected_candidate_refs: r.rejectedCandidateRefs })),
        };
      if (sql.includes("location_ref = $2"))
        return {
          rows: mine
            .filter((r) => r.locationRef === value)
            .map((r) => ({ location_task_ref: r.locationTaskRef })),
        };
      if (sql.includes("field = $2"))
        return {
          rows: mine
            .filter((r) => r.field === value)
            .slice(-1)
            .map((r) => ({ location_task_ref: r.locationTaskRef })),
        };
      throw new Error(`Unexpected query in the offline double: ${sql}`);
    },
  };
  const repository = {
    isEnabled: () => true,
    withTransaction: async <T>(run: (executor: typeof tx) => Promise<T>) =>
      run(tx),
    findSessionById: async (sid: string) => (sid === SID ? session : null),
    findResourceScopeById: async () => ({
      scopeId: SCOPE_ID,
      version: 1,
      status: "active",
    }),
    findLocationTaskByRef: async (ref: string) => rows.get(ref) ?? null,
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
      const next = {
        ...input,
        locationTaskRef: current?.locationTaskRef ?? input.locationTaskRef,
        resolutionVersion: (current?.resolutionVersion ?? 0) + 1,
      } as Row;
      rows.delete(next.locationTaskRef);
      rows.set(next.locationTaskRef, next);
      return next;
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
      const intent = { intentId: "intent-1", status: "drafting", ...input };
      intents.push(intent);
      return intent;
    },
    createProposal: async (input: Record<string, unknown>) => {
      const proposal = { proposalId: "pid-1", status: "prepared", ...input };
      proposals.push(proposal);
      return proposal;
    },
    invalidateProposalsForTask: async () => 0,
  } as unknown as VoiceBookingRepository;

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
      authorizedOrderIds: [],
      verifiedCallScope: null,
      signal: new AbortController().signal,
    });
  };
  const search = async (field: Field, taskRef?: string) =>
    (
      await tool({
        name: "resolve_location",
        args: {
          mode: "search",
          field,
          description: field === "pickup" ? "上車地點" : "下車地點",
          ...(taskRef ? { task_ref: taskRef } : {}),
        },
      })
    ).data as Search;
  const reject = async (field: Field, found: Search) =>
    (
      await tool({
        name: "resolve_location",
        args: {
          mode: "refine",
          field,
          location_task_ref: found.location_task_ref,
          expected_resolution_version: found.resolution_version,
          description: field === "pickup" ? "上車不是那裡" : "下車不是那裡",
          clue_updates: [],
          reject_candidate_refs: [candidateOf(found)],
        },
      })
    ).data as Search;
  const select = (field: Field, found: Search, over = {}) =>
    tool({
      name: "resolve_location",
      args: {
        mode: "select",
        field,
        location_task_ref: found.location_task_ref,
        expected_resolution_version: found.resolution_version,
        candidate_ref: found.candidates[0]!.candidate_ref,
        ...over,
      },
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
  return { answers, geo, rows, proposals, tool, search, reject, select, book };
}

const candidateOf = (found: Search) => found.candidates[0]!.candidate_ref;
const stepOf = (result: VoiceToolExecutionResult, field: Field) =>
  (result.data.locations as Record<Field, Step>)[field];

describe("prepare_booking after the model skipped mode=select", () => {
  it("replays B01 of run 51408490862 without asking the caller again", async () => {
    const c = startCall();
    const pickup = await c.search("pickup");
    const dropoff = await c.search("dropoff");
    const booked = await c.book(candidateOf(pickup), candidateOf(dropoff));
    expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
    expect(booked.suggested_next_actions).toEqual(["present_confirmation"]);
    expect(booked.data.authoritative_readback).toContain(
      "上車地點 測試市測試路P1號，下車地點 測試市測試路D1號",
    );
    // Each stop was resolved by the provider again, as an explicit select does.
    expect(c.geo.resolved).toBe(2);
    expect(c.proposals).toHaveLength(1);
    expect(c.proposals[0]).toMatchObject({
      status: "prepared",
      locationEvidenceRefs: [...c.rows.values()].map((r) => r.locationRef),
    });
  });

  it.each<
    [
      string,
      (
        c: ReturnType<typeof startCall>,
        pickup: Search,
        dropoff: Search,
      ) => void | [string, string],
      string,
    ]
  >([
    [
      "no candidate",
      (c, pickup, dropoff) => {
        c.rows.get(pickup.location_task_ref)!.candidates = [];
        return [pickup.location_task_ref, candidateOf(dropoff)];
      },
      "search_required",
    ],
    [
      "several candidates",
      (c, pickup, dropoff) => {
        const row = c.rows.get(pickup.location_task_ref)!;
        row.candidates.push({ ...row.candidates[0], candidate_ref: "cand_2" });
        return [pickup.location_task_ref, candidateOf(dropoff)];
      },
      "candidate_choice_required",
    ],
    [
      "a candidate the caller turned down",
      (c, pickup) => {
        c.rows.get(pickup.location_task_ref)!.rejectedCandidateRefs = [
          candidateOf(pickup),
        ];
      },
      "details_required",
    ],
    [
      "an expired search",
      (c, pickup) => {
        c.rows.get(pickup.location_task_ref)!.expiresAt = new Date(
          Date.now() - 1,
        ).toISOString();
      },
      "select_required",
    ],
    [
      "a candidate_ref from an earlier version",
      (c, pickup) => {
        const row = c.rows.get(pickup.location_task_ref)!;
        row.resolutionVersion = 2;
        row.candidates = [{ ...row.candidates[0], candidate_ref: "cand_new" }];
      },
      "select_required",
    ],
    [
      "a reference of another call",
      (c, pickup) => {
        c.rows.get(pickup.location_task_ref)!.voiceSessionId = OTHER_SID;
      },
      "search_required",
    ],
    [
      "the other stop's reference",
      (_c, pickup, dropoff) => [candidateOf(dropoff), candidateOf(pickup)],
      "select_required",
    ],
  ])("never selects from %s", async (_label, arrange, status) => {
    const c = startCall();
    const pickup = await c.search("pickup");
    const dropoff = await c.search("dropoff");
    const refs = arrange(c, pickup, dropoff) ?? [
      candidateOf(pickup),
      candidateOf(dropoff),
    ];
    const before = structuredClone([...c.rows]);
    const result = await c.book(...refs);
    expect(result).toMatchObject({
      outcome: "rejected",
      error_code: "LOCATION_AMBIGUOUS",
      suggested_next_actions: ["resolve_location"],
    });
    expect(stepOf(result, "pickup").status).toBe(status);
    expect([...c.rows]).toEqual(before);
    expect(c.geo.resolved).toBe(0);
    expect(c.proposals).toHaveLength(0);
  });

  it.each([
    ["a new search", false],
    ["a new search on the same task", true],
  ])(
    "asks the caller about a turned-down place that %s finds again",
    async (_label, sameTask) => {
      const c = startCall();
      const pickup = await c.search("pickup");
      const dropoff = await c.search("dropoff");
      expect((await c.reject("pickup", pickup)).candidates).toEqual([]);
      const again = await c.search(
        "pickup",
        sameTask ? pickup.task_ref : undefined,
      );
      const before = structuredClone([...c.rows]);
      const result = await c.book(candidateOf(again), candidateOf(dropoff));
      expect(result.outcome).toBe("rejected");
      expect(stepOf(result, "pickup")).toMatchObject({
        status: "caller_confirmation_required",
        fill: ["candidate_ref"],
      });
      expect(stepOf(result, "pickup").next_call.args).not.toHaveProperty(
        "candidate_ref",
      );
      expect([...c.rows]).toEqual(before);
      expect(c.geo.resolved).toBe(0);
      expect(c.proposals).toHaveLength(0);

      // The caller says it was right after all: an explicit select works.
      const chosen = await c.select("pickup", again);
      expect(chosen.outcome, JSON.stringify(chosen)).toBe("ok");
      const booked = await c.book(
        String(chosen.data.location_ref),
        candidateOf(dropoff),
      );
      expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
    },
  );

  it("still completes a dropoff at the place turned down as pickup", async () => {
    const c = startCall();
    const pickup = await c.search("pickup");
    c.answers.pickup = [P1, P2];
    const left = await c.reject("pickup", pickup);
    expect(left.candidates).toHaveLength(1);
    c.answers.dropoff = [P1];
    const dropoff = await c.search("dropoff");
    const booked = await c.book(candidateOf(left), candidateOf(dropoff));
    expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
    expect(booked.data.authoritative_readback).toContain(
      "上車地點 測試市測試路P2號，下車地點 測試市測試路P1號",
    );
  });

  describe("with a slow provider", () => {
    afterEach(() => vi.useRealTimers());

    /** Books, and reports how long the caller would have waited. */
    async function timed(delayMs: number) {
      const c = startCall();
      const pickup = await c.search("pickup");
      const dropoff = await c.search("dropoff");
      vi.useFakeTimers();
      c.geo.delayMs = delayMs;
      const start = Date.now();
      const booking = c
        .book(candidateOf(pickup), candidateOf(dropoff))
        .then((result) => ({ result, ms: Date.now() - start }));
      await vi.advanceTimersByTimeAsync(20_000);
      return { c, ...(await booking) };
    }

    it("asks about both stops at once, so two slow answers fit in the 8 s turn", async () => {
      const { result, ms } = await timed(5_000);
      expect(result.outcome, JSON.stringify(result)).toBe("ok");
      expect(ms).toBeLessThan(6_000);
    });

    it("gives the next step before the turn ends, and drops the late answer", async () => {
      const { c, result, ms } = await timed(9_000);
      expect(result).toMatchObject({
        outcome: "rejected",
        error_code: "LOCATION_AMBIGUOUS",
      });
      expect(ms).toBeLessThan(7_000);
      for (const field of ["pickup", "dropoff"] as const)
        expect(stepOf(result, field)).toMatchObject({
          status: "select_required",
          next_call: { args: { expected_resolution_version: 1 } },
        });
      // Both answers have arrived by now.
      expect(c.geo.resolved).toBe(2);
      expect([...c.rows.values()].map((r) => r.locationRef)).toEqual([
        null,
        null,
      ]);
      expect(c.proposals).toHaveLength(0);
    });
  });

  it("keeps the stopping prohibition of an explicit select", async () => {
    const c = startCall();
    c.answers.pickup = [
      place("P1", P1.location!, { curbsideStopAllowed: false }),
    ];
    const result = await c.book(
      candidateOf(await c.search("pickup")),
      candidateOf(await c.search("dropoff")),
    );
    expect(result).toMatchObject({
      outcome: "rejected",
      error_code: "PICKUP_NOT_SERVICEABLE",
    });
    expect(c.proposals).toHaveLength(0);
  });

  it("rejects instead of throwing when the provider fails", async () => {
    const c = startCall();
    const pickup = await c.search("pickup");
    const dropoff = await c.search("dropoff");
    c.geo.failure = new Error("synthetic outage");
    const result = await c.book(candidateOf(pickup), candidateOf(dropoff));
    expect(result.outcome).toBe("rejected");
    expect(stepOf(result, "pickup").status).toBe("select_required");
    expect(c.proposals).toHaveLength(0);
  });

  it("returns calls that lead to a proposal when sent as given", async () => {
    const c = startCall();
    await c.search("pickup");
    await c.search("dropoff");
    const rejected = await c.book("上車地點", "下車地點");
    const refs: string[] = [];
    for (const field of ["pickup", "dropoff"] as const) {
      const step = stepOf(rejected, field);
      expect(step.fill).toBeUndefined();
      const chosen = await c.tool(step.next_call);
      expect(chosen.outcome, JSON.stringify(chosen)).toBe("ok");
      refs.push(String(chosen.data.location_ref));
    }
    expect((await c.book(refs[0]!, refs[1]!)).outcome).toBe("ok");
  });
});

describe("a select that is sent again", () => {
  it("returns the same selection three times and writes nothing", async () => {
    const c = startCall();
    const dropoff = await c.search("dropoff");
    const first = await c.select("dropoff", dropoff);
    const before = structuredClone([...c.rows]);
    for (let i = 0; i < 3; i++) {
      const again = await c.select("dropoff", dropoff);
      expect(again.outcome, JSON.stringify(again)).toBe("ok");
      expect(again.data).toEqual({ ...first.data, idempotent_replay: true });
    }
    expect([...c.rows]).toEqual(before);
    expect(c.geo.resolved).toBe(1);
  });

  it("is still rejected for another candidate or an expired selection", async () => {
    const c = startCall();
    c.answers.pickup = [P1, P2];
    const pickup = await c.search("pickup");
    await c.select("pickup", pickup);
    const other = { candidate_ref: pickup.candidates[1]!.candidate_ref };
    expect(await c.select("pickup", pickup, other)).toMatchObject({
      outcome: "rejected",
      error_code: "ORDER_VERSION_CHANGED",
    });
    c.rows.get(pickup.location_task_ref)!.expiresAt = new Date(0).toISOString();
    expect(await c.select("pickup", pickup)).toMatchObject({
      outcome: "rejected",
      error_code: "ORDER_VERSION_CHANGED",
    });
  });
});
