import { describe, expect, it, vi } from "vitest";
import { GoogleGeoProvider } from "../../../apps/api/src/modules/geo/google-geo.provider";
import { GeoProviderConfigService } from "../../../apps/api/src/modules/geo/geo-provider-config.service";
import {
  GeoCallScope,
  withGeoCallScope,
} from "../../../apps/api/src/modules/geo/geo.provider";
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

function harness(
  payload: unknown = terminal,
  options = {},
  results = [geocode()],
) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    void init;
    return url.includes("/v4/")
      ? json(payload)
      : json({ status: "OK", results });
  });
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
    const result = await provider.search({ q: "全聯福利中心 台南永康中華店" });
    expect(result.candidates).toEqual([]);
    expect(result.reasonCode).toBe("GEO_MORE_SPECIFIC_LOCATION_REQUIRED");
    await expect(
      provider.resolve({
        addressText: "全聯福利中心 台南永康中華店",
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
        lat: terminal.destinations[0]!.entrances[0]!.location.latitude,
        lng: terminal.destinations[0]!.entrances[0]!.location.longitude,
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
      const primary = payload.destinations[0]!.primary;
      const { provider, fetcher } = harness(payload, {}, [
        geocode(primary.placeId),
      ]);
      expect(
        (await provider.search({ q: "設施" })).candidates[0]?.metadata
          ?.pickupPointOptions,
      ).toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );

  it("maps only named PICKUP/DROPOFF navigation points (synthetic positive variation of the airport fixture)", async () => {
    const payload = structuredClone(airport);
    const points = payload.destinations[0]!.navigationPoints;
    // Actual airport arrival/departure points are untagged. This synthetic
    // variation tests mapping; it is not evidence Google has tagged these POIs.
    const positive = {
      ...payload.destinations[0]!,
      navigationPoints: [
        { ...points[0], usages: ["PICKUP"] },
        { ...points[1], usages: ["DROPOFF", "PARKING"] },
        ...points.slice(2),
      ],
    };
    const primary = positive.primary;
    const { provider } = harness({ destinations: [positive] }, {}, [
      geocode(primary.placeId),
    ]);
    const candidate = (await provider.search({ q: "機場" })).candidates[0]!;
    expect(candidate.metadata?.pickupPointOptions).toMatchObject([
      { label: "國際航線入境", usages: ["PICKUP"] },
      { label: "國際航線出境", usages: ["DROPOFF", "PARKING"] },
    ]);
    expect(candidate.metadata?.verifiedFeatures).toEqual([
      "國際航線入境",
      "國際航線出境",
    ]);
    expect(candidate.metadata?.accessiblePickup).toBeUndefined();
    expect(candidate.metadata?.curbsideStopAllowed).toBeUndefined();
    expect(candidate.metadata?.pickupZoneId).toBeUndefined();
  });

  it("retains Google entrance names, preferred tags and range-checked coordinates", async () => {
    const primary = terminal.destinations[0]!.primary;
    const payload = {
      destinations: [
        {
          primary,
          entrances: [
            {
              displayName: { text: "南門" },
              location: { latitude: 25.1, longitude: 121.1 },
              tags: ["PREFERRED"],
            },
            {
              displayName: { text: "側門" },
              location: { latitude: 25.2, longitude: 121.2 },
            },
            {
              displayName: { text: "錯誤" },
              location: { latitude: 91, longitude: 121 },
            },
            { displayName: { text: "缺座標" } },
          ],
        },
      ],
    };
    const { provider } = harness(payload);
    const candidate = (await provider.search({ q: "建築" })).candidates[0]!;
    expect(candidate.metadata?.pickupPointOptions).toMatchObject([
      { label: "南門", preferred: true, location: { lat: 25.1, lng: 121.1 } },
      { label: "側門", preferred: false },
    ]);
    expect(candidate.metadata?.verifiedFeatures).toEqual(["南門", "側門"]);
  });

  it.each([
    {},
    { destinations: [] },
    {
      destinations: [
        {
          primary: { placeId: "other" },
          entrances: terminal.destinations[0]!.entrances,
        },
      ],
    },
  ])("falls back for empty or mismatched destinations", async (payload) => {
    const { provider } = harness(payload);
    const candidate = (await provider.search({ q: "建築" })).candidates[0]!;
    expect(candidate.location).toEqual({ lat: 25, lng: 121 });
    expect(candidate.metadata?.pickupPointOptions).toBeUndefined();
  });

  it.each([403, 429, 500])(
    "falls back after destinations HTTP %i",
    async (status) => {
      const fetcher = vi.fn(async (url: string) =>
        url.includes("/v4/")
          ? json({}, status)
          : json({ status: "OK", results: [geocode()] }),
      );
      const provider = new GoogleGeoProvider(fetcher as typeof fetch, env);
      expect(
        (await provider.search({ q: "建築" })).candidates[0]?.location,
      ).toEqual({ lat: 25, lng: 121 });
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["network", "json"])(
    "falls back after optional %s failure",
    async (failure) => {
      const fetcher = vi.fn(async (url: string) => {
        if (!url.includes("/v4/"))
          return json({ status: "OK", results: [geocode()] });
        if (failure === "network") throw new Error("boundary unavailable");
        return new Response("invalid json");
      });
      const provider = new GoogleGeoProvider(fetcher as typeof fetch, env);
      const result = await provider.search({ q: "建築" });
      expect(result.candidates[0]?.location).toEqual({ lat: 25, lng: 121 });
      expect(
        result.candidates[0]?.metadata?.pickupPointOptions,
      ).toBeUndefined();
    },
  );

  it.each(["fetch", "body"])(
    "bounds the entire optional %s operation by 1.5 seconds",
    async (operation) => {
      vi.useFakeTimers();
      let signal: AbortSignal | undefined;
      try {
        const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
          if (!url.includes("/v4/"))
            return json({ status: "OK", results: [geocode()] });
          signal = init?.signal ?? undefined;
          if (operation === "fetch") return new Promise<Response>(() => {});
          return { ok: true, json: () => new Promise(() => {}) } as Response;
        });
        const provider = new GoogleGeoProvider(fetcher as typeof fetch, {
          ...env,
          GOOGLE_MAPS_DESTINATIONS_TIMEOUT_MS: "20000",
        });
        const pending = provider.search({ q: "建築" });
        await vi.advanceTimersByTimeAsync(1_500);
        const result = await pending;
        expect(result.candidates[0]?.location).toEqual({ lat: 25, lng: 121 });
        expect(
          result.candidates[0]?.metadata?.pickupPointOptions,
        ).toBeUndefined();
        expect(signal?.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("caps enrichment at one request without a trusted call scope", async () => {
    const { provider, fetcher } = harness(
      terminal,
      { GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_SEARCH: "20" },
      Array.from({ length: 10 }, (_, index) => geocode(`place-${index}`)),
    );
    expect(
      (await provider.search({ q: "建築", limit: 10 })).candidates,
    ).toHaveLength(10);
    expect(
      fetcher.mock.calls.filter(([url]) => url.includes("/v4/")),
    ).toHaveLength(1);
  });

  it("shares a three-attempt budget across searches, resolves, concurrent calls and scope re-entry", async () => {
    const { provider, fetcher } = harness();
    const scope = new GeoCallScope();
    await withGeoCallScope(scope, () =>
      Promise.all([
        provider.search({ q: "第一航廈" }),
        provider.resolve({ addressText: "第一航廈", surface: "callcenter" }),
      ]),
    );
    await withGeoCallScope(scope, () => provider.search({ q: "第一航廈" }));
    const exhausted = await withGeoCallScope(scope, () =>
      // A nested fresh scope must not reset the active call's budget.
      withGeoCallScope(new GeoCallScope(), () =>
        provider.search({ q: "第一航廈" }),
      ),
    );
    expect(exhausted.candidates).toHaveLength(1);
    expect(
      exhausted.candidates[0]?.metadata?.pickupPointOptions,
    ).toBeUndefined();
    expect(
      fetcher.mock.calls.filter(([url]) => url.includes("/v4/")),
    ).toHaveLength(3);
    // A distinct phone call gets its own budget; leaving a scope restores the
    // single-request fallback rather than retaining another call's context.
    await withGeoCallScope(new GeoCallScope(), () =>
      provider.search({ q: "第一航廈" }),
    );
    await provider.search({ q: "第一航廈" });
    expect(
      fetcher.mock.calls.filter(([url]) => url.includes("/v4/")),
    ).toHaveLength(5);
  });

  it("reserves failed requests before concurrent fan-out and honors the lower call cap", async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.includes("/v4/")
        ? json({}, 500)
        : json({
            status: "OK",
            results: Array.from({ length: 10 }, (_, i) =>
              geocode(`place-${i}`),
            ),
          }),
    );
    const provider = new GoogleGeoProvider(fetcher as typeof fetch, {
      ...env,
      GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_CALL: "2",
    });
    await withGeoCallScope(new GeoCallScope(), () =>
      Promise.all(
        Array.from({ length: 5 }, () =>
          provider.search({ q: "建築", limit: 10 }),
        ),
      ),
    );
    expect(
      fetcher.mock.calls.filter(([url]) => url.includes("/v4/")),
    ).toHaveLength(2);
  });

  it("caps scoped fan-out at three, including oversized configuration", async () => {
    const { provider, fetcher } = harness(
      terminal,
      {
        GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_SEARCH: "20",
        GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_CALL: "20",
      },
      Array.from({ length: 10 }, (_, i) => geocode(`place-${i}`)),
    );
    await withGeoCallScope(new GeoCallScope(), () =>
      provider.search({ q: "建築", limit: 10 }),
    );
    expect(
      fetcher.mock.calls.filter(([url]) => url.includes("/v4/")),
    ).toHaveLength(3);
  });

  it("does not spend destinations requests on street addresses or political areas", async () => {
    const { provider, fetcher } = harness(terminal, {}, [
      geocode("road", ["street_address"]),
      geocode("area", ["administrative_area_level_2", "political"]),
    ]);
    expect((await provider.search({ q: "路名" })).candidates).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("honors the feature flag", async () => {
    const { provider, fetcher } = harness(terminal, {
      GOOGLE_MAPS_DESTINATIONS_ENABLED: "false",
    });
    expect(
      (await provider.search({ q: "建築" })).candidates[0]?.metadata
        ?.pickupPointOptions,
    ).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("destinations configuration", () => {
  it.each(["dev", "development"])("defaults on in %s", (DRTS_ENV) => {
    expect(
      new GeoProviderConfigService({ DRTS_ENV }).googleDestinations().enabled,
    ).toBe(true);
  });
  it.each(["test", "staging", "production"])(
    "defaults off in %s",
    (DRTS_ENV) => {
      expect(
        new GeoProviderConfigService({ DRTS_ENV }).googleDestinations().enabled,
      ).toBe(false);
    },
  );
  it("supports explicit enablement and clamps configuration", () => {
    expect(
      new GeoProviderConfigService({
        DRTS_ENV: "production",
        GOOGLE_MAPS_DESTINATIONS_ENABLED: "true",
        GOOGLE_MAPS_DESTINATIONS_TIMEOUT_MS: "9999",
        GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_SEARCH: "99",
      }).googleDestinations(),
    ).toEqual({
      enabled: true,
      timeoutMs: 1500,
      maxRequestsPerSearch: 3,
      maxRequestsPerCall: 3,
    });
  });
});
