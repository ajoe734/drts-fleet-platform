/** Synthetic places and clues shared by the offline and PostgreSQL suites.
 * No transcript, audio or caller data. */
import type { GeocodeCandidate, VoiceLocationClues } from "@drts/contracts";

export type Field = "pickup" | "dropoff";
export type Stops = Record<
  Field,
  { place: GeocodeCandidate; clues?: VoiceLocationClues; point?: string }
>;

export function place(
  id: string,
  address: string,
  metadata: Record<string, unknown> = { curbsideStopAllowed: true },
): GeocodeCandidate {
  return {
    candidateId: `provider-${id}`,
    providerCandidateId: `provider-${id}`,
    placeId: `stable-${id}`,
    provider: "google",
    displayName: `測試地點${id}`,
    address,
    // Inside the seeded TAIPEI_CORE service area.
    location: {
      lat: id === "D" ? 25.062 : 25.06,
      lng: id === "D" ? 121.523 : 121.52,
    },
    confidence: "exact",
    metadata,
  };
}

export const PICKUP = "桃園市中壢區中山路100號";
export const DROPOFF = "桃園市中壢區中央路20號";

export const trip = (
  pickup?: VoiceLocationClues,
  dropoff?: VoiceLocationClues,
  addresses: { pickup?: string; dropoff?: string } = {},
): Stops => ({
  pickup: {
    place: place("P", addresses.pickup ?? PICKUP),
    ...(pickup ? { clues: pickup } : {}),
  },
  dropoff: {
    place: place("D", addresses.dropoff ?? DROPOFF),
    ...(dropoff ? { clues: dropoff } : {}),
  },
});

const filler = (label: string) =>
  `${label}在白色大樓旁邊的便利商店門口等候穿紅色外套的乘客`.repeat(3);
export const LONG = { pickup: filler("甲"), dropoff: filler("乙") };
