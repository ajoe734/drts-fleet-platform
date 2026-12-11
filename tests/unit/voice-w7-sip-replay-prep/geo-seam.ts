import type { GeocodeCandidate, VoiceLocationClues } from "@drts/contracts";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { InMemoryVoiceLocationRevisionRepository } from "../../../apps/api/src/modules/geo/voice-location-revision.repository";
import {
  VoiceLocationService,
  createVoiceConversationalGeoPort,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import { context } from "./seams";

/** Authored provider-boundary inputs; never claims to resolve the synthetic places
 * in cases-86 on a real map. All relation / CAS / eligibility logic is production. */
export function geoSeam(
  kind:
    | "ambiguous"
    | "centroid"
    | "accessible"
    | "empty"
    | "curbside"
    | "entrance",
) {
  let unavailable = false;
  const queries: unknown[] = [];
  const candidate: GeocodeCandidate = {
    candidateId: "synthetic-provider-a",
    providerCandidateId: "synthetic-provider-a",
    placeId: "synthetic-place-a",
    provider: "google",
    displayName: "synthetic entrance",
    address: "synthetic address",
    location: { lat: 25.04, lng: 121.51 },
    confidence: "exact",
    metadata:
      kind === "centroid"
        ? { locationKind: "poi", requiresEntranceSelection: true }
        : {
            entranceId: "synthetic-entrance",
            curbsideStopAllowed: true,
            accessiblePickup: kind === "accessible",
            verifiedRelations: ["beside", "opposite", "behind", "at_entrance"],
            verifiedFeatures: ["synthetic entrance", "same_side"],
          },
  };
  const candidates =
    kind === "empty"
      ? []
      : kind === "ambiguous"
        ? [
            candidate,
            {
              ...candidate,
              candidateId: "synthetic-provider-b",
              providerCandidateId: "synthetic-provider-b",
              placeId: "synthetic-place-b",
              displayName: "synthetic opposite entrance",
              metadata: {
                ...candidate.metadata,
                verifiedFeatures: ["opposite_side"],
              },
            },
          ]
        : [candidate];
  const geo = {
    health: () => ({
      status: unavailable ? "degraded" : "healthy",
      failClosed: unavailable,
      mode: "external",
    }),
    search: async (req: unknown) => {
      queries.push(structuredClone(req));
      return { degraded: unavailable, candidates: structuredClone(candidates) };
    },
    resolve: async (req: { candidateId: string }) => {
      const c = candidates.find(
        (c) =>
          c.providerCandidateId === req.candidateId ||
          c.candidateId === req.candidateId,
      );
      if (!c) throw new Error("unknown synthetic candidate");
      return {
        provider: "google",
        resolvedAt: new Date().toISOString(),
        address: {
          address: c.address,
          normalizedAddress: c.address,
          lat: c.location!.lat,
          lng: c.location!.lng,
          placeId: c.placeId,
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      };
    },
  } as unknown as GeoService;
  const store = new InMemoryVoiceLocationRevisionRepository();
  const service = new VoiceLocationService(geo);
  let productKind: "ordinary_taxi" | "autonomous" = "ordinary_taxi";
  const port = createVoiceConversationalGeoPort({
    locationService: service,
    store,
    resolveProductPolicy: () => ({
      productKind,
      approvedAutonomousZoneIds: ["synthetic-approved-other-zone"],
    }),
  });
  const call = (input: Parameters<typeof port.resolveLocation>[0]) =>
    port.resolveLocation(input, context());
  const search = (
    description: string,
    clues?: VoiceLocationClues,
    field: "pickup" | "dropoff" = "pickup",
  ) =>
    call({
      mode: "search",
      task_ref: "synthetic-task",
      field,
      description,
      ...(clues ? { clues } : {}),
    });
  return {
    call,
    search,
    store,
    queries,
    outage: () => {
      unavailable = true;
    },
    product: (kind: typeof productKind) => {
      productKind = kind;
    },
  };
}
