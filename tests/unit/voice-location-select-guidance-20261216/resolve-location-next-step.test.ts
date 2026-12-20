/**
 * VOICE-LOCATION-SELECT-GUIDANCE-20261216.
 *
 * Beyond the fixed tool description (see contract-guidance.test.ts), the
 * `resolve_location` result itself must point at the next concrete tool
 * call whenever `search`/`refine` leaves candidates for the model to pick
 * from, via the existing `suggested_next_actions` field (tool names only;
 * the mode detail lives in the fixed description). With zero candidates
 * there is nothing to select, so `select` must never be implied.
 *
 * Exercises `VoiceLocationService.executeConversationalResolve` through
 * the same in-memory seam already used by
 * `tests/unit/voice-customer-service/geo.test.ts`
 * (`createVoiceConversationalGeoPort` + the real, production
 * `InMemoryVoiceLocationRevisionRepository`), so this is the same code
 * both native-voice providers execute, not a parallel mock.
 */
import type { GeocodeCandidate } from "@drts/contracts";
import { describe, expect, it } from "vitest";

import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { InMemoryVoiceLocationRevisionRepository } from "../../../apps/api/src/modules/geo/voice-location-revision.repository";
import {
  VoiceLocationService,
  createVoiceConversationalGeoPort,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";

function ctx(
  voiceSessionId = "vs-select-guidance",
): VoiceVerifiedExecutionContext {
  return {
    trusted: {
      voiceSessionId,
      resourceScopeId: "scope-1",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-1",
      providerCallId: "pcall-1",
      executionRef: "exec-1",
      sourceUtteranceRefs: [],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    },
    conversationMode: "active",
    grant: null,
    activeTaskRef: "task-1",
  };
}

function geoStub(candidates: readonly GeocodeCandidate[]): GeoService {
  const nowIso = new Date().toISOString();
  return {
    health: () => ({ status: "healthy", failClosed: false, mode: "external" }),
    search: async () => ({ degraded: false, candidates: [...candidates] }),
    resolve: async (req: { candidateId: string; addressText?: string }) => {
      const matched =
        candidates.find((c) => c.candidateId === req.candidateId) ??
        candidates[0]!;
      return {
        provider: matched.provider,
        resolvedAt: nowIso,
        address: {
          address: matched.address,
          normalizedAddress: matched.address,
          lat: matched.location?.lat ?? 25,
          lng: matched.location?.lng ?? 121,
          placeId: matched.placeId ?? null,
          coordinateSource: "provider_candidate" as const,
          geocodeConfidence: "exact" as const,
        },
      };
    },
  } as unknown as GeoService;
}

function makePort(candidates: readonly GeocodeCandidate[]) {
  const repo = new InMemoryVoiceLocationRevisionRepository();
  const locationService = new VoiceLocationService(geoStub(candidates));
  const port = createVoiceConversationalGeoPort({
    locationService,
    store: repo,
  });
  return { port, repo };
}

const candidateA: GeocodeCandidate = {
  candidateId: "cand-a",
  provider: "google",
  placeId: "place-a",
  displayName: "示例便當店甲",
  address: "示例市示例路1號",
  confidence: "exact",
};

const candidateB: GeocodeCandidate = {
  candidateId: "cand-b",
  provider: "google",
  placeId: "place-b",
  displayName: "示例便當店乙",
  address: "示例市示例路2號",
  confidence: "exact",
};

describe("search: suggests resolve_location (for a follow-up select) only when there is a candidate to select", () => {
  it("zero candidates: needs_input, no suggested_next_actions", async () => {
    const { port } = makePort([]);
    const result = await port.resolveLocation(
      { mode: "search", field: "pickup", description: "完全查無的地點" },
      ctx(),
    );
    expect(result.outcome).toBe("needs_input");
    expect(result.data.resolution_state).toBe("collecting_clues");
    expect(result.suggested_next_actions).toBeUndefined();
  });

  it("exactly one candidate: still needs_input (never auto-selected), and suggests resolve_location", async () => {
    const { port } = makePort([candidateA]);
    const result = await port.resolveLocation(
      { mode: "search", field: "pickup", description: "示例便當店" },
      ctx(),
    );
    expect(result.outcome).toBe("needs_input");
    expect(result.data.resolution_state).toBe("candidates");
    expect(result.data.location_ref).toBeUndefined();
    expect(result.suggested_next_actions).toEqual(["resolve_location"]);
  });

  it("multiple candidates: needs_input and suggests resolve_location", async () => {
    const { port } = makePort([candidateA, candidateB]);
    const result = await port.resolveLocation(
      { mode: "search", field: "pickup", description: "示例便當店附近" },
      ctx(),
    );
    expect(result.outcome).toBe("needs_input");
    expect(result.data.resolution_state).toBe("selection_required");
    expect(result.suggested_next_actions).toEqual(["resolve_location"]);
  });
});

describe("refine: the same candidate-presence rule applies after narrowing", () => {
  it("refining down to zero candidates drops the suggestion", async () => {
    const { port } = makePort([candidateA]);
    const search = await port.resolveLocation(
      { mode: "search", field: "pickup", description: "示例便當店" },
      ctx(),
    );
    const locationTaskRef = String(search.data.location_task_ref);

    const refined = await port.resolveLocation(
      {
        mode: "refine",
        field: "pickup",
        location_task_ref: locationTaskRef,
        expected_resolution_version: Number(search.data.resolution_version),
        description: "不是這間，是別的地方",
        clue_updates: [],
        reject_candidate_refs: [
          String(
            (search.data.candidates as Array<Record<string, unknown>>)[0]!
              .candidate_ref,
          ),
        ],
      },
      ctx(),
    );
    expect(refined.outcome).toBe("needs_input");
    expect(refined.data.resolution_state).toBe("collecting_clues");
    expect(refined.suggested_next_actions).toBeUndefined();
  });

  it("refining while candidates remain keeps the suggestion", async () => {
    const { port } = makePort([candidateA, candidateB]);
    const search = await port.resolveLocation(
      { mode: "search", field: "pickup", description: "示例便當店附近" },
      ctx(),
    );
    const locationTaskRef = String(search.data.location_task_ref);

    const refined = await port.resolveLocation(
      {
        mode: "refine",
        field: "pickup",
        location_task_ref: locationTaskRef,
        expected_resolution_version: Number(search.data.resolution_version),
        description: "靠近超商那一側",
        clue_updates: [{ op: "set", field: "relation", value: "beside" }],
      },
      ctx(),
    );
    expect(refined.outcome).toBe("needs_input");
    expect(refined.suggested_next_actions).toEqual(["resolve_location"]);
  });
});

describe("select: a successful select is the only way to obtain location_ref", () => {
  it("produces a usable location_ref once the caller's described candidate is selected", async () => {
    const { port } = makePort([candidateA]);
    const search = await port.resolveLocation(
      { mode: "search", field: "pickup", description: "示例便當店" },
      ctx(),
    );
    const candidateRef = String(
      (search.data.candidates as Array<Record<string, unknown>>)[0]!
        .candidate_ref,
    );

    const selected = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: String(search.data.location_task_ref),
        expected_resolution_version: Number(search.data.resolution_version),
        candidate_ref: candidateRef,
      },
      ctx(),
    );
    expect(selected.outcome).toBe("ok");
    expect(typeof selected.data.location_ref).toBe("string");
    expect(String(selected.data.location_ref).length).toBeGreaterThan(0);
  });

  it("rejects a select naming a candidate_ref the model never received", async () => {
    const { port } = makePort([candidateA]);
    const search = await port.resolveLocation(
      { mode: "search", field: "pickup", description: "示例便當店" },
      ctx(),
    );

    const selected = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: String(search.data.location_task_ref),
        expected_resolution_version: Number(search.data.resolution_version),
        candidate_ref: "candidate_never_returned",
      },
      ctx(),
    );
    expect(selected.outcome).toBe("rejected");
    expect(selected.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");
  });
});
