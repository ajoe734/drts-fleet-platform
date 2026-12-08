import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import {
  isValidGeoPoint,
  type GeocodeCandidate,
  type VoiceLocationClues,
  type VoiceLocationClueUpdate,
  type VoiceLocationField,
  type VoiceLocationOperationalStatus,
  type VoiceLocationResolutionState,
  type VoiceResolvedLocation,
} from "@drts/contracts";
import type {
  VoiceConversationalGeoPort,
  VoiceLocationTaskSnapshot,
  VoiceVerifiedExecutionContext,
} from "../voice-booking/voice-customer-service-ports";
import { ApiRequestError } from "../../common/api-envelope";
import { GeoService } from "./geo.service";

export interface VoiceLocationSelection {
  rawText: string;
  candidateId: string;
  entranceId?: string;
}

export interface ConversationalLocationTaskState {
  locationTaskRef: string;
  voiceSessionId: string;
  taskRef: string;
  field: VoiceLocationField;
  resolutionVersion: number;
  resolutionState: VoiceLocationResolutionState;
  currentClues: Array<{ clue_ref: string; field: string; value: unknown }>;
  rejectedCandidateRefs: string[];
  candidates: Array<Record<string, unknown>>;
  selectedCandidateRef: string | null;
  locationRef: string | null;
  locationKind: string | null;
  resolvedLocation: Record<string, unknown> | null;
  pickupPlan: Record<string, unknown> | null;
  operationalStatus: VoiceLocationOperationalStatus;
  expiresAt: string | null;
}

export interface ConversationalLocationStore {
  findLocationTaskByRef(
    locationTaskRef: string,
  ): Promise<ConversationalLocationTaskState | null>;
  upsertLocationTask(input: {
    locationTaskRef: string;
    voiceSessionId: string;
    taskRef: string;
    field: VoiceLocationField;
    expectedVersion?: number;
    resolutionState: string;
    currentClues: Array<{ clue_ref: string; field: string; value: unknown }>;
    rejectedCandidateRefs: string[];
    candidates: Array<Record<string, unknown>>;
    selectedCandidateRef: string | null;
    locationRef: string | null;
    locationKind: string | null;
    resolvedLocation: Record<string, unknown> | null;
    pickupPlan: Record<string, unknown> | null;
    operationalStatus: string;
    expiresAt: string | null;
  }): Promise<ConversationalLocationTaskState | null>;
  invalidateProposalsForTask?(
    voiceSessionId: string,
    taskRef: string,
  ): Promise<void>;
}

export type ResolveLocationToolInput =
  | {
      mode: "search";
      task_ref?: string | undefined;
      field: VoiceLocationField;
      description: string;
      clues?: VoiceLocationClues | undefined;
    }
  | {
      mode: "refine";
      field: VoiceLocationField;
      location_task_ref: string;
      expected_resolution_version: number;
      description: string;
      clue_updates: VoiceLocationClueUpdate[];
      reject_candidate_refs?: string[] | undefined;
    }
  | {
      mode: "select";
      field: VoiceLocationField;
      location_task_ref: string;
      expected_resolution_version: number;
      candidate_ref: string;
      pickup_point_ref?: string | undefined;
    };

export interface ResolveLocationToolOutput {
  outcome: "ok" | "needs_input" | "rejected" | "unavailable";
  errorCode?:
    | "LOCATION_AMBIGUOUS"
    | "PICKUP_NOT_SERVICEABLE"
    | "ORDER_VERSION_CHANGED"
    | "RESOURCE_NOT_ACCESSIBLE";
  data: Record<string, unknown>;
}

function cluesToRecords(
  clues: VoiceLocationClues | undefined,
): Array<{ clue_ref: string; field: string; value: unknown }> {
  if (!clues) return [];
  const entries: Array<{ clue_ref: string; field: string; value: unknown }> =
    [];
  for (const [field, value] of Object.entries(clues)) {
    if (value !== undefined) {
      entries.push({
        clue_ref: `clue_${field}_${randomUUID().slice(0, 8)}`,
        field,
        value,
      });
    }
  }
  return entries;
}

const RELATION_QUERY_CUES: Record<string, string> = {
  near: "附近",
  beside: "旁邊",
  opposite: "對面",
  behind: "後面",
  at_entrance: "門口",
};

function buildSearchQueryFromClues(
  description: string,
  clues: Array<{ clue_ref: string; field: string; value: unknown }>,
): string {
  const parts: string[] = [];
  const byField = new Map(clues.map((c) => [c.field, c.value]));
  const locality = byField.get("locality");
  const roads = byField.get("road_names");
  const landmark = byField.get("landmark");
  const relation = byField.get("relation");
  const entrance = byField.get("entrance_description");
  const mobility = byField.get("mobility_constraints");
  if (typeof locality === "string" && locality.trim())
    parts.push(locality.trim());
  if (Array.isArray(roads) && roads.length > 0) {
    parts.push(roads.map((r) => String(r)).join(" "));
  }
  if (typeof landmark === "string" && landmark.trim())
    parts.push(landmark.trim());
  if (typeof relation === "string" && RELATION_QUERY_CUES[relation]) {
    parts.push(RELATION_QUERY_CUES[relation]);
  }
  if (typeof entrance === "string" && entrance.trim())
    parts.push(entrance.trim());
  if (Array.isArray(mobility) && mobility.length > 0) {
    const joinedMobility = mobility
      .map((item) => String(item).trim())
      .filter(Boolean)
      .join(" ");
    if (joinedMobility) parts.push(joinedMobility);
  }
  const trimmedDesc = description.trim();
  if (parts.length === 0) return trimmedDesc;
  const joined = parts.join(" ");
  if (trimmedDesc && !joined.includes(trimmedDesc)) {
    return `${joined} ${trimmedDesc}`;
  }
  return joined;
}

function deriveCluePickupHints(
  clues: Array<{ clue_ref: string; field: string; value: unknown }>,
  baseHints?: readonly string[],
): string[] {
  const hints: string[] = [...(baseHints ?? [])];
  for (const clue of clues) {
    if (
      clue.field === "entrance_description" &&
      typeof clue.value === "string" &&
      clue.value.trim()
    ) {
      hints.push(clue.value.trim());
    } else if (clue.field === "relation" && typeof clue.value === "string") {
      const localized = RELATION_QUERY_CUES[clue.value];
      if (localized) hints.push(localized);
    }
  }
  return hints;
}

function inferLocationKind(candidate: GeocodeCandidate): string {
  const types = Array.isArray(candidate.metadata?.types)
    ? candidate.metadata.types.map((t) => String(t))
    : [];
  if (candidate.metadata?.pickupZoneId || types.includes("pickup_zone")) {
    return "pickup_zone";
  }
  if (typeof candidate.metadata?.entranceId === "string") return "entrance";
  if (types.includes("intersection")) return "intersection";
  if (
    types.some((t) =>
      [
        "point_of_interest",
        "hospital",
        "restaurant",
        "store",
        "transit_station",
      ].includes(t),
    )
  ) {
    return "poi";
  }
  return "street_address";
}

function computeDiscriminatingQuestions(
  candidates: Array<Record<string, unknown>>,
): string[] {
  if (candidates.length <= 1) return [];
  const regions = new Set(
    candidates.map((c) => String(c.region ?? "")).filter(Boolean),
  );
  if (regions.size > 1) {
    return [
      `請問是在 ${[...regions].slice(0, 3).join("、")} 哪一區或哪一段路附近呢？`,
    ];
  }
  const features = candidates.flatMap((c) =>
    Array.isArray(c.verified_features)
      ? c.verified_features.map((f) => String(f))
      : [],
  );
  if (features.length > 0) {
    return [`請問您靠近哪一個位置特徵（${features.slice(0, 2).join("、")}）？`];
  }
  return [
    `找到多筆相近地點（${candidates.map((c) => String(c.label ?? "")).join("／")}），請問是哪一間或哪一側？`,
  ];
}

/** Selection references are resolved again by GeoService, never model coordinates. */
@Injectable()
export class VoiceLocationService {
  constructor(private readonly geo: GeoService) {}

  async resolve(
    selection: VoiceLocationSelection,
  ): Promise<VoiceResolvedLocation> {
    const health = this.geo.health();
    if (
      health.status !== "healthy" ||
      health.failClosed ||
      health.mode !== "external"
    )
      throw new ApiRequestError(
        409,
        "VOICE_ADDRESS_PROVIDER_UNAVAILABLE",
        "Live address truth is unavailable.",
      );
    const result = await this.geo.search({
      q: selection.rawText,
      limit: 3,
      surface: "callcenter",
    });
    const matches = result.candidates.filter(
      (candidate) => candidate.candidateId === selection.candidateId,
    );
    if (result.degraded || matches.length !== 1)
      throw new ApiRequestError(
        409,
        "VOICE_ADDRESS_SELECTION_REQUIRED",
        "Select a current address candidate.",
      );
    const candidate = matches[0]!;
    const entranceId =
      typeof candidate.metadata?.entranceId === "string"
        ? candidate.metadata.entranceId
        : null;
    if (
      (candidate.metadata?.requiresEntranceSelection === true ||
        (Array.isArray(candidate.metadata?.types) &&
          candidate.metadata.types.some((type) =>
            ["hospital", "university", "airport"].includes(String(type)),
          )) ||
        candidate.metadata?.campusId ||
        entranceId ||
        selection.entranceId) &&
      (!entranceId || entranceId !== selection.entranceId)
    )
      throw new ApiRequestError(
        409,
        "VOICE_ENTRANCE_SELECTION_REQUIRED",
        "Select the provider's pickup entrance.",
      );
    if (!candidate.placeId && !candidate.providerCandidateId)
      throw new ApiRequestError(
        409,
        "VOICE_ADDRESS_TRUTH_REQUIRED",
        "Provider place identity is required.",
      );
    const resolved = await this.geo.resolve({
      candidateId: candidate.candidateId,
      placeId: candidate.placeId ?? null,
      providerCandidateId: candidate.providerCandidateId ?? null,
      addressText: candidate.address,
      surface: "callcenter",
    });
    if (
      !isValidGeoPoint(resolved.address) ||
      resolved.address.coordinateSource !== "provider_candidate" ||
      resolved.address.geocodeConfidence !== "exact" ||
      !resolved.address.normalizedAddress ||
      resolved.provider !== candidate.provider ||
      (candidate.placeId && resolved.address.placeId !== candidate.placeId)
    )
      throw new ApiRequestError(
        409,
        "VOICE_ADDRESS_TRUTH_REQUIRED",
        "An exact provider-resolved address is required.",
      );
    const resolvedMs = Date.parse(resolved.resolvedAt);
    if (
      !Number.isFinite(resolvedMs) ||
      resolvedMs > Date.now() ||
      Date.now() - resolvedMs >= 120_000
    )
      throw new ApiRequestError(
        409,
        "VOICE_ADDRESS_EXPIRED",
        "Address resolution expired.",
      );
    return {
      rawText: selection.rawText,
      selectedCandidateId: candidate.candidateId,
      entranceId,
      address: structuredClone(resolved.address),
      resolutionVersion: `${resolved.provider}:${resolved.resolvedAt}`,
      validUntil: new Date(resolvedMs + 120_000).toISOString(),
    };
  }

  /**
   * Conversational location resolution across `search`, `refine`, and `select`
   * modes (Doc 4 §4). Enforces CAS `expected_resolution_version`, typed clue
   * replacement/removal, cross-task/cross-field isolation, and product-
   * differentiated pickup eligibility.
   */
  async executeConversationalResolve(params: {
    voiceSessionId: string;
    input: ResolveLocationToolInput;
    store: ConversationalLocationStore;
    productKind?: "ordinary_taxi" | "autonomous";
    approvedAutonomousZoneIds?: readonly string[];
    pickupHints?: readonly string[];
  }): Promise<ResolveLocationToolOutput> {
    const health = this.geo.health();
    if (
      health.status !== "healthy" ||
      health.failClosed ||
      health.mode !== "external"
    ) {
      return {
        outcome: "unavailable",
        data: {
          reason: "Live geo provider is unavailable.",
          operational_status: "unknown",
        },
      };
    }

    const productKind = params.productKind ?? "ordinary_taxi";
    const { input, store, voiceSessionId } = params;

    if (input.mode === "search") {
      const taskRef = input.task_ref ?? `task_${randomUUID().slice(0, 12)}`;
      const locationTaskRef = `loc_${input.field}_${randomUUID().slice(0, 12)}`;
      const clues = cluesToRecords(input.clues);
      const queryText = buildSearchQueryFromClues(input.description, clues);
      const searchResult = await this.geo.search({
        q: queryText,
        limit: 5,
        surface: "callcenter",
      });

      const candidates = this.normalizeCandidates(
        searchResult.candidates,
        deriveCluePickupHints(clues, params.pickupHints),
      );
      const expiresAt = new Date(Date.now() + 120_000).toISOString();
      const resolutionState: VoiceLocationResolutionState =
        candidates.length === 0
          ? "collecting_clues"
          : candidates.length === 1
            ? "candidates"
            : "selection_required";
      const saved = await store.upsertLocationTask({
        locationTaskRef,
        voiceSessionId,
        taskRef,
        field: input.field,
        resolutionState,
        currentClues: clues,
        rejectedCandidateRefs: [],
        candidates,
        selectedCandidateRef: null,
        locationRef: null,
        locationKind: null,
        resolvedLocation: null,
        pickupPlan: null,
        operationalStatus: "not_checked",
        expiresAt,
      });
      const state = saved!;
      return {
        outcome: "needs_input",
        data: {
          task_ref: state.taskRef,
          location_task_ref: state.locationTaskRef,
          field: state.field,
          resolution_version: state.resolutionVersion,
          current_clues: state.currentClues,
          resolution_state: state.resolutionState,
          candidates: state.candidates.map(toPublicCandidate),
          discriminating_questions:
            candidates.length === 0
              ? ["請問是在哪個行政區或靠近哪兩條路／地標呢？"]
              : computeDiscriminatingQuestions(state.candidates),
          operational_status: state.operationalStatus,
          unresolved_constraints:
            candidates.length === 0
              ? ["locality_or_landmark"]
              : ["landmark_selection", "pickup_point_selection"],
          expires_at: state.expiresAt,
        },
      };
    }

    const existing = await store.findLocationTaskByRef(input.location_task_ref);
    if (
      !existing ||
      existing.voiceSessionId !== voiceSessionId ||
      existing.field !== input.field
    ) {
      return {
        outcome: "rejected",
        errorCode: "RESOURCE_NOT_ACCESSIBLE",
        data: {
          reason:
            "Location task reference is missing or bound to a different task/field.",
        },
      };
    }

    if (existing.resolutionVersion !== input.expected_resolution_version) {
      return {
        outcome: "rejected",
        errorCode: "ORDER_VERSION_CHANGED",
        data: {
          task_ref: existing.taskRef,
          location_task_ref: existing.locationTaskRef,
          field: existing.field,
          resolution_version: existing.resolutionVersion,
          current_clues: existing.currentClues,
          resolution_state: existing.resolutionState,
          candidates: existing.candidates.map(toPublicCandidate),
        },
      };
    }

    if (input.mode === "refine") {
      let nextClues = [...existing.currentClues];
      for (const update of input.clue_updates) {
        if (update.op === "remove") {
          nextClues = nextClues.filter((c) => c.clue_ref !== update.clue_ref);
        } else {
          nextClues = nextClues.filter((c) => c.field !== update.field);
          nextClues.push({
            clue_ref: `clue_${update.field}_${randomUUID().slice(0, 8)}`,
            field: update.field,
            value: update.value,
          });
        }
      }
      const rejected = new Set([
        ...existing.rejectedCandidateRefs,
        ...(input.reject_candidate_refs ?? []),
      ]);
      const rejectedPlaceKeys = new Set(
        existing.rejectedCandidateRefs
          .filter((entry) => entry.startsWith("place:"))
          .map((entry) => entry.slice("place:".length)),
      );
      for (const candidate of existing.candidates) {
        if (rejected.has(String(candidate.candidate_ref))) {
          const placeKey = String(
            candidate.placeId ??
              candidate.providerCandidateId ??
              candidate.candidateId ??
              "",
          );
          if (placeKey) {
            rejectedPlaceKeys.add(placeKey);
            rejected.add(`place:${placeKey}`);
          }
        }
      }
      const queryText = buildSearchQueryFromClues(input.description, nextClues);
      const searchResult = await this.geo.search({
        q: queryText,
        limit: 5,
        surface: "callcenter",
      });
      const filteredRaw = searchResult.candidates.filter((c) => {
        const key = c.placeId ?? c.providerCandidateId ?? c.candidateId;
        return !rejectedPlaceKeys.has(key);
      });
      const candidates = this.normalizeCandidates(
        filteredRaw,
        deriveCluePickupHints(nextClues, params.pickupHints),
      );
      const expiresAt = new Date(Date.now() + 120_000).toISOString();
      const resolutionState: VoiceLocationResolutionState =
        candidates.length === 0
          ? "collecting_clues"
          : candidates.length === 1
            ? "candidates"
            : "selection_required";

      const updated = await store.upsertLocationTask({
        locationTaskRef: existing.locationTaskRef,
        voiceSessionId,
        taskRef: existing.taskRef,
        field: existing.field,
        expectedVersion: existing.resolutionVersion,
        resolutionState,
        currentClues: nextClues,
        rejectedCandidateRefs: [...rejected],
        candidates,
        selectedCandidateRef: null,
        locationRef: null,
        locationKind: null,
        resolvedLocation: null,
        pickupPlan: null,
        operationalStatus: "not_checked",
        expiresAt,
      });
      if (!updated) {
        return {
          outcome: "rejected",
          errorCode: "ORDER_VERSION_CHANGED",
          data: {
            location_task_ref: existing.locationTaskRef,
            reason: "Location task changed concurrently.",
          },
        };
      }
      if (store.invalidateProposalsForTask) {
        await store.invalidateProposalsForTask(
          voiceSessionId,
          existing.taskRef,
        );
      }
      return {
        outcome: "needs_input",
        data: {
          task_ref: updated.taskRef,
          location_task_ref: updated.locationTaskRef,
          field: updated.field,
          resolution_version: updated.resolutionVersion,
          current_clues: updated.currentClues,
          resolution_state: updated.resolutionState,
          candidates: updated.candidates.map(toPublicCandidate),
          discriminating_questions:
            candidates.length === 0
              ? ["目前找不到符合的地點，請問附近有什麼明顯店家或路口名稱嗎？"]
              : computeDiscriminatingQuestions(updated.candidates),
          operational_status: updated.operationalStatus,
          unresolved_constraints:
            candidates.length === 0
              ? ["landmark_or_road"]
              : ["landmark_selection"],
          expires_at: updated.expiresAt,
        },
      };
    }

    // mode === "select"
    const candidate = existing.candidates.find(
      (c) => String(c.candidate_ref) === input.candidate_ref,
    );
    if (!candidate) {
      return {
        outcome: "rejected",
        errorCode: "RESOURCE_NOT_ACCESSIBLE",
        data: {
          location_task_ref: existing.locationTaskRef,
          reason: "Candidate ref does not belong to this location task.",
        },
      };
    }

    const pickupOptions = Array.isArray(candidate.pickup_point_options)
      ? (candidate.pickup_point_options as Array<Record<string, unknown>>)
      : [];
    if (pickupOptions.length > 1 && !input.pickup_point_ref) {
      return {
        outcome: "needs_input",
        errorCode: "LOCATION_AMBIGUOUS",
        data: {
          task_ref: existing.taskRef,
          location_task_ref: existing.locationTaskRef,
          field: existing.field,
          resolution_version: existing.resolutionVersion,
          resolution_state: "selection_required",
          pickup_point_options: pickupOptions,
          discriminating_questions: [
            `請問要在哪一個入口或接送點（${pickupOptions.map((o) => String(o.label ?? o.pickup_point_ref)).join("／")}）？`,
          ],
          operational_status: "needs_input",
          unresolved_constraints: ["pickup_point_selection"],
        },
      };
    }

    const selectedPickupOption = input.pickup_point_ref
      ? pickupOptions.find(
          (o) => String(o.pickup_point_ref) === input.pickup_point_ref,
        )
      : pickupOptions[0];
    if (input.pickup_point_ref && !selectedPickupOption) {
      return {
        outcome: "rejected",
        errorCode: "RESOURCE_NOT_ACCESSIBLE",
        data: {
          location_task_ref: existing.locationTaskRef,
          reason: "Selected pickup_point_ref is not part of this candidate.",
        },
      };
    }

    const resolved = await this.geo.resolve({
      candidateId: String(
        candidate.providerCandidateId ?? candidate.candidateId,
      ),
      placeId: candidate.placeId ? String(candidate.placeId) : null,
      providerCandidateId: candidate.providerCandidateId
        ? String(candidate.providerCandidateId)
        : null,
      addressText: String(candidate.address ?? candidate.label),
      surface: "callcenter",
    });
    if (
      !isValidGeoPoint(resolved.address) ||
      resolved.address.coordinateSource !== "provider_candidate" ||
      !resolved.address.normalizedAddress
    ) {
      return {
        outcome: "rejected",
        errorCode: "LOCATION_AMBIGUOUS",
        data: {
          location_task_ref: existing.locationTaskRef,
          reason: "Provider could not verify coordinates for this candidate.",
        },
      };
    }

    // Product-differentiated operational pickup validation:
    // - Ordinary taxi: serviceable when provider-resolved road/POI is valid,
    //   curbside stopping is not prohibited, and any caller-stated relative
    //   position / mobility constraints are verified (otherwise needs_input).
    // - Autonomous: strictly requires an approved autonomous zone / pickup point.
    const clueByField = new Map(
      existing.currentClues.map((c) => [c.field, c.value]),
    );
    const relation = clueByField.get("relation");
    const entranceDescription = clueByField.get("entrance_description");
    const mobilityConstraints = clueByField.get("mobility_constraints");
    const unresolvedConstraints: string[] = [];

    let operationalStatus: VoiceLocationOperationalStatus = "eligible";
    let resolutionState: VoiceLocationResolutionState =
      "operationally_validated";
    if (productKind === "autonomous") {
      const zoneId =
        typeof candidate.pickupZoneId === "string"
          ? candidate.pickupZoneId
          : typeof selectedPickupOption?.pickup_zone_id === "string"
            ? String(selectedPickupOption.pickup_zone_id)
            : null;
      const allowed =
        zoneId !== null &&
        (params.approvedAutonomousZoneIds?.includes(zoneId) ?? false);
      if (!allowed) {
        operationalStatus = "ineligible";
        resolutionState = "resolved";
        unresolvedConstraints.push("autonomous_approved_pickup_zone_required");
      }
    }

    if (candidate.curbsideStopAllowed === false) {
      operationalStatus = "ineligible";
      resolutionState = "resolved";
      unresolvedConstraints.push("curbside_stopping_prohibited");
    }

    if (operationalStatus !== "ineligible") {
      if (
        typeof relation === "string" &&
        ["beside", "opposite", "behind", "near"].includes(relation)
      ) {
        const verifiedRelations = Array.isArray(candidate.verifiedRelations)
          ? candidate.verifiedRelations.map((r) => String(r))
          : [];
        const verifiedFeatures = Array.isArray(candidate.verified_features)
          ? candidate.verified_features.map((f) => String(f))
          : [];
        const relationConfirmed =
          selectedPickupOption?.relation === relation ||
          verifiedRelations.includes(relation) ||
          (typeof entranceDescription === "string" &&
            entranceDescription.trim().length > 0 &&
            verifiedFeatures.some((f) => f.includes(entranceDescription)));
        if (!relationConfirmed) {
          unresolvedConstraints.push(`relative_position_${relation}_unverified`);
        }
      }

      if (
        Array.isArray(mobilityConstraints) &&
        mobilityConstraints.length > 0
      ) {
        const accessibleConfirmed =
          selectedPickupOption?.accessible === true ||
          candidate.accessiblePickup === true;
        if (!accessibleConfirmed) {
          unresolvedConstraints.push("mobility_access_unverified");
        }
      }

      if (unresolvedConstraints.length > 0) {
        operationalStatus = "needs_input";
        resolutionState = "resolved";
      }
    }

    const locationRef = `locref_${randomUUID().slice(0, 12)}`;
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const resolvedLocationPayload: Record<string, unknown> = {
      locationRef,
      rawText: String(candidate.rawQuery ?? candidate.label),
      selectedCandidateId: String(candidate.candidateId),
      placeId: resolved.address.placeId ?? candidate.placeId ?? null,
      entranceId:
        typeof selectedPickupOption?.entrance_id === "string"
          ? selectedPickupOption.entrance_id
          : (candidate.entranceId ?? null),
      address: resolved.address,
      resolutionVersion: `${resolved.provider}:${resolved.resolvedAt}`,
      validUntil: expiresAt,
    };
    const pickupPlan = {
      productKind,
      pickupPointRef: selectedPickupOption?.pickup_point_ref ?? null,
      operationalStatus,
      relation: typeof relation === "string" ? relation : null,
      entranceDescription:
        typeof entranceDescription === "string" ? entranceDescription : null,
      mobilityConstraints: Array.isArray(mobilityConstraints)
        ? mobilityConstraints
        : [],
      unresolvedConstraints,
      verifiedAt: new Date().toISOString(),
    };

    const updated = await store.upsertLocationTask({
      locationTaskRef: existing.locationTaskRef,
      voiceSessionId,
      taskRef: existing.taskRef,
      field: existing.field,
      expectedVersion: existing.resolutionVersion,
      resolutionState,
      currentClues: existing.currentClues,
      rejectedCandidateRefs: existing.rejectedCandidateRefs,
      candidates: existing.candidates,
      selectedCandidateRef: input.candidate_ref,
      locationRef,
      locationKind: String(candidate.location_kind ?? "street_address"),
      resolvedLocation: resolvedLocationPayload,
      pickupPlan,
      operationalStatus,
      expiresAt,
    });
    if (!updated) {
      return {
        outcome: "rejected",
        errorCode: "ORDER_VERSION_CHANGED",
        data: {
          location_task_ref: existing.locationTaskRef,
          reason: "Location task changed concurrently.",
        },
      };
    }

    if (operationalStatus === "ineligible") {
      return {
        outcome: "rejected",
        errorCode: "PICKUP_NOT_SERVICEABLE",
        data: {
          task_ref: updated.taskRef,
          location_task_ref: updated.locationTaskRef,
          field: updated.field,
          resolution_version: updated.resolutionVersion,
          resolution_state: updated.resolutionState,
          location_ref: updated.locationRef,
          location_kind: updated.locationKind,
          operational_status: updated.operationalStatus,
          unresolved_constraints: unresolvedConstraints,
          expires_at: updated.expiresAt,
        },
      };
    }

    if (operationalStatus === "needs_input") {
      return {
        outcome: "needs_input",
        data: {
          task_ref: updated.taskRef,
          location_task_ref: updated.locationTaskRef,
          field: updated.field,
          resolution_version: updated.resolutionVersion,
          resolution_state: updated.resolutionState,
          location_ref: updated.locationRef,
          location_kind: updated.locationKind,
          pickup_point_options: pickupOptions,
          operational_status: updated.operationalStatus,
          unresolved_constraints: unresolvedConstraints,
          discriminating_questions: [
            "已找到地標位置，請再確認實際要上車的路口側別／相對位置及無障礙可停靠點。",
          ],
          expires_at: updated.expiresAt,
        },
      };
    }

    return {
      outcome: "ok",
      data: {
        task_ref: updated.taskRef,
        location_task_ref: updated.locationTaskRef,
        field: updated.field,
        resolution_version: updated.resolutionVersion,
        current_clues: updated.currentClues,
        resolution_state: updated.resolutionState,
        location_ref: updated.locationRef,
        location_kind: updated.locationKind,
        pickup_point_options: pickupOptions,
        operational_status: updated.operationalStatus,
        unresolved_constraints: [],
        expires_at: updated.expiresAt,
      },
    };
  }

  private normalizeCandidates(
    rawCandidates: readonly GeocodeCandidate[],
    pickupHints?: readonly string[],
  ): Array<Record<string, unknown>> {
    const hints = pickupHints ?? [];
    const sorted = [...rawCandidates].sort((a, b) => {
      const aHint = hints.some(
        (h) => a.address.includes(h) || a.displayName.includes(h),
      );
      const bHint = hints.some(
        (h) => b.address.includes(h) || b.displayName.includes(h),
      );
      return Number(bHint) - Number(aHint);
    });
    return sorted.slice(0, 3).map((candidate) => {
      const candidateRef = `cand_${randomUUID().slice(0, 10)}`;
      const entranceId =
        typeof candidate.metadata?.entranceId === "string"
          ? candidate.metadata.entranceId
          : null;
      const pickupPointOptions = Array.isArray(
        candidate.metadata?.pickupPointOptions,
      )
        ? candidate.metadata.pickupPointOptions
        : entranceId
          ? [
              {
                pickup_point_ref: `pp_${entranceId}`,
                entrance_id: entranceId,
                label: entranceId,
              },
            ]
          : [];
      const verifiedFeatures = Array.isArray(
        candidate.metadata?.verifiedFeatures,
      )
        ? candidate.metadata.verifiedFeatures.map((f) => String(f))
        : [];
      return {
        candidate_ref: candidateRef,
        candidateId: candidate.candidateId,
        providerCandidateId: candidate.providerCandidateId ?? null,
        placeId: candidate.placeId ?? null,
        provider: candidate.provider,
        label: candidate.displayName || candidate.address,
        address: candidate.address,
        region: candidate.district ?? candidate.locality ?? candidate.address,
        location_kind: inferLocationKind(candidate),
        entranceId,
        pickupZoneId:
          typeof candidate.metadata?.pickupZoneId === "string"
            ? candidate.metadata.pickupZoneId
            : null,
        accessiblePickup:
          typeof candidate.metadata?.accessiblePickup === "boolean"
            ? candidate.metadata.accessiblePickup
            : null,
        curbsideStopAllowed:
          typeof candidate.metadata?.curbsideStopAllowed === "boolean"
            ? candidate.metadata.curbsideStopAllowed
            : null,
        verifiedRelations: Array.isArray(candidate.metadata?.verifiedRelations)
          ? candidate.metadata.verifiedRelations.map((r) => String(r))
          : [],
        verified_features: verifiedFeatures,
        pickup_point_options: pickupPointOptions,
      };
    });
  }
}

function toPublicCandidate(
  c: Record<string, unknown>,
): Record<string, unknown> {
  return {
    candidate_ref: c.candidate_ref,
    label: c.label,
    region: c.region,
    location_kind: c.location_kind,
    ...(Array.isArray(c.verified_features) && c.verified_features.length > 0
      ? { verified_features: c.verified_features }
      : {}),
    ...(Array.isArray(c.pickup_point_options) &&
    c.pickup_point_options.length > 0
      ? { pickup_point_options: c.pickup_point_options }
      : {}),
  };
}

export interface CreateVoiceConversationalGeoPortOptions {
  readonly locationService: VoiceLocationService;
  readonly store: ConversationalLocationStore & {
    findVerifiedLocationSnapshot?: (
      voiceSessionId: string,
      locationRef: string,
    ) => Promise<VoiceLocationTaskSnapshot | null>;
  };
  readonly resolveProductPolicy?: (ctx: VoiceVerifiedExecutionContext) => {
    productKind: "ordinary_taxi" | "autonomous";
    approvedAutonomousZoneIds?: readonly string[];
    pickupHints?: readonly string[];
  };
}

export function createVoiceConversationalGeoPort(
  options: CreateVoiceConversationalGeoPortOptions,
): VoiceConversationalGeoPort {
  return {
    async resolveLocation(args, ctx) {
      const policy = options.resolveProductPolicy?.(ctx);
      const result = await options.locationService.executeConversationalResolve(
        {
          voiceSessionId: ctx.trusted.voiceSessionId,
          input: args,
          store: options.store,
          productKind: policy?.productKind ?? "ordinary_taxi",
          ...(policy?.approvedAutonomousZoneIds
            ? { approvedAutonomousZoneIds: policy.approvedAutonomousZoneIds }
            : {}),
          ...(policy?.pickupHints ? { pickupHints: policy.pickupHints } : {}),
        },
      );
      return {
        tool: "resolve_location",
        outcome: result.outcome,
        ...(result.errorCode ? { error_code: result.errorCode } : {}),
        data: result.data,
        correlation_ref: `geo_${ctx.trusted.executionRef}`,
      };
    },

    async getVerifiedLocationSnapshot(voiceSessionId, locationRef) {
      if (!options.store.findVerifiedLocationSnapshot) {
        return null;
      }
      return options.store.findVerifiedLocationSnapshot(
        voiceSessionId,
        locationRef,
      );
    },
  };
}
