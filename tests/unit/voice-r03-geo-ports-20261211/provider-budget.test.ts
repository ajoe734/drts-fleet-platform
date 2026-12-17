import { describe, expect, it, vi } from "vitest";
import {
  GeoCallScope,
  withGeoCallScope,
} from "../../../apps/api/src/modules/geo/geo.provider";
import { GoogleGeoProvider } from "../../../apps/api/src/modules/geo/google-geo.provider";

const query = { q: "測試大樓" };
const resolve = { addressText: query.q, surface: "callcenter" } as const;
const destinationsUrl =
  "https://geocode.googleapis.com/v4/geocode/destinations";

function harness(
  options: Record<string, string> = {},
  status = 200,
  type = "premise",
) {
  const results = ["one", "two", "three", "four"].map((place_id) => ({
    place_id,
    formatted_address: `測試路 ${place_id}`,
    types: [type],
    geometry: { location: { lat: 25, lng: 121 } },
  }));
  const posts: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (
      String(url).startsWith(
        "https://maps.googleapis.com/maps/api/geocode/json?",
      )
    ) {
      return Response.json({ status: "OK", results });
    }
    if (url !== destinationsUrl || init?.method !== "POST") {
      throw new Error("Unexpected request");
    }
    const { place } = JSON.parse(String(init.body));
    posts.push(place);
    return Response.json(
      {
        destinations: [
          {
            primary: { place },
            entrances: [{ location: { latitude: 25.1, longitude: 121.1 } }],
          },
        ],
      },
      { status },
    );
  });
  const provider = new GoogleGeoProvider(fetcher, {
    GOOGLE_MAPS_GEOCODING_API_KEY: "synthetic",
    GOOGLE_MAPS_DESTINATIONS_ENABLED: "true",
    ...options,
  });
  return { provider, fetcher, posts };
}

describe("R03 Google Destinations call reservations", () => {
  it("awaits a partial grant before posting and preserves all geocodes", async () => {
    const { provider, fetcher, posts } = harness({
      GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_SEARCH: "2",
    });
    let grant!: (count: number) => void;
    const pending = new Promise<number>((resolve) => {
      grant = resolve;
    });
    const reserveGoogleDestinations = vi.fn(() => pending);
    const scope = new GeoCallScope({ reserveGoogleDestinations });
    const result = withGeoCallScope(scope, () => provider.search(query));
    await new Promise<void>((resume) => setImmediate(resume));
    expect(posts).toEqual([]);
    expect(reserveGoogleDestinations).toHaveBeenCalledWith(2, 3);
    grant(1);
    const { candidates } = await result;
    expect(posts).toEqual(["places/one"]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(candidates).toHaveLength(4);
    expect(candidates[0]?.metadata?.pickupPointOptions).toHaveLength(1);
    expect(candidates[1]?.metadata?.pickupPointOptions).toBeUndefined();
  });

  it.each(["throw", "reject"])(
    "keeps search and resolve candidates on reservation %s",
    async (failure) => {
      const { provider, fetcher, posts } = harness();
      const scope = new GeoCallScope({
        reserveGoogleDestinations() {
          const error = new Error("unavailable");
          if (failure === "throw") throw error;
          return Promise.reject(error);
        },
      });
      const [found, resolved] = await withGeoCallScope(scope, () =>
        Promise.all([provider.search(query), provider.resolve(resolve)]),
      );
      expect(posts).toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(found.candidates).toHaveLength(4);
      expect(resolved.candidate).toEqual(found.candidates[0]);
      expect(resolved.address).toMatchObject({
        placeId: "one",
        lat: 25,
        lng: 121,
      });
    },
  );

  it.each([0, -1, 1.5, NaN, Infinity, "1", 3])(
    "does not spend an empty, malformed or excessive grant of %s",
    async (grant) => {
      const { provider, fetcher } = harness({
        GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_CALL: "2",
      });
      const reserveGoogleDestinations = vi.fn(async () => grant as number);
      const found = await withGeoCallScope(
        new GeoCallScope({ reserveGoogleDestinations }),
        () => provider.search(query),
      );
      expect(reserveGoogleDestinations).toHaveBeenCalledWith(2, 2);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(found.candidates).toHaveLength(4);
      expect(found.candidates[0]).toMatchObject({
        placeId: "one",
        location: { lat: 25, lng: 121 },
      });
    },
  );

  it("rejects grants larger than the search even when the call could cover them", async () => {
    const { provider, fetcher } = harness({
      GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_SEARCH: "1",
    });
    const scope = new GeoCallScope({
      reserveGoogleDestinations: async () => 2,
    });
    await withGeoCallScope(scope, () => provider.search(query));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("charges failed concurrent attempts to a shared budget across scope instances", async () => {
    const { provider, fetcher, posts } = harness(
      {
        GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_SEARCH: "1",
        GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_CALL: "2",
      },
      503,
    );
    // Exercise the real synchronous counter behind an asynchronous boundary.
    const counter = new GeoCallScope();
    const reserveGoogleDestinations = vi.fn(
      async (requested: number, limit: number) => {
        await new Promise<void>((resume) => setImmediate(resume));
        return counter.reserveGoogleDestinations(requested, limit);
      },
    );
    const scope = () => new GeoCallScope({ reserveGoogleDestinations });
    const [first, second, third] = await Promise.all([
      withGeoCallScope(scope(), () => provider.search(query)),
      withGeoCallScope(scope(), () => provider.resolve(resolve)),
      withGeoCallScope(scope(), () => provider.search(query)),
    ]);
    expect(reserveGoogleDestinations.mock.calls).toEqual([
      [1, 2],
      [1, 2],
      [1, 2],
    ]);
    expect(posts).toHaveLength(2);
    expect(first.candidates[0]?.metadata?.pickupPointOptions).toBeUndefined();
    expect(second.candidate).toEqual(first.candidates[0]);
    expect(third.candidates).toEqual(first.candidates);
    await withGeoCallScope(scope(), () => provider.search(query));
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(posts).toHaveLength(2);
  });

  it("enforces the local cap even if parallel grants overlap, and isolates calls", async () => {
    const { provider, posts } = harness({
      GOOGLE_MAPS_DESTINATIONS_MAX_REQUESTS_PER_CALL: "2",
    });
    const first = new GeoCallScope({
      reserveGoogleDestinations: async () => 1,
    });
    const reserveGoogleDestinations = vi.fn(async () => 1);
    const second = new GeoCallScope({ reserveGoogleDestinations });
    await withGeoCallScope(first, () =>
      Promise.all([
        provider.search(query),
        provider.resolve(resolve),
        provider.search(query),
      ]),
    );
    expect(posts).toHaveLength(2);
    const nested = await withGeoCallScope(first, () =>
      withGeoCallScope(second, () => provider.search(query)),
    );
    expect(nested.candidates).toHaveLength(4);
    expect(nested.candidates[0]?.metadata?.pickupPointOptions).toBeUndefined();
    expect(reserveGoogleDestinations).not.toHaveBeenCalled();
    expect(posts).toHaveLength(2);
    await withGeoCallScope(second, () => provider.search(query));
    expect(reserveGoogleDestinations).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(3);
    await provider.search(query);
    expect(posts).toHaveLength(4);
  });

  it("does not reserve for disabled enrichment or ineligible candidates", async () => {
    const reserveGoogleDestinations = vi.fn(async () => 1);
    const disabled = harness({ GOOGLE_MAPS_DESTINATIONS_ENABLED: "false" });
    const street = harness({}, 200, "street_address");
    await withGeoCallScope(
      new GeoCallScope({ reserveGoogleDestinations }),
      () =>
        Promise.all([
          disabled.provider.search(query),
          street.provider.resolve(resolve),
        ]),
    );
    expect(reserveGoogleDestinations).not.toHaveBeenCalled();
    expect(disabled.fetcher).toHaveBeenCalledTimes(1);
    expect(street.fetcher).toHaveBeenCalledTimes(1);
  });

  it("returns geocodes on reservation timeout and ignores a late grant", async () => {
    vi.useFakeTimers();
    try {
      const { provider, fetcher } = harness({
        GOOGLE_MAPS_DESTINATIONS_TIMEOUT_MS: "100",
      });
      let grant!: (count: number) => void;
      const scope = new GeoCallScope({
        reserveGoogleDestinations: () =>
          new Promise((resolve) => {
            grant = resolve;
          }),
      });
      const pending = withGeoCallScope(scope, () => provider.search(query));
      await vi.advanceTimersByTimeAsync(100);
      expect((await pending).candidates).toHaveLength(4);
      grant(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("only gives HTTP the time remaining after the reservation", async () => {
    vi.useFakeTimers();
    try {
      const { provider, fetcher } = harness({
        GOOGLE_MAPS_DESTINATIONS_TIMEOUT_MS: "100",
      });
      const scope = new GeoCallScope({
        reserveGoogleDestinations: () =>
          new Promise((grant) => setTimeout(() => grant(1), 75)),
      });
      const pending = withGeoCallScope(scope, () => provider.search(query));
      await vi.advanceTimersByTimeAsync(50);
      expect(fetcher).toHaveBeenCalledTimes(1);
      fetcher.mockImplementationOnce(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(50);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
      expect((await pending).candidates).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
