import { describe, expect, it, vi } from "vitest";
import {
  GeoCallScope,
  withGeoCallScope,
} from "../../../apps/api/src/modules/geo/geo.provider";
import { GoogleGeoProvider } from "../../../apps/api/src/modules/geo/google-geo.provider";

const query = { q: "測試大樓" };
const resolve = { addressText: query.q, surface: "callcenter" } as const;

function harness(options: Record<string, string> = {}, status = 200) {
  const results = ["one", "two", "three", "four"].map((place_id) => ({
    place_id,
    formatted_address: `測試路 ${place_id}`,
    types: ["premise"],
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
    const { place } = JSON.parse(String(init?.body));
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

  it("keeps search and resolve candidates when the reservation rejects", async () => {
    const { provider, fetcher, posts } = harness();
    const scope = new GeoCallScope({
      async reserveGoogleDestinations() {
        throw new Error("unavailable");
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
  });
});
