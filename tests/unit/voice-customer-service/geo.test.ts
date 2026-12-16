import type { GeocodeCandidate } from "@drts/contracts";
import { describe, expect, it } from "vitest";

import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { InMemoryVoiceLocationRevisionRepository } from "../../../apps/api/src/modules/geo/voice-location-revision.repository";
import {
  VoiceLocationService,
  createVoiceConversationalGeoPort,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";

function makeCtx(voiceSessionId = "vs-geo-1"): VoiceVerifiedExecutionContext {
  return {
    trusted: {
      voiceSessionId,
      resourceScopeId: "scope-taxi-1",
      routeProfileVersion: 1,
      controlOwner: "ai",
      leaseEpoch: 1,
      sessionVersion: 1,
      providerConnectionGeneration: 1,
      providerResponseId: "resp-1",
      providerCallId: "pcall-1",
      executionRef: "exec-geo-1",
      sourceUtteranceRefs: [],
      inputEpoch: 1,
      lastProcessedInputSequence: 1,
    },
    conversationMode: "active",
    grant: null,
    activeTaskRef: "task-1",
  };
}

function makeGeoServiceStub(
  searchCandidates: readonly GeocodeCandidate[],
  opts?: { degraded?: boolean; unserviceable?: boolean },
): GeoService {
  const nowIso = new Date().toISOString();
  return {
    health: () =>
      opts?.degraded
        ? { status: "degraded", failClosed: true, mode: "external" }
        : { status: "healthy", failClosed: false, mode: "external" },
    search: async () => ({
      degraded: Boolean(opts?.degraded),
      candidates: [...searchCandidates],
    }),
    resolve: async (req: {
      candidateId: string;
      placeId?: string | null;
      addressText?: string;
    }) => {
      const matched =
        searchCandidates.find(
          (c) =>
            c.candidateId === req.candidateId ||
            c.providerCandidateId === req.candidateId,
        ) ?? searchCandidates[0]!;
      return {
        provider: matched.provider,
        resolvedAt: nowIso,
        address: opts?.unserviceable
          ? {
              address: matched.address,
              normalizedAddress: null,
              lat: matched.location?.lat ?? 25.0478,
              lng: matched.location?.lng ?? 121.518,
              placeId: matched.placeId ?? null,
              coordinateSource: "user_pin" as const,
              geocodeConfidence: "approximate" as const,
            }
          : {
              address: matched.address,
              normalizedAddress: matched.address,
              lat: matched.location?.lat ?? 25.0478,
              lng: matched.location?.lng ?? 121.518,
              placeId: matched.placeId ?? null,
              coordinateSource: "provider_candidate" as const,
              geocodeConfidence: "exact" as const,
            },
      };
    },
  } as unknown as GeoService;
}

describe("VCS-GEO-001 conversational geo resolution, cross-turn rejection, CAS & product eligibility", () => {
  const candidateA: GeocodeCandidate = {
    candidateId: "cand-raw-a",
    providerCandidateId: "prov-place-a",
    placeId: "place-a",
    provider: "google",
    displayName: "台北車站東三門",
    address: "台北市中正區北平西路3號東三門",
    district: "中正區",
    location: { lat: 25.0478, lng: 121.518 },
    confidence: "exact",
    metadata: {
      entranceId: "east-3",
      pickupZoneId: "av-zone-main",
      verifiedFeatures: ["東三門"],
      pickupPointOptions: [
        { pickup_point_ref: "pp_e3", entrance_id: "east-3", label: "東三門" },
        { pickup_point_ref: "pp_w1", entrance_id: "west-1", label: "西一門" },
      ],
    },
  };

  const candidateB: GeocodeCandidate = {
    candidateId: "cand-raw-b",
    providerCandidateId: "prov-place-b",
    placeId: "place-b",
    provider: "google",
    displayName: "台大醫院東址門口",
    address: "台北市中正區中山南路7號",
    district: "中正區",
    location: { lat: 25.0414, lng: 121.5194 },
    confidence: "exact",
    metadata: {
      verifiedFeatures: ["中山南路側"],
    },
  };

  it("keeps rejected places excluded across 3+ refine turns, supports clue set/remove & proposal invalidation (VA-G01..G06, VA-C09)", async () => {
    const repo = new InMemoryVoiceLocationRevisionRepository();
    const locService = new VoiceLocationService(
      makeGeoServiceStub([candidateA, candidateB]),
    );
    const port = createVoiceConversationalGeoPort({
      locationService: locService,
      store: repo,
    });
    const ctx = makeCtx("vs-multi-turn");

    const turn1 = await port.resolveLocation(
      {
        mode: "search",
        task_ref: "task-book-1",
        field: "pickup",
        description: "台北車站或台大醫院附近",
        clues: { locality: "中正區", road_names: ["忠孝西路"] },
      },
      ctx,
    );
    expect(turn1.outcome).toBe("needs_input");
    const locTaskRef = String(turn1.data.location_task_ref);
    const cands1 = turn1.data.candidates as Array<Record<string, unknown>>;
    const candA = cands1.find((c) => c.label === "台北車站東三門")!;

    // Turn 2: reject candidateA and remove road_names clue
    const clueToRemove = (
      turn1.data.current_clues as Array<{ clue_ref: string; field: string }>
    ).find((c) => c.field === "road_names")!.clue_ref;

    const turn2 = await port.resolveLocation(
      {
        mode: "refine",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 1,
        description: "不是火車站，是在醫院",
        clue_updates: [
          { op: "remove", clue_ref: clueToRemove },
          { op: "set", field: "landmark", value: "台大醫院" },
        ],
        reject_candidate_refs: [String(candA.candidate_ref)],
      },
      ctx,
    );
    expect(turn2.outcome).toBe("needs_input");
    expect(turn2.data.resolution_version).toBe(2);
    expect(repo.invalidatedProposals).toEqual([
      { voiceSessionId: "vs-multi-turn", taskRef: "task-book-1" },
    ]);
    const labelsTurn2 = (
      turn2.data.candidates as Array<Record<string, unknown>>
    ).map((c) => c.label);
    expect(labelsTurn2).toEqual(["台大醫院東址門口"]);

    // Turn 3: another refine WITHOUT re-specifying candA — candA must STILL stay excluded!
    const turn3 = await port.resolveLocation(
      {
        mode: "refine",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 2,
        description: "中山南路側",
        clue_updates: [
          { op: "set", field: "entrance_description", value: "東側" },
        ],
      },
      ctx,
    );
    const labelsTurn3 = (
      turn3.data.candidates as Array<Record<string, unknown>>
    ).map((c) => c.label);
    expect(labelsTurn3).toEqual(["台大醫院東址門口"]);
  });

  it("enforces CAS, cross-field/session isolation, multi-entrance selection, and autonomous vs ordinary taxi eligibility (VA-G07..G11)", async () => {
    const repo = new InMemoryVoiceLocationRevisionRepository();
    const locService = new VoiceLocationService(
      makeGeoServiceStub([candidateA]),
    );
    const port = createVoiceConversationalGeoPort({
      locationService: locService,
      store: repo,
      resolveProductPolicy: () => ({
        productKind: "autonomous",
        approvedAutonomousZoneIds: ["av-zone-other"],
      }),
    });
    const ctx = makeCtx("vs-av-1");

    const searchRes = await port.resolveLocation(
      {
        mode: "search",
        task_ref: "task-av-1",
        field: "pickup",
        description: "台北車站",
      },
      ctx,
    );
    const locTaskRef = String(searchRes.data.location_task_ref);
    const candRef = String(
      (searchRes.data.candidates as Array<Record<string, unknown>>)[0]!
        .candidate_ref,
    );

    // Cross-field misuse is rejected.
    const crossField = await port.resolveLocation(
      {
        mode: "select",
        field: "dropoff",
        location_task_ref: locTaskRef,
        expected_resolution_version: 1,
        candidate_ref: candRef,
      },
      ctx,
    );
    expect(crossField.outcome).toBe("rejected");
    expect(crossField.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    // Stale version fails CAS.
    const staleSelect = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 99,
        candidate_ref: candRef,
      },
      ctx,
    );
    expect(staleSelect.outcome).toBe("rejected");
    expect(staleSelect.error_code).toBe("ORDER_VERSION_CHANGED");

    // Multiple pickup_point_options without pickup_point_ref returns LOCATION_AMBIGUOUS.
    const ambiguous = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 1,
        candidate_ref: candRef,
      },
      ctx,
    );
    expect(ambiguous.outcome).toBe("needs_input");
    expect(ambiguous.error_code).toBe("LOCATION_AMBIGUOUS");

    // Unapproved autonomous zone is rejected with PICKUP_NOT_SERVICEABLE.
    const avIneligible = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 1,
        candidate_ref: candRef,
        pickup_point_ref: "pp_e3",
      },
      ctx,
    );
    expect(avIneligible.outcome).toBe("rejected");
    expect(avIneligible.error_code).toBe("PICKUP_NOT_SERVICEABLE");

    // Ordinary taxi succeeds at the same provider-verified entrance.
    const taxiPort = createVoiceConversationalGeoPort({
      locationService: locService,
      store: repo,
      resolveProductPolicy: () => ({ productKind: "ordinary_taxi" }),
    });
    const taxiOk = await taxiPort.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 2,
        candidate_ref: candRef,
        pickup_point_ref: "pp_e3",
      },
      ctx,
    );
    expect(taxiOk.outcome).toBe("ok");
    expect(taxiOk.data.operational_status).toBe("eligible");
    const locRef = String(taxiOk.data.location_ref);
    const snapshot = await taxiPort.getVerifiedLocationSnapshot(
      "vs-av-1",
      locRef,
    );
    expect(snapshot?.operationalStatus).toBe("eligible");
    expect(snapshot?.resolutionState).toBe("operationally_validated");
  });

  it("fails closed when geo provider is degraded (never fabricates coordinates)", async () => {
    const repo = new InMemoryVoiceLocationRevisionRepository();
    const degradedService = new VoiceLocationService(
      makeGeoServiceStub([candidateA], { degraded: true }),
    );
    const port = createVoiceConversationalGeoPort({
      locationService: degradedService,
      store: repo,
    });
    const res = await port.resolveLocation(
      {
        mode: "search",
        field: "pickup",
        description: "台北101",
      },
      makeCtx("vs-down"),
    );
    expect(res.outcome).toBe("unavailable");
  });

  it("preserves ordinary taxi relation and mobility notes without requiring provider metadata, while rejecting prohibited stopping (F13, VA-G01..G11)", async () => {
    const capturedQueries: string[] = [];
    const anchorPoi: GeocodeCandidate = {
      candidateId: "cand-anchor-poi",
      providerCandidateId: "prov-anchor-poi",
      placeId: "place-bento",
      provider: "google",
      displayName: "幸福便當店",
      address: "台北市中正區信義路二段10號",
      district: "中正區",
      location: { lat: 25.0339, lng: 121.5295 },
      confidence: "exact",
      metadata: {
        verifiedFeatures: ["路口招牌"],
      },
    };
    const verifiedOppositeAccessible: GeocodeCandidate = {
      candidateId: "cand-bus-behind",
      providerCandidateId: "prov-bus-behind",
      placeId: "place-opposite-accessible",
      provider: "google",
      displayName: "對面公車站無障礙避車彎",
      address: "台北市中正區信義路二段11號對面避車彎",
      district: "中正區",
      location: { lat: 25.0341, lng: 121.5297 },
      confidence: "exact",
      metadata: {
        verifiedRelations: ["opposite"],
        accessiblePickup: true,
        curbsideStopAllowed: true,
        verifiedFeatures: ["對面無障礙候車區"],
      },
    };
    const noStoppingCurb: GeocodeCandidate = {
      candidateId: "cand-red-curb",
      providerCandidateId: "prov-red-curb",
      placeId: "place-red-curb",
      provider: "google",
      displayName: "紅線禁停區",
      address: "台北市中正區信義路二段12號",
      district: "中正區",
      location: { lat: 25.0342, lng: 121.5298 },
      confidence: "exact",
      metadata: {
        curbsideStopAllowed: false,
      },
    };

    const baseGeo = makeGeoServiceStub([
      anchorPoi,
      verifiedOppositeAccessible,
      noStoppingCurb,
    ]);
    const spyGeo = {
      ...baseGeo,
      search: async (query: Parameters<GeoService["search"]>[0]) => {
        capturedQueries.push(query.q);
        return baseGeo.search(query);
      },
    } as unknown as GeoService;

    const repo = new InMemoryVoiceLocationRevisionRepository();
    const locService = new VoiceLocationService(spyGeo);
    const port = createVoiceConversationalGeoPort({
      locationService: locService,
      store: repo,
      resolveProductPolicy: () => ({ productKind: "ordinary_taxi" }),
    });
    const ctx = makeCtx("vs-f13-rel");

    const searchRes = await port.resolveLocation(
      {
        mode: "search",
        task_ref: "task-f13",
        field: "pickup",
        description: "不是門口，是對面公車站後面",
        clues: {
          locality: "中正區",
          landmark: "幸福便當店",
          relation: "opposite",
          mobility_constraints: ["wheelchair"],
        },
      },
      ctx,
    );
    expect(capturedQueries[0]).toContain("不是門口，是對面公車站後面");
    expect(capturedQueries[0]).toContain("對面");
    expect(capturedQueries[0]).toContain("wheelchair");
    expect(capturedQueries[0]).toContain("中正區");

    const locTaskRef = String(searchRes.data.location_task_ref);
    const candidates = searchRes.data.candidates as Array<
      Record<string, unknown>
    >;
    const anchorRef = String(
      candidates.find((c) => c.label === "幸福便當店")!.candidate_ref,
    );
    const verifiedRef = String(
      candidates.find((c) => c.label === "對面公車站無障礙避車彎")!
        .candidate_ref,
    );
    const redCurbRef = String(
      candidates.find((c) => c.label === "紅線禁停區")!.candidate_ref,
    );

    // Ordinary taxi uses the selected anchor and retains passenger statements.
    const unverifiedSelect = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 1,
        candidate_ref: anchorRef,
      },
      ctx,
    );
    expect(unverifiedSelect.outcome).toBe("ok");
    expect(unverifiedSelect.data.resolution_state).toBe(
      "operationally_validated",
    );
    expect(unverifiedSelect.data.operational_status).toBe("eligible");
    expect(unverifiedSelect.data.unresolved_constraints).toEqual([]);
    const anchorState = await repo.findLocationTaskByRef(locTaskRef);
    const anchorAddress = anchorState?.resolvedLocation?.address as Record<
      string,
      unknown
    >;
    expect(anchorAddress.address).toContain("乘客描述：對面");
    expect(anchorAddress.address).toContain("wheelchair");
    expect(anchorAddress.normalizedAddress).toBe(anchorPoi.address);

    // Selecting verified opposite + wheelchair accessible pickup succeeds.
    const verifiedSelect = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 2,
        candidate_ref: verifiedRef,
      },
      ctx,
    );
    expect(verifiedSelect.outcome).toBe("ok");
    expect(verifiedSelect.data.resolution_state).toBe(
      "operationally_validated",
    );
    expect(verifiedSelect.data.operational_status).toBe("eligible");
    expect(verifiedSelect.data.unresolved_constraints).toEqual([]);

    // Selecting red curb fails closed even for ordinary taxi.
    const redCurbSelect = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 3,
        candidate_ref: redCurbRef,
      },
      ctx,
    );
    expect(redCurbSelect.outcome).toBe("rejected");
    expect(redCurbSelect.error_code).toBe("PICKUP_NOT_SERVICEABLE");
    expect(redCurbSelect.data.unresolved_constraints).toEqual([
      "curbside_stopping_prohibited",
    ]);
  });

  it("accepts ordinary taxi entrance descriptions and bare POIs as passenger notes while retaining provider entrance identity (VA-G04, VA-G05)", async () => {
    const bareHospitalPoi: GeocodeCandidate = {
      candidateId: "cand-bare-poi",
      providerCandidateId: "prov-bare-poi",
      placeId: "place-bare-poi",
      provider: "google",
      displayName: "台大醫院",
      address: "台北市中正區中山南路7號",
      district: "中正區",
      location: { lat: 25.0414, lng: 121.5194 },
      confidence: "exact",
      metadata: {
        types: ["hospital", "point_of_interest"],
        verifiedFeatures: ["中山南路側"],
      },
    };
    const bareStreetWithoutEntrance: GeocodeCandidate = {
      candidateId: "cand-street-no-ent",
      providerCandidateId: "prov-street-no-ent",
      placeId: "place-street-no-ent",
      provider: "google",
      displayName: "仁愛路便當店",
      address: "台北市中正區仁愛路一段20號",
      district: "中正區",
      location: { lat: 25.0391, lng: 121.5212 },
      confidence: "exact",
      metadata: {
        verifiedFeatures: ["路口招牌"],
      },
    };
    const verifiedEntrance: GeocodeCandidate = {
      candidateId: "cand-verified-entrance",
      providerCandidateId: "prov-verified-entrance",
      placeId: "place-verified-entrance",
      provider: "google",
      displayName: "台大醫院東址急診門口",
      address: "台北市中正區中山南路7號急診門口",
      district: "中正區",
      location: { lat: 25.0416, lng: 121.5198 },
      confidence: "exact",
      metadata: {
        entranceId: "ntuh-east-er",
        types: ["hospital"],
        verifiedFeatures: ["急診門口"],
        pickupPointOptions: [
          {
            pickup_point_ref: "pp_ntuh_er",
            entrance_id: "ntuh-east-er",
            label: "急診門口",
          },
        ],
      },
    };

    const repo = new InMemoryVoiceLocationRevisionRepository();
    const locService = new VoiceLocationService(
      makeGeoServiceStub([
        bareHospitalPoi,
        bareStreetWithoutEntrance,
        verifiedEntrance,
      ]),
    );
    const port = createVoiceConversationalGeoPort({
      locationService: locService,
      store: repo,
      resolveProductPolicy: () => ({ productKind: "ordinary_taxi" }),
    });
    const ctx = makeCtx("vs-at-entrance");

    const searchRes = await port.resolveLocation(
      {
        mode: "search",
        task_ref: "task-ent",
        field: "pickup",
        description: "我在台大醫院門口",
        clues: {
          landmark: "台大醫院",
          relation: "at_entrance",
        },
      },
      ctx,
    );
    const locTaskRef = String(searchRes.data.location_task_ref);
    const candidates = searchRes.data.candidates as Array<
      Record<string, unknown>
    >;
    const bareHospitalRef = String(
      candidates.find((c) => c.label === "台大醫院")!.candidate_ref,
    );
    const bareStreetRef = String(
      candidates.find((c) => c.label === "仁愛路便當店")!.candidate_ref,
    );
    const entRef = String(
      candidates.find((c) => c.label === "台大醫院東址急診門口")!.candidate_ref,
    );

    // Missing hospital entrance metadata alone does not block ordinary taxi.
    const unverifiedHospital = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 1,
        candidate_ref: bareHospitalRef,
      },
      ctx,
    );
    expect(unverifiedHospital.outcome).toBe("ok");
    expect(unverifiedHospital.data.resolution_state).toBe(
      "operationally_validated",
    );
    expect(unverifiedHospital.data.operational_status).toBe("eligible");
    expect(unverifiedHospital.data.unresolved_constraints).toEqual([]);

    // The same policy applies to a selected street location without entrance data.
    const unverifiedStreet = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 2,
        candidate_ref: bareStreetRef,
      },
      ctx,
    );
    expect(unverifiedStreet.outcome).toBe("ok");
    expect(unverifiedStreet.data.resolution_state).toBe(
      "operationally_validated",
    );
    expect(unverifiedStreet.data.operational_status).toBe("eligible");
    expect(unverifiedStreet.data.unresolved_constraints).toEqual([]);

    // Verified provider entrance satisfies relation=at_entrance
    const verifiedSelect = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 3,
        candidate_ref: entRef,
        pickup_point_ref: "pp_ntuh_er",
      },
      ctx,
    );
    expect(verifiedSelect.outcome).toBe("ok");
    expect(verifiedSelect.data.resolution_state).toBe(
      "operationally_validated",
    );
    expect(verifiedSelect.data.operational_status).toBe("eligible");
    expect(verifiedSelect.data.unresolved_constraints).toEqual([]);

    // A passenger description remains a note; it cannot rewrite provider entrance identity.
    const mismatchRefine = await port.resolveLocation(
      {
        mode: "refine",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 4,
        description: "不是急診，我在後門",
        clue_updates: [
          { op: "set", field: "entrance_description", value: "後門" },
        ],
      },
      ctx,
    );
    const refinedEntRef = String(
      (mismatchRefine.data.candidates as Array<Record<string, unknown>>).find(
        (c) => c.label === "台大醫院東址急診門口",
      )!.candidate_ref,
    );
    const mismatchSelect = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 5,
        candidate_ref: refinedEntRef,
        pickup_point_ref: "pp_ntuh_er",
      },
      ctx,
    );
    expect(mismatchSelect.outcome).toBe("ok");
    expect(mismatchSelect.data.operational_status).toBe("eligible");
    expect(mismatchSelect.data.unresolved_constraints).toEqual([]);
    const mismatchState = await repo.findLocationTaskByRef(locTaskRef);
    const mismatchAddress = mismatchState?.resolvedLocation?.address as Record<
      string,
      unknown
    >;
    expect(mismatchAddress.address).toContain("後門");
    expect(mismatchAddress.addressName).toContain("乘客描述");
    expect(mismatchAddress.normalizedAddress).toBe(verifiedEntrance.address);
    expect(mismatchState?.resolvedLocation?.entranceId).toBe("ntuh-east-er");

    // Ordinary taxi does not require a prebuilt pickup point at a selected restaurant.
    const bareRestaurantPoi: GeocodeCandidate = {
      candidateId: "cand-bare-rest",
      providerCandidateId: "prov-bare-rest",
      placeId: "place-bare-rest",
      provider: "google",
      displayName: "老王餐館",
      address: "台北市大安區敦化南路一段100號",
      district: "大安區",
      location: { lat: 25.0411, lng: 121.5488 },
      confidence: "exact",
      metadata: {
        types: ["restaurant", "point_of_interest"],
      },
    };
    const poiPort = createVoiceConversationalGeoPort({
      locationService: new VoiceLocationService(
        makeGeoServiceStub([bareRestaurantPoi]),
      ),
      store: repo,
      resolveProductPolicy: () => ({ productKind: "ordinary_taxi" }),
    });
    const poiSearch = await poiPort.resolveLocation(
      {
        mode: "search",
        task_ref: "task-poi",
        field: "pickup",
        description: "老王餐館",
      },
      ctx,
    );
    const poiCandRef = String(
      (poiSearch.data.candidates as Array<Record<string, unknown>>)[0]!
        .candidate_ref,
    );
    const poiSelect = await poiPort.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: String(poiSearch.data.location_task_ref),
        expected_resolution_version: 1,
        candidate_ref: poiCandRef,
      },
      ctx,
    );
    expect(poiSelect.outcome).toBe("ok");
    expect(poiSelect.data.resolution_state).toBe("operationally_validated");
    expect(poiSelect.data.operational_status).toBe("eligible");
    expect(poiSelect.data.unresolved_constraints).toEqual([]);
  });

  it("rejects fabricated clue/candidate refs in refine, fails closed on degraded search, and detects stable placeId conflicts on select (VA-G03, VA-G08)", async () => {
    const repo = new InMemoryVoiceLocationRevisionRepository();
    let overrideResolvePlaceId: string | null = null;
    const baseGeo = makeGeoServiceStub([candidateB]);
    const customGeo = {
      ...baseGeo,
      resolve: async (req: Parameters<GeoService["resolve"]>[0]) => {
        const res = await baseGeo.resolve(req);
        return overrideResolvePlaceId
          ? {
              ...res,
              address: { ...res.address, placeId: overrideResolvePlaceId },
            }
          : res;
      },
    } as unknown as GeoService;
    const port = createVoiceConversationalGeoPort({
      locationService: new VoiceLocationService(customGeo),
      store: repo,
    });
    const ctx = makeCtx("vs-refs-identity");

    const searchRes = await port.resolveLocation(
      {
        mode: "search",
        task_ref: "task-ref-check",
        field: "pickup",
        description: "台大醫院",
        clues: { locality: "中正區" },
      },
      ctx,
    );
    const locTaskRef = String(searchRes.data.location_task_ref);
    const candRef = String(
      (searchRes.data.candidates as Array<Record<string, unknown>>)[0]!
        .candidate_ref,
    );

    // Unknown clue_ref on remove is rejected
    const badClue = await port.resolveLocation(
      {
        mode: "refine",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 1,
        description: "移除不存在的線索",
        clue_updates: [{ op: "remove", clue_ref: "clue_fabricated_1" }],
      },
      ctx,
    );
    expect(badClue.outcome).toBe("rejected");
    expect(badClue.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    // Unknown candidate_ref in reject_candidate_refs is rejected
    const badReject = await port.resolveLocation(
      {
        mode: "refine",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 1,
        description: "排除不存在候選",
        clue_updates: [{ op: "set", field: "landmark", value: "台大醫院" }],
        reject_candidate_refs: ["cand_fabricated_99"],
      },
      ctx,
    );
    expect(badReject.outcome).toBe("rejected");
    expect(badReject.error_code).toBe("RESOURCE_NOT_ACCESSIBLE");

    // Stable placeId mismatch on re-resolution returns needs_input (VA-G08)
    overrideResolvePlaceId = "place-completely-different";
    const changedId = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: locTaskRef,
        expected_resolution_version: 1,
        candidate_ref: candRef,
      },
      ctx,
    );
    expect(changedId.outcome).toBe("needs_input");
    expect(changedId.data.unresolved_constraints).toEqual([
      "candidate_identity_changed",
    ]);

    // Degraded search response fails closed even if health() reports healthy
    const degradedSearchGeo = {
      ...baseGeo,
      search: async () => ({
        degraded: true,
        candidates: [candidateB],
      }),
    } as unknown as GeoService;
    const degradedSearchPort = createVoiceConversationalGeoPort({
      locationService: new VoiceLocationService(degradedSearchGeo),
      store: repo,
    });
    const degradedRes = await degradedSearchPort.resolveLocation(
      {
        mode: "search",
        field: "pickup",
        description: "台大醫院",
      },
      ctx,
    );
    expect(degradedRes.outcome).toBe("unavailable");
  });
});
