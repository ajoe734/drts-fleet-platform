import { describe, expect, it, vi } from "vitest";
import { GoogleGeoProvider } from "../../../apps/api/src/modules/geo/google-geo.provider";
import { GeoProviderConfigService } from "../../../apps/api/src/modules/geo/geo-provider-config.service";
import partialAdministrative from "./partial-administrative.json";
import terminal from "./taoyuan-terminal-one.json";
import airport from "./kaohsiung-airport.json";
import hospital from "./ntu-hospital.json";

const env = {
  DRTS_ENV: "dev",
  GOOGLE_MAPS_GEOCODING_API_KEY: "fixture-key",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

function geocode(placeId = "fixture-place-1", types = ["premise"]) {
  return {
    place_id: placeId,
    formatted_address: "100臺灣臺北市中正區測試路1號",
    types,
    geometry: { location: { lat: 25, lng: 121 }, location_type: "ROOFTOP" },
  };
}

function harness(payload: unknown = terminal, options = {}) {
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) =>
    url.includes("/v4/")
      ? json(payload)
      : json({ status: "OK", results: [geocode()] }),
  );
  return {
    fetcher,
    provider: new GoogleGeoProvider(fetcher as typeof fetch, {
      ...env,
      ...options,
    }),
  };
}

describe("R03 F13 Google boundary regressions", () => {
  it("rejects the live partial administrative match for a shop instead of returning district coordinates", async () => {
    const provider = new GoogleGeoProvider(
      vi.fn(async () => json(partialAdministrative)) as typeof fetch,
      env,
    );
    const result = await provider.search({ q: "全聯 永康中華店" });
    expect(result.candidates).toEqual([]);
    expect(result.reasonCode).toBe("GEO_MORE_SPECIFIC_LOCATION_REQUIRED");
    await expect(
      provider.resolve({
        addressText: "全聯 永康中華店",
        surface: "callcenter",
      }),
    ).rejects.toMatchObject({ code: "GEO_MORE_SPECIFIC_LOCATION_REQUIRED" });
  });

  it("retains exact administrative searches and partial street address results", async () => {
    const results = [
      { ...partialAdministrative.results[0], partial_match: false },
      { ...geocode("street", ["street_address"]), partial_match: true },
    ];
    const provider = new GoogleGeoProvider(
      vi.fn(async () => json({ status: "OK", results })) as typeof fetch,
      env,
    );
    expect((await provider.search({ q: "永康區" })).candidates).toHaveLength(2);
  });

  it("maps the 12 unnamed PREFERRED terminal entrances with distinct refs and coordinates", async () => {
    const { provider, fetcher } = harness();
    const result = await provider.search({ q: "第一航廈" });
    const options = result.candidates[0]?.metadata
      ?.pickupPointOptions as Record<string, unknown>[];
    expect(options).toHaveLength(12);
    expect(new Set(options.map((o) => o.pickup_point_ref)).size).toBe(12);
    expect(options[0]).toMatchObject({
      preferred: true,
      relation: "at_entrance",
      location: {
        lat: terminal.destinations[0].entrances[0].location.latitude,
        lng: terminal.destinations[0].entrances[0].location.longitude,
      },
    });
    expect(options.every((o) => typeof o.entrance_id === "string")).toBe(true);
    expect(fetcher).toHaveBeenCalledWith(
      "https://geocode.googleapis.com/v4/geocode/destinations",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "X-Goog-Api-Key": "fixture-key",
          "X-Goog-FieldMask":
            "destinations.primary,destinations.entrances,destinations.navigationPoints",
        }),
        body: JSON.stringify({
          place: "places/fixture-place-1",
          languageCode: "zh-TW",
          regionCode: "TW",
        }),
      }),
    );
    expect(JSON.stringify(result)).not.toContain("fixture-key");
  });

  it.each([airport, hospital])(
    "does not promote untagged airport points or unnamed hospital pickup points",
    async (payload) => {
      const { provider } = harness(payload);
      expect(
        (await provider.search({ q: "設施" })).candidates[0]?.metadata
          ?.pickupPointOptions,
      ).toBeUndefined();
    },
  );
});
