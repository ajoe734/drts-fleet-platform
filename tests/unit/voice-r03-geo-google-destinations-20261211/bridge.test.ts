import { describe, expect, it, vi } from "vitest";
import { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { GoogleGeoProvider } from "../../../apps/api/src/modules/geo/google-geo.provider";
import { GeoProviderConfigService } from "../../../apps/api/src/modules/geo/geo-provider-config.service";
import {
  createVoiceConversationalGeoPort,
  VoiceLocationService,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import { InMemoryVoiceLocationRevisionRepository } from "../../../apps/api/src/modules/geo/voice-location-revision.repository";
import type { VoiceVerifiedExecutionContext } from "../../../apps/api/src/modules/voice-booking/voice-customer-service-ports";
import terminal from "./taoyuan-terminal-one.json";
import partialAdministrative from "./partial-administrative.json";

const context = (
  voiceSessionId = "voice-fixture",
): VoiceVerifiedExecutionContext => ({
  trusted: {
    voiceSessionId,
    resourceScopeId: "scope-fixture",
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    providerConnectionGeneration: 1,
    providerResponseId: "response-fixture",
    providerCallId: "call-fixture",
    executionRef: "execution-fixture",
    sourceUtteranceRefs: [],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
  },
  conversationMode: "active",
  grant: null,
  activeTaskRef: "task-fixture",
});

// Real formal bridge, services and production memory repository. Only Google's
// HTTP boundary is replaced. No qualification/ownership/evidence is injected.
function harness(destinations: unknown = terminal, administrative = false) {
  const env = {
    DRTS_ENV: "dev",
    MAP_PROVIDER_MODE: "external",
    MAP_PROVIDER_NAME: "google",
    GOOGLE_MAPS_GEOCODING_API_KEY: "fixture-key",
    GOOGLE_MAPS_ROUTES_API_KEY: "fixture-routes-key",
  };
  const fetcher = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes("/v4/")
            ? destinations
            : administrative
              ? partialAdministrative
              : {
                  status: "OK",
                  results: [
                    {
                      place_id: "fixture-place-1",
                      formatted_address: "100臺灣臺北市中正區測試路1號",
                      types: ["premise", "point_of_interest", "airport"],
                      geometry: {
                        location: { lat: 25, lng: 121 },
                        location_type: "ROOFTOP",
                      },
                    },
                  ],
                },
        ),
      ),
  );
  const repository = new InMemoryVoiceLocationRevisionRepository();
  const geo = new GeoService(
    new GoogleGeoProvider(fetcher as typeof fetch, env),
    new GeoProviderConfigService(env),
  );
  const port = createVoiceConversationalGeoPort({
    locationService: new VoiceLocationService(geo),
    store: repository,
  });
  return { port, repository, fetcher };
}

describe("R03 F13 formal conversational bridge with real Google mapping", () => {
  it("exposes all 12 entrances, persists the selected entrance and enforces session isolation and CAS", async () => {
    const { port, repository } = harness();
    const found = await port.resolveLocation(
      {
        mode: "search",
        task_ref: "task-fixture",
        field: "pickup",
        description: "第一航廈",
      },
      context(),
    );
    const candidate = (
      found.data.candidates as Array<Record<string, unknown>>
    )[0]!;
    const options = candidate.pickup_point_options as Array<
      Record<string, unknown>
    >;
    expect(options).toHaveLength(12);
    expect(options[0]).toMatchObject({
      preferred: true,
      relation: "at_entrance",
      location: { lat: 25.00002, lng: 121.00002 },
    });
    expect(candidate.verified_features).toBeUndefined();
    const selection = {
      mode: "select" as const,
      field: "pickup" as const,
      location_task_ref: String(found.data.location_task_ref),
      expected_resolution_version: 1,
      candidate_ref: String(candidate.candidate_ref),
      pickup_point_ref: String(options[0]!.pickup_point_ref),
    };
    const foreign = await port.resolveLocation(
      selection,
      context("another-session"),
    );
    expect(foreign).toMatchObject({
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
    });
    const selected = await port.resolveLocation(selection, context());
    expect(selected.data.operational_status).toBe("eligible");
    const saved = await repository.findLocationTaskByRef(
      selection.location_task_ref,
    );
    expect(saved?.resolvedLocation?.entranceId).toBe(options[0]!.entrance_id);
    expect(saved?.pickupPlan?.pickupPointRef).toBe(
      options[0]!.pickup_point_ref,
    );
    expect(saved?.resolutionVersion).toBe(2);
    expect(
      await port.getVerifiedLocationSnapshot(
        "another-session",
        String(selected.data.location_ref),
      ),
    ).toBeNull();
    expect(await port.resolveLocation(selection, context())).toMatchObject({
      outcome: "rejected",
      error_code: "ORDER_VERSION_CHANGED",
    });
  });

  it("asks for more location clues instead of offering the shop's partial district center", async () => {
    const { port } = harness({}, true);
    const result = await port.resolveLocation(
      {
        mode: "search",
        field: "pickup",
        description: "全聯福利中心 台南永康中華店",
      },
      context(),
    );
    expect(result.outcome).toBe("needs_input");
    expect(result.data.candidates).toEqual([]);
    expect(result.data.resolution_state).toBe("collecting_clues");
    expect(result.data.discriminating_questions).toEqual([
      "請問是在哪個行政區或靠近哪兩條路／地標呢？",
    ]);
  });

  it("keeps the Google entrance and passenger wheelchair note distinct without claiming verified access", async () => {
    const destinations = {
      destinations: [
        {
          primary: terminal.destinations[0]!.primary,
          entrances: [
            {
              displayName: { text: "南門" },
              tags: ["PREFERRED"],
              location: { latitude: 25.1, longitude: 121.1 },
            },
          ],
        },
      ],
    };
    const { port, repository } = harness(destinations);
    const found = await port.resolveLocation(
      {
        mode: "search",
        field: "pickup",
        description: "第一航廈南門",
        clues: {
          entrance_description: "南門",
          mobility_constraints: ["wheelchair"],
        },
      },
      context(),
    );
    const candidate = (
      found.data.candidates as Array<Record<string, unknown>>
    )[0]!;
    expect(candidate.verified_features).toEqual(["南門"]);
    const options = candidate.pickup_point_options as Array<
      Record<string, unknown>
    >;
    const selected = await port.resolveLocation(
      {
        mode: "select",
        field: "pickup",
        location_task_ref: String(found.data.location_task_ref),
        expected_resolution_version: 1,
        candidate_ref: String(candidate.candidate_ref),
        pickup_point_ref: String(options[0]!.pickup_point_ref),
      },
      context(),
    );
    expect(selected).toMatchObject({
      outcome: "ok",
      data: { operational_status: "eligible", unresolved_constraints: [] },
    });
    expect(options[0]).not.toHaveProperty("accessible");
    const saved = await repository.findLocationTaskByRef(
      String(found.data.location_task_ref),
    );
    expect(saved?.candidates[0]).toMatchObject({
      verified_features: ["南門"],
      accessiblePickup: null,
    });
    expect(saved?.pickupPlan).toMatchObject({
      pickupPointRef: options[0]!.pickup_point_ref,
      descriptionSource: "passenger_statement",
      mobilityConstraints: ["wheelchair"],
      requiresDriverAssessment: true,
    });
    expect(saved?.resolvedLocation).toMatchObject({
      entranceId: options[0]!.entrance_id,
      address: {
        address: expect.stringContaining("乘客描述：南門、wheelchair"),
        addressName: expect.stringContaining("乘客描述：南門、wheelchair"),
        normalizedAddress: expect.not.stringContaining("wheelchair"),
      },
    });
  });
});
