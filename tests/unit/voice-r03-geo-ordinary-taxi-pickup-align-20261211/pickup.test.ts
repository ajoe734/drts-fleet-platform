import type { GeocodeCandidate, VoiceLocationClues } from "@drts/contracts";
import { describe, expect, it } from "vitest";
import { GeoProviderConfigService } from "../../../apps/api/src/modules/geo/geo-provider-config.service";
import type { GeoProvider } from "../../../apps/api/src/modules/geo/geo.provider";
import { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { InMemoryVoiceLocationRevisionRepository } from "../../../apps/api/src/modules/geo/voice-location-revision.repository";
import {
  VoiceLocationService,
  createVoiceConversationalGeoPort,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";

// Only the external GeoProvider boundary is replaced. The official bridge,
// GeoService, VoiceLocationService and production revision repository execute.
// Transactional confirmation/qualification require the separate hosted PG suite.
const hospital: GeocodeCandidate = {
  candidateId: "hospital",
  providerCandidateId: "provider-hospital",
  placeId: "place-hospital",
  provider: "google",
  displayName: "示例醫院",
  address: "示例市 XX 路 10 號",
  location: { lat: 25.04, lng: 121.52 },
  confidence: "exact",
  metadata: { types: ["hospital", "point_of_interest"] },
};

function fixture(
  candidates: GeocodeCandidate[] = [hospital],
  productKind: "ordinary_taxi" | "autonomous" = "ordinary_taxi",
  approvedAutonomousZoneIds: string[] = [],
) {
  const store = new InMemoryVoiceLocationRevisionRepository();
  const provider: GeoProvider = {
    providerId: "google",
    search: async () => ({
      provider: "google",
      candidates,
      generatedAt: new Date().toISOString(),
    }),
    resolve: async (input) => {
      const candidate = candidates.find(
        (c) => (c.providerCandidateId ?? c.candidateId) === input.candidateId,
      )!;
      return {
        provider: candidate.provider,
        resolvedAt: new Date().toISOString(),
        address: {
          address: candidate.address,
          normalizedAddress: candidate.address,
          addressName: candidate.displayName,
          ...candidate.location!,
          placeId: candidate.placeId ?? null,
          resolvedAt: new Date().toISOString(),
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      };
    },
    reverse: async () => {
      throw new Error("Unexpected reverse geocode");
    },
    route: async () => {
      throw new Error("Unexpected route");
    },
  };
  const geo = new GeoService(
    provider,
    new GeoProviderConfigService({
      DRTS_ENV: "dev",
      MAP_PROVIDER_MODE: "external",
      MAP_PROVIDER_NAME: "google",
      GOOGLE_MAPS_GEOCODING_API_KEY: "fixture-key",
      GOOGLE_MAPS_ROUTES_API_KEY: "fixture-key",
    }),
  );
  const port = createVoiceConversationalGeoPort({
    locationService: new VoiceLocationService(geo),
    store,
    resolveProductPolicy: () => ({ productKind, approvedAutonomousZoneIds }),
  });
  const ctx: VoiceVerifiedExecutionContext = {
    trusted: {
      voiceSessionId: "vs-r03",
      resourceScopeId: "scope-r03",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: "response-r03",
      providerCallId: "call-r03",
      executionRef: "exec-r03",
      sourceUtteranceRefs: [],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    },
    conversationMode: "active",
    grant: null,
    activeTaskRef: "task-r03",
  };
  async function search(clues?: VoiceLocationClues) {
    return port.resolveLocation(
      {
        mode: "search",
        field: "pickup",
        task_ref: "task-r03",
        description: "乘客指定的地標",
        ...(clues ? { clues } : {}),
      },
      ctx,
    );
  }
  async function select(
    result: Awaited<ReturnType<typeof search>>,
    pickupPointRef?: string,
  ) {
    const candidate = (
      result.data.candidates as { candidate_ref: string }[]
    )[0]!;
    return port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: String(result.data.location_task_ref),
        expected_resolution_version: Number(result.data.resolution_version),
        candidate_ref: candidate.candidate_ref,
        ...(pickupPointRef ? { pickup_point_ref: pickupPointRef } : {}),
      },
      ctx,
    );
  }
  return { store, port, ctx, search, select };
}

describe("R03 F13 ordinary taxi passenger pickup descriptions", () => {
  it("accepts a selected hospital without provider entrance metadata and preserves passenger notes without inventing coordinates or entrances", async () => {
    const f = fixture();
    const searched = await f.search({
      relation: "at_entrance",
      entrance_description: "急診門口",
      mobility_constraints: ["wheelchair", "不能過馬路"],
    });
    expect(searched.outcome).toBe("needs_input");
    const selected = await f.select(searched);
    expect(selected.outcome).toBe("ok");
    expect(selected.data.operational_status).toBe("eligible");
    const saved = await f.store.findLocationTaskByRef(
      String(selected.data.location_task_ref),
    );
    const address = saved?.resolvedLocation?.address as Record<string, unknown>;
    expect(address.addressName).toContain("乘客描述");
    expect(address.address).toContain("急診門口");
    expect(address.address).toContain("wheelchair");
    expect(address.address).toContain("不能過馬路");
    expect(address.normalizedAddress).toBe(hospital.address);
    expect(address.lat).toBe(hospital.location!.lat);
    expect(address.lng).toBe(hospital.location!.lng);
    expect(saved?.resolvedLocation?.entranceId).toBeNull();
    expect(saved?.pickupPlan).toMatchObject({
      descriptionSource: "passenger_statement",
      requiresDriverAssessment: true,
    });
    const snapshot = await f.port.getVerifiedLocationSnapshot(
      f.ctx.trusted.voiceSessionId,
      String(selected.data.location_ref),
    );
    expect(snapshot).toMatchObject({
      operationalStatus: "eligible",
      resolutionState: "operationally_validated",
    });
  });

  it.each([
    ["beside", "旁邊"],
    ["opposite", "對面"],
    ["behind", "後面"],
  ] as const)(
    "accepts passenger relation %s at a selected intersection bento POI",
    async (relation, cue) => {
      const f = fixture([
        {
          ...hospital,
          displayName: "XX 路與 YY 路口便當店",
          metadata: { types: ["restaurant", "point_of_interest"] },
        },
      ]);
      const selected = await f.select(
        await f.search({
          landmark: "便當店",
          road_names: ["XX 路", "YY 路"],
          relation,
        }),
      );
      expect(selected.outcome).toBe("ok");
      const saved = await f.store.findLocationTaskByRef(
        String(selected.data.location_task_ref),
      );
      expect(
        (saved?.resolvedLocation?.address as { address: string }).address,
      ).toContain(`乘客描述：${cue}`);
      expect(
        (saved?.resolvedLocation?.address as { address: string }).address,
      ).toContain("地標：便當店、道路：XX 路／YY 路");
    },
  );

  it.each(["restaurant", "hospital"])(
    "does not require pre-approved curb metadata for a selected %s",
    async (type) => {
      const f = fixture([{ ...hospital, metadata: { types: [type] } }]);
      expect((await f.select(await f.search())).data.operational_status).toBe(
        "eligible",
      );
    },
  );

  it.each([
    [
      "東側大門",
      { op: "set", field: "entrance_description", value: "東側大門" },
    ],
    ["後面", { op: "set", field: "relation", value: "behind" }],
  ] as const)(
    "asks where to meet at an entrance-required centroid until the passenger says %s",
    async (cue, update) => {
      const mall = {
        ...hospital,
        displayName: "示例大型購物中心",
        metadata: {
          types: ["shopping_mall", "point_of_interest"],
          requiresEntranceSelection: true,
        },
      };
      const f = fixture([mall]);
      const selected = await f.select(
        await f.search({
          landmark: mall.displayName,
          mobility_constraints: ["不能過馬路"],
        }),
      );
      expect(selected).toMatchObject({
        outcome: "needs_input",
        data: {
          resolution_state: "resolved",
          operational_status: "needs_input",
          unresolved_constraints: ["entrance_selection_required"],
          pickup_point_options: [],
          discriminating_questions: [expect.stringContaining("入口")],
        },
      });
      const taskRef = String(selected.data.location_task_ref);
      const refined = await f.port.resolveLocation(
        {
          mode: "refine",
          field: "pickup",
          location_task_ref: taskRef,
          expected_resolution_version: Number(selected.data.resolution_version),
          description: cue,
          clue_updates: [update],
        },
        f.ctx,
      );
      const reselected = await f.select(refined);
      expect(reselected).toMatchObject({
        outcome: "ok",
        data: { operational_status: "eligible", unresolved_constraints: [] },
      });
      const saved = await f.store.findLocationTaskByRef(taskRef);
      expect(saved?.resolvedLocation).toMatchObject({
        entranceId: null,
        address: {
          ...mall.location,
          address: expect.stringContaining(`乘客描述：${cue}`),
          normalizedAddress: mall.address,
        },
      });
      expect(saved?.pickupPlan).toMatchObject({
        pickupPointRef: null,
        descriptionSource: "passenger_statement",
        passengerDescription: expect.stringContaining("不能過馬路"),
      });
    },
  );

  it("keeps an autonomous product without approved pickup zones ineligible", async () => {
    const f = fixture([hospital], "autonomous");
    const selected = await f.select(
      await f.search({ entrance_description: "急診門口" }),
    );
    expect(selected.outcome).toBe("rejected");
    expect(selected.data.operational_status).toBe("ineligible");
    expect(selected.data.unresolved_constraints).toContain(
      "autonomous_approved_pickup_zone_required",
    );
  });

  it.each([true, false])(
    "requires verified wheelchair access even inside an approved autonomous zone (accessible=%s)",
    async (accessiblePickup) => {
      const f = fixture(
        [
          {
            ...hospital,
            metadata: { pickupZoneId: "zone-1", accessiblePickup },
          },
        ],
        "autonomous",
        ["zone-1"],
      );
      const selected = await f.select(
        await f.search({ mobility_constraints: ["wheelchair"] }),
      );
      expect(selected.data.operational_status).toBe(
        accessiblePickup ? "eligible" : "needs_input",
      );
      expect(selected.data.unresolved_constraints).toEqual(
        accessiblePickup ? [] : ["mobility_access_unverified"],
      );
      const saved = await f.store.findLocationTaskByRef(
        String(selected.data.location_task_ref),
      );
      expect(saved?.resolvedLocation?.address).toMatchObject({
        address: hospital.address,
      });
      expect(saved?.pickupPlan?.descriptionSource).toBeUndefined();
    },
  );

  it("keeps explicitly prohibited curbside stopping ineligible despite passenger descriptions", async () => {
    const f = fixture([
      {
        ...hospital,
        metadata: {
          requiresEntranceSelection: true,
          curbsideStopAllowed: false,
        },
      },
    ]);
    const selected = await f.select(
      await f.search({ entrance_description: "急診門口" }),
    );
    expect(selected.outcome).toBe("rejected");
    expect(selected.data.operational_status).toBe("ineligible");
    expect(selected.data.unresolved_constraints).toContain(
      "curbside_stopping_prohibited",
    );
  });

  it("keeps multiple unselected candidates unresolved and does not issue a location ref", async () => {
    const f = fixture([
      hospital,
      {
        ...hospital,
        candidateId: "other",
        placeId: "place-other",
        providerCandidateId: "provider-other",
      },
    ]);
    const searched = await f.search({ entrance_description: "急診門口" });
    expect(searched.outcome).toBe("needs_input");
    expect(searched.data.resolution_state).toBe("selection_required");
    expect(searched.data.location_ref).toBeUndefined();
  });

  it("does not let passenger directions substitute for usable provider coordinates", async () => {
    const f = fixture([{ ...hospital, location: { lat: 91, lng: 121.52 } }]);
    const selected = await f.select(
      await f.search({ entrance_description: "急診門口" }),
    );
    expect(selected).toMatchObject({
      outcome: "rejected",
      error_code: "LOCATION_AMBIGUOUS",
    });
    expect(selected.data.location_ref).toBeUndefined();
  });

  it("offers accessible entrances from the first search and reads back the chosen provider label separately from passenger notes", async () => {
    const f = fixture([
      {
        ...hospital,
        metadata: {
          ...hospital.metadata,
          requiresEntranceSelection: true,
          pickupPointOptions: [
            { pickup_point_ref: "steps", entrance_id: "main", label: "正門" },
            {
              pickup_point_ref: "ramp",
              entrance_id: "east",
              label: "東側斜坡",
              accessible: true,
            },
          ],
        },
      },
    ]);
    const searched = await f.search({ mobility_constraints: ["wheelchair"] });
    const [candidate] = searched.data.candidates as {
      pickup_point_options: { pickup_point_ref: string }[];
    }[];
    expect(candidate!.pickup_point_options[0]?.pickup_point_ref).toBe("ramp");
    const selected = await f.select(searched, "ramp");
    expect(selected.data.operational_status).toBe("eligible");
    const saved = await f.store.findLocationTaskByRef(
      String(selected.data.location_task_ref),
    );
    expect(saved?.resolvedLocation).toMatchObject({
      entranceId: "east",
      address: {
        address: `${hospital.address}（選定接送點：東側斜坡）（乘客描述：wheelchair）`,
        normalizedAddress: hospital.address,
      },
    });
    expect(saved?.pickupPlan?.passengerDescription).toBe("wheelchair");
  });

  it("requires explicit choice and rejects a prohibited point even if marked accessible", async () => {
    const f = fixture([
      {
        ...hospital,
        metadata: {
          ...hospital.metadata,
          pickupPointOptions: [
            {
              pickup_point_ref: "stairs",
              entrance_id: "main",
              label: "正門",
              accessible: false,
            },
            {
              pickup_point_ref: "ramp",
              entrance_id: "ramp",
              label: "無障礙門",
              accessible: true,
              curbside_stop_allowed: false,
            },
          ],
        },
      },
    ]);
    const searched = await f.search({ mobility_constraints: ["wheelchair"] });
    const ambiguous = await f.select(searched);
    expect(ambiguous.outcome).toBe("needs_input");
    expect(ambiguous.data.location_ref).toBeUndefined();
    expect(ambiguous.data.pickup_point_options).toHaveLength(2);
    const prohibited = await f.select(searched, "ramp");
    expect(prohibited.data.operational_status).toBe("ineligible");
  });
});
