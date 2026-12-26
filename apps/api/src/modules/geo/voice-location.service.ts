import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import {
  isValidGeoPoint,
  type GeocodeCandidate,
  type VoiceAgentToolName,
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
import { GeoCallScope, withGeoCallScope } from "./geo.provider";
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
  /** Saves what the caller turned down before the provider is asked, so that
   * an outage or a cancelled turn cannot lose it. The same version check and
   * advance as upsertLocationTask. An upsertLocationTask that expects the
   * returned version finishes this edit and does not advance it again: callers
   * follow an edit by one version step. A store without this method keeps a
   * rejection only together with a search result. */
  recordRejection?(
    input: Parameters<ConversationalLocationStore["upsertLocationTask"]>[0],
  ): Promise<ConversationalLocationTaskState | null>;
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
  /** Set only when search/refine returned at least one candidate, so the
   * model's visible next step is to call resolve_location again with
   * mode=select. Omitted (never implying select) when there are zero
   * candidates to select from. */
  suggestedNextActions?: readonly VoiceAgentToolName[];
}

/** How a rejected place is recorded. refine leaves these out of its results. */
export const REJECTED_PLACE = "place:";

export function locationPlaceKey(candidate: Record<string, unknown>): string {
  return String(
    candidate.placeId ??
      candidate.providerCandidateId ??
      candidate.candidateId ??
      "",
  );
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

const VERIFIABLE_RELATIONS = new Set(Object.keys(RELATION_QUERY_CUES));

/** One passenger note as the caller hears it. `must` is the part that has to
 * be read however little time is left: a mobility need, every clause with a
 * road, number or district that the selected address does not contain, and
 * every negation when the caller names a place, even the selected one. */
export interface SpokenNote {
  text: string;
  must: string;
}

/** What a confirmation says about one stop. The driver reads the unshortened
 * text in `address.address` instead. */
export interface SpokenStop {
  address: string;
  notes: SpokenNote[];
}

const NUMERAL = "零一二三四五六七八九";
const NUMERAL_RUN = /[零〇一二兩三四五六七八九十百千]+/gu;
const NUMERAL_CHARS = "\\d零〇一二兩三四五六七八九十百千";
/** A road, a numbered part of an address, or a district. Not 馬路, 大樓, 超市
 * or 社區. */
const ADDRESS_PART = `(?:大道|(?<![馬鐵網])路|街|[${NUMERAL_CHARS}][段巷弄號樓](?:之[${NUMERAL_CHARS}]+)?|(?<![超夜菜都城市社園特])[市縣區鄉鎮])`;
const ADDRESS_UNIT = new RegExp(ADDRESS_PART, "u");
const NUMBER_FOLLOWS = new RegExp(`^之?[${NUMERAL_CHARS}]`, "u");
/** Loose on purpose: a false match reads more of the caller's words, or asks
 * for shorter ones. A missed one could hide what the caller rejects. */
const NEGATION = /[不別勿沒非錯]|無法|禁止|避[開免]|除了/u;

function arabic(run: string) {
  const text = run.replace(/〇/g, "零").replace(/兩/g, "二");
  if (!/[十百千]/.test(text))
    return [...text].map((c) => NUMERAL.indexOf(c)).join("");
  let total = 0;
  let digit = 0;
  for (const c of text) {
    const unit = { 十: 10, 百: 100, 千: 1000 }[c];
    if (unit) total += (digit || 1) * unit;
    digit = unit ? 0 : NUMERAL.indexOf(c);
  }
  return String(total + digit);
}

/** Spelling the provider and the caller do not share: width, 臺/台, Chinese
 * numerals, 100號之1/100-1號, spacing and punctuation. */
function comparable(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/臺/g, "台")
    .replace(NUMERAL_RUN, arabic)
    .replace(/號之(\d+)/g, "-$1號")
    .replace(/(\d)之(\d)/g, "$1-$2")
    .replace(/(\d)f(?![a-z])/g, "$1樓")
    .replace(/[^\p{L}\p{N}-]/gu, "");
}

/** Whether `part` repeats something `whole` already says. Both must be
 * comparable(). 中山路 is not in 新中山路 and 10號 is not in 100號, but the
 * caller may leave out 市 or 區. */
function covers(whole: string, part: string) {
  if (!part) return true;
  for (let start = 0; start < whole.length; start++) {
    const before = whole[start - 1] ?? "";
    if (
      /\d/.test(part[0]!)
        ? /[\d-]/.test(before)
        : /[路街道]/u.test(part) && /[^市縣區鄉鎮里村鄰]/u.test(before)
    )
      continue;
    let at = start;
    const matched = [...part].every((c) => {
      if (
        at > start &&
        whole[at] !== c &&
        /[市縣區鄉鎮里村]/u.test(whole[at] ?? "")
      )
        at++;
      return whole[at++] === c;
    });
    if (matched && !(/\d$/.test(part) && /[\d-]/.test(whole[at] ?? "")))
      return true;
  }
  return false;
}

/** The part of a passenger's words that the address does not already say. The
 * address is read right before it, so a repeated lead-in can go. A clause with
 * a negation stays whole, because the place in it may be what the caller
 * rejects: 「中山路人太多不要停」, 「不要停在中正路、中山路」. */
function newInformation(address: string, words: string) {
  return words
    .split(NEGATION.test(words) ? /[，,。；;\n]+/u : /[、，,。；;\n]+/u)
    .map((clause) => {
      const text = clause.trim();
      if (covers(address, comparable(text))) return "";
      if (NEGATION.test(text)) return text;
      for (let end = text.length - 1; end > 1; end--) {
        const lead = text.slice(0, end);
        const rest = text.slice(end).trimStart();
        if (
          !/[路街道段巷弄號樓]$/u.test(lead) ||
          // 中山路口, 中山路200號, 100號之5 and 3號出口 are other places.
          /^(?:[口邊段出入]|門(?![口前])|月台|航廈|館|櫃)/u.test(rest) ||
          (NUMBER_FOLLOWS.test(rest) &&
            !(/號$/u.test(lead) && rest[0] !== "之")) ||
          !covers(address, comparable(lead))
        )
          continue;
        return rest.replace(/^(?:(?:上|這邊|那邊|這裡|那裡)(?=的|$))?的?/u, "");
      }
      return text;
    })
    .filter(Boolean)
    .join("，");
}

function spokenNotes(
  address: string,
  notes: {
    relation: string | null;
    entrance: string;
    landmark: string;
    roads: string[];
    needs: string[];
  },
): SpokenNote[] {
  const said = comparable(address);
  const newRoads = notes.roads.filter(
    (road) =>
      !(ADDRESS_UNIT.test(road) ? [""] : ["路", "街", "大道"]).some((unit) =>
        covers(said, comparable(road + unit)),
      ),
  );
  // Two roads name a crossing. Reading only the one that the address lacks
  // would sound like a different road instead, so they are read together.
  const road = newRoads.length ? `道路：${notes.roads.join("／")}` : "";
  const entrance = newInformation(said, notes.entrance);
  const landmark = newInformation(said, notes.landmark);
  // Whole clauses only. Part of 「不要停在全家門口那邊的中正路」 says the
  // opposite, and so does another place without the 「不要停」 next to it. A
  // place counts even when it repeats the address: the caller rejects that one.
  const namesPlace =
    notes.roads.length > 0 ||
    ADDRESS_UNIT.test(`${notes.entrance}，${notes.landmark}`);
  const words = (label: string, text: string) => ({
    text: text && label + text,
    must: text
      .split("，")
      .filter(
        (clause) =>
          ADDRESS_UNIT.test(clause) || (namesPlace && NEGATION.test(clause)),
      )
      .join("，"),
  });
  const list = [
    { text: notes.relation ?? "", must: "" },
    words("", entrance),
    words("地標：", landmark),
    { text: road, must: road },
    ...[...new Set(notes.needs)].map((need) => ({ text: need, must: need })),
  ].filter((note) => note.text);
  // A road named again inside another note is heard there.
  return list.filter(
    (note) =>
      note.text !== road ||
      !newRoads.every((name) =>
        list.some(
          (other) =>
            other !== note && covers(comparable(other.must), comparable(name)),
        ),
      ),
  );
}

function buildUnresolvedConstraintQuestions(
  unresolvedConstraints: readonly string[],
): string[] {
  const questions: string[] = [];
  const hasEntranceGap = unresolvedConstraints.some(
    (c) =>
      c === "relative_position_at_entrance_unverified" ||
      c === "entrance_selection_required" ||
      c === "entrance_description_unverified" ||
      c === "poi_pickup_point_unverified",
  );
  const hasRelativeGap = unresolvedConstraints.some(
    (c) =>
      c.startsWith("relative_position_") &&
      c !== "relative_position_at_entrance_unverified",
  );
  const hasMobilityGap = unresolvedConstraints.includes(
    "mobility_access_unverified",
  );
  if (hasEntranceGap) {
    questions.push(
      "已找到地標位置，請再確認實際會合的入口名稱或可停靠的路邊接送點。",
    );
  }
  if (hasRelativeGap) {
    questions.push("已找到地標位置，請再確認實際要上車的路口側別或相對位置。");
  }
  if (hasMobilityGap) {
    questions.push(
      "請再確認此處是否方便無障礙上下車，或是否需要改選附近已核實的無障礙接送點。",
    );
  }
  if (questions.length === 0) {
    questions.push("已找到地標位置，請再確認實際可停靠的上車點細節。");
  }
  return questions;
}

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

  /** Recheck a committed stop by provider identity. A time edit must never
   * move the stop, replace a chosen pickup point or lose the driver's notes. */
  async revalidateCommitted(
    location: VoiceResolvedLocation,
  ): Promise<VoiceResolvedLocation> {
    const { address } = location;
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
    if (
      !isValidGeoPoint(address) ||
      address.coordinateSource !== "provider_candidate" ||
      !(address.placeId?.trim() || address.providerCandidateId?.trim()) ||
      !location.selectedCandidateId ||
      !address.address?.trim()
    )
      throw new ApiRequestError(
        409,
        "LOCATION_AMBIGUOUS",
        "Committed stop has no verifiable provider identity.",
      );

    // Recheck geocoding only. Do not spend a Destinations lookup or select
    // another entrance while the confirmation transaction owns the session.
    const resolved = await withGeoCallScope(
      new GeoCallScope({ reserveGoogleDestinations: async () => 0 }),
      () =>
        this.geo.resolve({
          candidateId: location.selectedCandidateId,
          placeId: address.placeId ?? null,
          providerCandidateId: address.providerCandidateId ?? null,
          addressText: address.normalizedAddress || address.address,
          surface: "callcenter",
        }),
    );
    const fresh = resolved.address;
    const resolvedMs = Date.parse(resolved.resolvedAt);
    if (
      !isValidGeoPoint(fresh) ||
      fresh.coordinateSource !== "provider_candidate" ||
      !fresh.normalizedAddress ||
      !location.resolutionVersion?.startsWith(resolved.provider + ":") ||
      (address.geocodeProvider &&
        address.geocodeProvider !== resolved.provider) ||
      (address.placeId && fresh.placeId !== address.placeId) ||
      (address.providerCandidateId &&
        fresh.providerCandidateId !== address.providerCandidateId) ||
      fresh.lat !== address.lat ||
      fresh.lng !== address.lng ||
      resolved.candidate?.metadata?.curbsideStopAllowed === false ||
      !Number.isFinite(resolvedMs) ||
      resolvedMs > Date.now() ||
      Date.now() - resolvedMs >= 120_000
    )
      throw new ApiRequestError(
        409,
        "LOCATION_AMBIGUOUS",
        "The original stop could not be verified. Confirm the location again.",
      );
    return {
      ...location,
      address: {
        ...address,
        resolvedAt: resolved.resolvedAt,
        normalizedAddress: fresh.normalizedAddress,
        geocodeConfidence: fresh.geocodeConfidence,
        coordinateAccuracyM: fresh.coordinateAccuracyM ?? null,
      },
      resolutionVersion: `${resolved.provider}:${resolved.resolvedAt}`,
      validUntil: new Date(resolvedMs + 120_000).toISOString(),
    };
  }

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
    /** The server makes this select, not the caller. It never lifts a
     * rejection. */
    completesMissedSelect?: boolean;
  }): Promise<ResolveLocationToolOutput> {
    const productKind = params.productKind ?? "ordinary_taxi";
    const { input, store, voiceSessionId } = params;
    const health = this.geo.health();
    const providerDown =
      health.status !== "healthy" ||
      health.failClosed ||
      health.mode !== "external";
    // What the caller turned down is recorded even while geo is down.
    const rejects =
      input.mode === "refine" &&
      !!input.reject_candidate_refs?.length &&
      !!store.recordRejection;
    if (providerDown && !rejects) {
      return {
        outcome: "unavailable",
        data: {
          reason: "Live geo provider is unavailable.",
          operational_status: "unknown",
        },
      };
    }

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
      if (searchResult.degraded) {
        return {
          outcome: "unavailable",
          data: {
            reason: "Geo search returned degraded results.",
            operational_status: "unknown",
          },
        };
      }

      const candidates = this.normalizeCandidates(
        searchResult.candidates,
        clues,
        productKind,
        params.pickupHints,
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
        ...(candidates.length > 0
          ? { suggestedNextActions: ["resolve_location"] as const }
          : {}),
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
          const exists = nextClues.some((c) => c.clue_ref === update.clue_ref);
          if (!exists) {
            return {
              outcome: "rejected",
              errorCode: "RESOURCE_NOT_ACCESSIBLE",
              data: {
                location_task_ref: existing.locationTaskRef,
                reason: "Clue reference does not belong to this location task.",
              },
            };
          }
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
      const knownCandidateRefs = new Set([
        ...existing.candidates.map((c) => String(c.candidate_ref)),
        ...existing.rejectedCandidateRefs.filter(
          (entry) => !entry.startsWith(REJECTED_PLACE),
        ),
      ]);
      for (const ref of input.reject_candidate_refs ?? []) {
        if (!knownCandidateRefs.has(ref)) {
          return {
            outcome: "rejected",
            errorCode: "RESOURCE_NOT_ACCESSIBLE",
            data: {
              location_task_ref: existing.locationTaskRef,
              reason: "Candidate ref does not belong to this location task.",
            },
          };
        }
      }
      const rejected = new Set([
        ...existing.rejectedCandidateRefs,
        ...(input.reject_candidate_refs ?? []),
      ]);
      const rejectedPlaceKeys = new Set(
        existing.rejectedCandidateRefs
          .filter((entry) => entry.startsWith(REJECTED_PLACE))
          .map((entry) => entry.slice(REJECTED_PLACE.length)),
      );
      for (const candidate of existing.candidates) {
        if (rejected.has(String(candidate.candidate_ref))) {
          const placeKey = locationPlaceKey(candidate);
          if (placeKey) {
            rejectedPlaceKeys.add(placeKey);
            rejected.add(REJECTED_PLACE + placeKey);
          }
        }
      }
      const changedConcurrently: ResolveLocationToolOutput = {
        outcome: "rejected",
        errorCode: "ORDER_VERSION_CHANGED",
        data: {
          location_task_ref: existing.locationTaskRef,
          reason: "Location task changed concurrently.",
        },
      };
      // Before the provider is asked: a turn cancelled while it waits can no
      // longer write. The old list stays, so that the caller may still choose
      // from it. New clues only count together with a new result.
      let recorded: ConversationalLocationTaskState | null = null;
      const open = existing.candidates.filter(
        (c) =>
          !rejected.has(String(c.candidate_ref)) &&
          !rejectedPlaceKeys.has(locationPlaceKey(c)),
      );
      if (rejects) {
        recorded = await store.recordRejection!({
          locationTaskRef: existing.locationTaskRef,
          voiceSessionId,
          taskRef: existing.taskRef,
          field: existing.field,
          expectedVersion: existing.resolutionVersion,
          resolutionState: open.length
            ? "selection_required"
            : "collecting_clues",
          currentClues: existing.currentClues,
          rejectedCandidateRefs: [...rejected],
          candidates: existing.candidates,
          selectedCandidateRef: null,
          locationRef: null,
          locationKind: null,
          resolvedLocation: null,
          pickupPlan: null,
          operationalStatus: "not_checked",
          expiresAt: existing.expiresAt,
        });
        if (!recorded) return changedConcurrently;
      }
      const queryText = buildSearchQueryFromClues(input.description, nextClues);
      const searchResult = providerDown
        ? null
        : await this.geo
            .search({ q: queryText, limit: 5, surface: "callcenter" })
            .catch((error: unknown) => {
              // The caller needs the new version to go on.
              if (!recorded) throw error;
              return null;
            });
      if (!searchResult || searchResult.degraded) {
        const reason = searchResult
          ? "Geo search returned degraded results."
          : "Live geo provider is unavailable.";
        return {
          outcome: "unavailable",
          data: {
            reason: recorded
              ? `${reason} The rejection is recorded. Continue with this location_task_ref and resolution_version.`
              : reason,
            operational_status: "unknown",
            ...(recorded
              ? {
                  task_ref: recorded.taskRef,
                  location_task_ref: recorded.locationTaskRef,
                  field: recorded.field,
                  resolution_version: recorded.resolutionVersion,
                  current_clues: recorded.currentClues,
                  resolution_state: recorded.resolutionState,
                  candidates: open.map(toPublicCandidate),
                  expires_at: recorded.expiresAt,
                }
              : {}),
          },
        };
      }
      const filteredRaw = searchResult.candidates.filter((c) => {
        const key = c.placeId ?? c.providerCandidateId ?? c.candidateId;
        return !rejectedPlaceKeys.has(key);
      });
      const candidates = this.normalizeCandidates(
        filteredRaw,
        nextClues,
        productKind,
        params.pickupHints,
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
        expectedVersion: (recorded ?? existing).resolutionVersion,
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
      if (!updated) return changedConcurrently;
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
        ...(candidates.length > 0
          ? { suggestedNextActions: ["resolve_location"] as const }
          : {}),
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

    const existingExpiresMs = existing.expiresAt
      ? Date.parse(existing.expiresAt)
      : Number.NaN;
    const candidateListExpired =
      Number.isFinite(existingExpiresMs) && existingExpiresMs <= Date.now();
    const hasStableIdentity = Boolean(
      candidate.placeId || candidate.providerCandidateId,
    );
    if (candidateListExpired && !hasStableIdentity) {
      return {
        outcome: "needs_input",
        data: {
          task_ref: existing.taskRef,
          location_task_ref: existing.locationTaskRef,
          field: existing.field,
          resolution_version: existing.resolutionVersion,
          resolution_state: "collecting_clues",
          operational_status: "unknown",
          unresolved_constraints: ["candidate_expired_research_required"],
          discriminating_questions: [
            "先前的地點候選已過期，請再確認地點描述以便重新查詢。",
          ],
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

    const resolvedMs = Date.parse(resolved.resolvedAt);
    if (
      !Number.isFinite(resolvedMs) ||
      resolvedMs > Date.now() + 5_000 ||
      Date.now() - resolvedMs >= 120_000
    ) {
      return {
        outcome: "needs_input",
        data: {
          task_ref: existing.taskRef,
          location_task_ref: existing.locationTaskRef,
          field: existing.field,
          resolution_version: existing.resolutionVersion,
          resolution_state: "collecting_clues",
          operational_status: "unknown",
          unresolved_constraints: ["resolution_expired"],
          discriminating_questions: [
            "地點解析結果已過期，請再確認一次位置以便重新查詢。",
          ],
        },
      };
    }

    if (
      (candidate.placeId &&
        resolved.address.placeId &&
        resolved.address.placeId !== candidate.placeId) ||
      (candidate.provider && resolved.provider !== candidate.provider)
    ) {
      return {
        outcome: "needs_input",
        data: {
          task_ref: existing.taskRef,
          location_task_ref: existing.locationTaskRef,
          field: existing.field,
          resolution_version: existing.resolutionVersion,
          resolution_state: "selection_required",
          operational_status: "needs_input",
          unresolved_constraints: ["candidate_identity_changed"],
          discriminating_questions: [
            "重新查詢後的地點與先前候選不一致，請再確認一次正確位置。",
          ],
        },
      };
    }

    // Product-differentiated operational pickup validation:
    // - Ordinary taxi: the selected provider location anchors the rendezvous.
    //   Passenger descriptions remain notes for readback and driver assessment;
    //   missing provider entrance/curb/accessibility metadata alone cannot block
    //   booking. Never turn those descriptions into provider entrance IDs or
    //   invented coordinates. Explicit stopping prohibitions still fail closed.
    // - Autonomous: strictly requires an approved autonomous zone / pickup point.
    const clueByField = new Map(
      existing.currentClues.map((c) => [c.field, c.value]),
    );
    const relation = clueByField.get("relation");
    const entranceDescription = clueByField.get("entrance_description");
    const trimmedEntranceDesc =
      typeof entranceDescription === "string" ? entranceDescription.trim() : "";
    const hasRelation =
      typeof relation === "string" && VERIFIABLE_RELATIONS.has(relation);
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

    if (
      candidate.curbsideStopAllowed === false ||
      selectedPickupOption?.curbside_stop_allowed === false
    ) {
      operationalStatus = "ineligible";
      resolutionState = "resolved";
      unresolvedConstraints.push("curbside_stopping_prohibited");
    } else if (
      productKind === "ordinary_taxi" &&
      input.field === "pickup" &&
      candidate.requiresEntranceSelection === true &&
      !selectedPickupOption &&
      !candidate.entranceId &&
      !candidate.pickupZoneId &&
      !trimmedEntranceDesc &&
      !hasRelation
    ) {
      // The provider explicitly requires a meeting point at this place.
      // A landmark or mobility need alone doesn't say where to meet.
      operationalStatus = "needs_input";
      resolutionState = "resolved";
      unresolvedConstraints.push("entrance_selection_required");
    }

    if (operationalStatus !== "ineligible" && productKind === "autonomous") {
      const verifiedRelations = Array.isArray(candidate.verifiedRelations)
        ? candidate.verifiedRelations.map((r) => String(r))
        : [];
      const verifiedFeatures = Array.isArray(candidate.verified_features)
        ? candidate.verified_features.map((f) => String(f))
        : [];
      const selectedEntranceId =
        typeof selectedPickupOption?.entrance_id === "string" &&
        selectedPickupOption.entrance_id.trim().length > 0
          ? selectedPickupOption.entrance_id.trim()
          : typeof candidate.entranceId === "string" &&
              candidate.entranceId.trim().length > 0
            ? candidate.entranceId.trim()
            : null;
      const selectedPickupLabel =
        typeof selectedPickupOption?.label === "string"
          ? selectedPickupOption.label.trim()
          : "";
      const hasPickupZone = Boolean(
        candidate.pickupZoneId || selectedPickupOption?.pickup_zone_id,
      );
      const entranceDescriptionConfirmed =
        trimmedEntranceDesc.length > 0 &&
        (verifiedFeatures.some((f) => f.includes(trimmedEntranceDesc)) ||
          (selectedPickupLabel.length > 0 &&
            selectedPickupLabel.includes(trimmedEntranceDesc)) ||
          selectedEntranceId === trimmedEntranceDesc);

      if (hasRelation) {
        const relationCue = RELATION_QUERY_CUES[relation];
        const featureConfirmsRelative =
          relation !== "at_entrance" &&
          trimmedEntranceDesc.length > 0 &&
          verifiedFeatures.some(
            (f) =>
              f.includes(trimmedEntranceDesc) &&
              (!relationCue || f.includes(relationCue)),
          );
        const relationConfirmed =
          selectedPickupOption?.relation === relation ||
          verifiedRelations.includes(relation) ||
          (relation === "at_entrance" && selectedEntranceId !== null) ||
          featureConfirmsRelative;
        if (!relationConfirmed) {
          unresolvedConstraints.push(
            `relative_position_${relation}_unverified`,
          );
        }
      }

      if (trimmedEntranceDesc.length > 0 && !entranceDescriptionConfirmed) {
        unresolvedConstraints.push("entrance_description_unverified");
      }

      const requiresEntrance =
        candidate.requiresEntranceSelection === true ||
        candidate.hasCampusId === true ||
        (Array.isArray(candidate.types) &&
          candidate.types.some((t) =>
            ["hospital", "university", "airport"].includes(String(t)),
          ));
      if (requiresEntrance && selectedEntranceId === null && !hasPickupZone) {
        unresolvedConstraints.push("entrance_selection_required");
      } else if (
        input.field === "pickup" &&
        candidate.location_kind === "poi" &&
        !selectedPickupOption &&
        candidate.curbsideStopAllowed !== true &&
        verifiedRelations.length === 0
      ) {
        unresolvedConstraints.push("poi_pickup_point_unverified");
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

    const landmark = clueByField.get("landmark");
    const roadNames = clueByField.get("road_names");
    const passengerDescription = [
      hasRelation && !(relation === "at_entrance" && trimmedEntranceDesc)
        ? RELATION_QUERY_CUES[relation]
        : null,
      trimmedEntranceDesc,
      typeof landmark === "string" && landmark.trim()
        ? `地標：${landmark.trim()}`
        : null,
      Array.isArray(roadNames) && roadNames.length > 0
        ? `道路：${roadNames.map((road) => String(road).trim()).join("／")}`
        : null,
      ...(Array.isArray(mobilityConstraints)
        ? mobilityConstraints.map((item) => String(item).trim())
        : []),
    ]
      .filter(Boolean)
      .join("、");
    const address = { ...resolved.address };
    let readback: SpokenStop | undefined;
    if (productKind === "ordinary_taxi") {
      const label = selectedPickupOption?.label;
      const point =
        input.pickup_point_ref &&
        typeof label === "string" &&
        label !== selectedPickupOption?.entrance_id &&
        label !== trimmedEntranceDesc &&
        !address.address.includes(label)
          ? `（選定接送點：${label}）`
          : "";
      const note = passengerDescription
        ? `（乘客描述：${passengerDescription}）`
        : "";
      // Driver trip/route views render address; ops also uses addressName.
      // Keep normalizedAddress, coordinates and provider identity untouched.
      if (point || note) {
        address.addressName = `${address.addressName || candidate.label}${point}${note}`;
        address.address += point + note;
      }
      const place =
        resolved.address.address || resolved.address.normalizedAddress;
      // The chosen point belongs to the pickup, even where the driver's text
      // carries it as the passenger's own words.
      const chosen =
        point ||
        (input.pickup_point_ref &&
        typeof label === "string" &&
        label === trimmedEntranceDesc
          ? `（選定接送點：${label}）`
          : "");
      const spoken = place + chosen;
      readback = {
        address: spoken,
        notes: spokenNotes(spoken, {
          relation:
            hasRelation && !(relation === "at_entrance" && trimmedEntranceDesc)
              ? RELATION_QUERY_CUES[relation]!
              : null,
          entrance: trimmedEntranceDesc,
          landmark: typeof landmark === "string" ? landmark.trim() : "",
          roads: Array.isArray(roadNames)
            ? roadNames.map((road) => String(road).trim())
            : [],
          needs: Array.isArray(mobilityConstraints)
            ? mobilityConstraints.map((item) => String(item).trim())
            : [],
        }),
      };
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
      address,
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
      ...(productKind === "ordinary_taxi"
        ? {
            descriptionSource: passengerDescription
              ? "passenger_statement"
              : null,
            passengerDescription,
            readback,
            requiresDriverAssessment: true,
          }
        : {}),
      unresolvedConstraints,
      verifiedAt: new Date().toISOString(),
    };

    // Only the caller's own choice brings a rejected place back.
    const lifted = params.completesMissedSelect
      ? []
      : [input.candidate_ref, REJECTED_PLACE + locationPlaceKey(candidate)];
    const updated = await store.upsertLocationTask({
      locationTaskRef: existing.locationTaskRef,
      voiceSessionId,
      taskRef: existing.taskRef,
      field: existing.field,
      expectedVersion: existing.resolutionVersion,
      resolutionState,
      currentClues: existing.currentClues,
      rejectedCandidateRefs: existing.rejectedCandidateRefs.filter(
        (entry) => !lifted.includes(entry),
      ),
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
          discriminating_questions: buildUnresolvedConstraintQuestions(
            unresolvedConstraints,
          ),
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
    clues: ConversationalLocationTaskState["currentClues"],
    productKind: "ordinary_taxi" | "autonomous",
    pickupHints?: readonly string[],
  ): Array<Record<string, unknown>> {
    const hints = deriveCluePickupHints(clues, pickupHints);
    const preferAccessible =
      productKind === "ordinary_taxi" &&
      clues.some(
        ({ field, value }) =>
          field === "mobility_constraints" &&
          Array.isArray(value) &&
          value.length > 0,
      );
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
        ? [...candidate.metadata.pickupPointOptions]
        : entranceId
          ? [
              {
                pickup_point_ref: `pp_${entranceId}`,
                entrance_id: entranceId,
                label: entranceId,
              },
            ]
          : [];
      if (preferAccessible) {
        // Rank before publishing the search/refine choices. Preserve provider
        // order among equal options and never promote a prohibited stop.
        const preferred = (option: Record<string, unknown>) =>
          option.accessible === true && option.curbside_stop_allowed !== false;
        pickupPointOptions.sort(
          (a, b) => Number(preferred(b)) - Number(preferred(a)),
        );
      }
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
        requiresEntranceSelection:
          candidate.metadata?.requiresEntranceSelection === true,
        hasCampusId: Boolean(candidate.metadata?.campusId),
        types: Array.isArray(candidate.metadata?.types)
          ? candidate.metadata.types.map((t) => String(t))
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
        ...(result.suggestedNextActions
          ? { suggested_next_actions: [...result.suggestedNextActions] }
          : {}),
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
