// Preloaded into the API (`--import`) after google-identity.mjs. Only Google's
// geocoding answer is a stand-in. The API's own adapter still parses it, asks
// again by place ID and checks the service area.

const GEOCODE = "https://maps.googleapis.com/maps/api/geocode/json";

/** @param places `{ placeId, words, address, point }` of the two stops. */
export function geocode(params, places) {
  const id = params.get("place_id");
  const address = params.get("address") ?? "";
  const results = places
    .filter(({ placeId, words }) =>
      id ? id === placeId : address.includes(words),
    )
    .map(({ placeId, address: formatted_address, point }) => ({
      place_id: placeId,
      formatted_address,
      types: ["street_address"],
      address_components: [
        { types: ["country"], long_name: "台灣", short_name: "TW" },
      ],
      geometry: { location: point, location_type: "ROOFTOP" },
    }));
  return { results, status: results.length ? "OK" : "ZERO_RESULTS" };
}

if (process.env.VOICE_FAULT_PLACES) {
  const places = JSON.parse(process.env.VOICE_FAULT_PLACES);
  const { fetch: send } = globalThis;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input?.url ?? input);
    if (`${url.origin}${url.pathname}` !== GEOCODE) return send(input, init);
    return Response.json(geocode(url.searchParams, places));
  };
}
