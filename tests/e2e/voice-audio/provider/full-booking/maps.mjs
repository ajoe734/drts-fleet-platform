// W7's synthetic provider boundary, here one level lower. The product's
// GoogleGeoProvider still parses the HTTP payload, selects by place_id and
// revalidates. No location tasks, tool outputs or serviceability are seeded.
export function geocode(params, points) {
  const address = (params.get("address") ?? "").replace(/\s/g, "");
  const id = params.get("place_id");
  const places = [
    [
      "audio-pickup",
      /中山路(100|一百|一〇〇|一零零)(?![0-9一二三四五六七八九十])號?/,
      "桃園市中壢區中山路100號",
      points.pickup,
    ],
    [
      "audio-dropoff",
      /中央路(20|二十|二零)(?![0-9一二三四五六七八九十])號?/,
      "桃園市中壢區中央路20號",
      points.dropoff,
    ],
  ];
  const results = places
    .filter(([key, match]) => (id ? key === id : match.test(address)))
    .map(([place_id, , formatted_address, location]) => ({
      place_id,
      formatted_address,
      types: ["street_address"],
      address_components: [
        { types: ["country"], long_name: "台灣", short_name: "TW" },
      ],
      geometry: { location, location_type: "ROOFTOP" },
    }));
  return { results, status: results.length ? "OK" : "ZERO_RESULTS" };
}
