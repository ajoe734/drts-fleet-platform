import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type BookingQualification,
  type BookingRequirements,
  type OwnedOrderRecord,
  type TrustedExecutionContext,
  type VoiceAgentToolCall,
  type VoiceCapabilityTokenClaims,
  type VoiceOperationReceiptView,
  type VoiceProposalEffect,
  type VoiceResolvedLocation,
  type VoiceToolErrorCode,
  type VoiceToolExecutionResult,
  DEFAULT_PRODUCT_TIMEZONE,
  IMPLEMENTED_VERIFICATION_METHODS,
  OWNED_ORDER_STATUSES,
  VOICE_BOOKING_LOOKUP_GUIDANCE,
  bookingTimingSchema,
  convertCalendarRangeToInstantRange,
  voiceAbsoluteTimeSchema,
  verificationTargetSchema,
  voiceAgentToolCallSchema,
  voiceOrdinaryRuntimeMappingSchema,
  voiceToolErrorCodeSchema,
} from "@drts/contracts";
import {
  beginPreflight,
  cancellationCommitted,
  bookingCommand,
  canPrepareVoiceChange,
  changesVehicleNeeds,
  assessChange,
  assignedChangeHash,
  isDispatched,
  lockAssignedChange,
  lockDispatch,
  replacementDispatchHash,
  isRebook,
  latestRequest,
  matchesRequest,
  matchesOriginalRoute,
  originalLuggageCount,
  originalPickupTime,
  isReplacementTask,
  replacementTaskRef,
  originalConditions,
  qualificationHash,
  rebookContacts,
  rebookEvent,
  rebookReadbackVersion,
  rebookRefs,
  rebookSeal,
  requestProjection,
  verifiedBinding,
  type RebookBinding,
  type RebookRequest,
} from "./voice-rebook-preflight";
import { rebookFollowup } from "./voice-rebook-followup";
import {
  unsubmittedReplacement,
  recordRebookFailure,
} from "./voice-rebook-confirmation";
import {
  hasBookingCapacity,
  lockRebookProducts,
  readCapacity,
  type CapacitySources,
} from "./voice-rebook-capacity";
import { ApiRequestError } from "../../common/api-envelope";
import { computePayloadHash } from "../../common/idempotency/canonical-json";
import { GeoCallScope, withGeoCallScope } from "../geo/geo.provider";
import { GeoService } from "../geo/geo.service";
import {
  locationPlaceKey as placeKey,
  REJECTED_PLACE,
  VoiceLocationService,
  type ConversationalLocationStore,
  type ConversationalLocationTaskState,
  type ResolveLocationToolInput,
  type SpokenStop,
} from "../geo/voice-location.service";
import {
  newVoiceOrderDefaults,
  resolveVoiceReservationHold,
} from "../owned-mobility/voice-order-preparation";
import { verifiedRebookPassengerHash } from "../owned-mobility/voice-booking-qualification";
import {
  DEFAULT_HISTORICAL_ORDER_LOOKBACK_DAYS,
  OwnedMobilityRepository,
  normalizePhoneForOwnershipMatch,
} from "../owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../owned-mobility/owned-mobility.service";
import { ComplaintService } from "../complaint/complaint.service";
import { PaymentRefundService } from "../passenger-app/payment/payment-refund.service";
import { PassengerOtpService } from "../passenger-app/otp/passenger-otp.service";
import { PassengerKnowledgeRetrievalService } from "../voice-passenger-knowledge/passenger-knowledge-retrieval.service";
import {
  deriveTrustedPassengerKnowledgeScope,
  defaultPassengerKnowledgeAuditSink,
  sanitizePassengerKnowledgeToolResult,
  sourceVersionsOf,
  type PassengerKnowledgeAuditSink,
} from "../voice-passenger-knowledge/passenger-knowledge-tool";
import {
  normalizeTranscriptText,
  parseChineseNumber,
} from "../callcenter-assist/assist-rule-extractor";
import type { FrequentPickupPlace } from "../callcenter-assist/frequent-places";
import {
  scopeOwnerOf,
  VoiceBookingRepository,
  type VoiceIntentRecord,
  type VoiceLocationTaskRecord,
  type VoiceProposalRecord,
  type VoiceQueryExecutor,
  type VoiceSessionRecord,
  type VoiceResourceScopeRecord,
} from "./voice-booking.repository";
import {
  CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION,
  VoiceBookingAuthorizationService,
  isOrderWithinVoiceScope,
  extractTenantIdFromRuntimeMapping,
  resolveSessionConversationMode,
} from "./voice-booking-authorization.service";
import {
  VoiceBookingDraftService,
  type QualifyResolvedVoiceBookingCommand,
} from "./voice-booking-draft.service";
import { VoiceBookingCommandService } from "./voice-booking-command.service";
import { recordBookingAuditAndEnqueueFollowUp } from "./voice-command-runner.service";
import { VoiceCallbackService } from "./voice-callback.service";
import {
  MAX_READBACK_MS,
  VoiceConfirmationService,
  estimateReadbackMs,
  fitFreeText,
  fitReadback,
  sayStop,
} from "./voice-confirmation.service";
import { buildOrderShortCode } from "./voice-booking-result-sms";
import { VoiceContactService } from "./voice-contact.service";
import { VoiceDispatchProjectionService } from "./voice-dispatch-projection.service";
import { VoiceGeoCallBudget } from "./voice-geo-call-budget";
import { VoiceHandoffToolPorts } from "./voice-handoff-tool-ports";
import { VoiceHandoffService } from "./voice-handoff.service";
import {
  availableVoiceIdentityMethods,
  deliverVoiceIdentityOtp,
} from "./voice-identity-otp-delivery";
import { VoicePolicyService } from "./voice-policy.service";
import {
  decryptDialogueSnapshotContent,
  encryptDialogueSnapshotContent,
  resolveDialogueSnapshotEncryptionKey,
} from "./voice-dialogue-snapshot-crypto";
import {
  readFinalizedCallRecording,
  readVerifiedConfirmationCheckpoint,
} from "./voice-recording-context";
import { VoiceSessionRepository } from "./voice-session.repository";
import { VoiceSessionService } from "./voice-session.service";
import type { VoiceToolDomainPorts } from "./voice-tool-gateway.service";
import type { MaskedCallPort } from "../multi-taxi/masked-call.port";
import type { ServiceProductRecord } from "../service-product/service-product.types";

const prepareTaskKinds = {
  prepare_booking: "booking",
  prepare_booking_change: "booking_change",
  prepare_booking_cancellation: "booking_cancel",
  prepare_customer_case: "customer_case",
  prepare_refund: "refund",
  prepare_callback: "callback",
} as const;

const SHORTER_STOP = {
  how: "改用較短的地點描述或接送指示",
  next: "resolve_location",
} as const;
/** What the caller can shorten when a summary is too long to play. The other
 * summaries have a fixed wording, or are cut to fit. */
const READBACK_REMEDY: Partial<
  Record<
    keyof typeof prepareTaskKinds,
    { how: string; next: VoiceToolExecutionResult["tool"] }
  >
> = {
  prepare_booking: SHORTER_STOP,
  prepare_booking_change: SHORTER_STOP,
  prepare_callback: { how: "改用較短的回撥時段", next: "prepare_callback" },
};

type CallbackQueueRow = {
  handoff_id: string;
  call_id: string;
  resource_scope_id: string;
  queue_status: string;
  handoff_status: string;
  cancelled_at: Date | null;
  media_ack_at: Date | null;
  replaced_by_callback_id: string | null;
};

type PrepareInput = Omit<
  Parameters<VoiceBookingRepository["createProposal"]>[0],
  "proposalRef" | "voiceSessionId" | "intentId" | "proposalVersion"
> &
  Pick<
    Parameters<VoiceBookingRepository["createOrGetTaskIntent"]>[0],
    "action" | "targetResourceType" | "targetResourceRef"
  >;

// A replacement provider may restart its call-id sequence. Only allocate
// from this event key when the provider omitted an existing task reference.
function newTaskSeed(context: TrustedExecutionContext) {
  const { providerConnectionGeneration, executionRef } = context;
  return providerConnectionGeneration > 1
    ? JSON.stringify([providerConnectionGeneration, executionRef])
    : executionRef;
}

function caseIntent(intent: VoiceIntentRecord) {
  return (
    intent.action === "create_customer_case" ||
    intent.action === "append_customer_case"
  );
}

function validSelection(
  row: VoiceLocationTaskRecord,
  allowDirectSeeded = false,
) {
  const resolved = row.resolvedLocation;
  if (
    !Number.isSafeInteger(row.resolutionVersion) ||
    row.resolutionVersion <= 0 ||
    row.operationalStatus !== "eligible" ||
    !row.locationRef ||
    !resolved ||
    row.resolutionState !== "operationally_validated" ||
    !row.expiresAt ||
    !(Date.parse(row.expiresAt) > Date.now()) ||
    !(Date.parse(String(resolved.validUntil)) > Date.now())
  )
    return false;
  if (row.selectedCandidateRef) {
    if (row.rejectedCandidateRefs.includes(row.selectedCandidateRef))
      return false;
  } else if (!allowDirectSeeded || row.candidates.length > 0) {
    return false;
  }
  const hasLocationRef = resolved.locationRef !== undefined;
  if (
    hasLocationRef
      ? row.locationRef !== resolved.locationRef
      : !allowDirectSeeded || row.candidates.length > 0
  )
    return false;
  if (row.candidates.length > 0) {
    return row.candidates.some(
      (c) =>
        c.candidate_ref === row.selectedCandidateRef &&
        typeof c.candidateId === "string" &&
        c.candidateId === resolved.selectedCandidateId,
    );
  }
  if (!allowDirectSeeded) return false;
  return (
    typeof resolved.selectedCandidateId === "string" &&
    resolved.selectedCandidateId.length > 0 &&
    (!row.selectedCandidateRef ||
      resolved.selectedCandidateId === row.selectedCandidateRef)
  );
}

type StopField = "pickup" | "dropoff";

/** How the passenger looks, as one whole clause: 「我穿紅色外套」. These are the
 * only words that a readback which is too long may leave out. They name no
 * place, no condition and no request, and the driver still receives them. */
const WEARS = "(?:身?穿|戴|背|撐)著?";
const GARMENT =
  "(?:一[件頂副個把條雙])?(?:[深淺]?(?:紅|粉紅|橘|黃|綠|藍|紫|黑|白|灰|棕|咖啡)色?的?)?" +
  "(?:外套|上衣|襯衫|衣服|長褲|短褲|褲子|裙子|洋裝|帽子|眼鏡|圍巾|鞋子|背包|雨傘)";
const APPEARANCE = new RegExp(
  `^(?:我|乘客)?${WEARS}${GARMENT}(?:[和跟、]?(?:${WEARS})?${GARMENT})*$`,
  "u",
);
/** The road names that towns in Taiwan share. A road that is neither here nor in
 * the selected address may be a 通路 or a 產業道路, which only the rest of the
 * description can place. */
const SHARED_ROAD =
  /^(?:中[正山華央興]|民[生權族主]|自[由強]|三民|大同|仁愛|信義|光復|成功|和平|忠孝|建國|文化|博愛|復興)[東西南北]?[一二三四五六]?(?:路|街|大道)(?:[一二三四五六七八九十]段)?(?:[\d一二三四五六七八九十百]+號(?:之\d+)?)?$/u;
const NO_STOP = "(?:不要|不能|不可以?|別|勿|請勿|禁止)";
const CROWD = "[很太好有多人車排隊擠塞窄]+";
/** A landmark and where the road is from there: 全家門口, 醫院旁邊那條. The name
 * has no part of a building and no verb in it. 「別停北門請到全家門口的中正路」
 * rejects 北門. */
const NEAR_LANDMARK =
  "[^\\s，、的停等請到在去來往走開進改換要是我你他她它那這該此其另前後左右上下東西南北正側門口邊面]{2,4}(?:門口|旁邊|對面|附近)(?:那[邊裡條])?";
/** 「不要停在<road>」. Only a description of that road may stand before it. */
const REJECTS_ROAD = new RegExp(
  `^(?:我|請)?(?:${NO_STOP}|不是|避[開免])(?:停車?|開|走)?(?:在|到|進)?` +
    `(?:(?:${NEAR_LANDMARK}(?:、?${CROWD})?|${CROWD})的)?(?<places>[^的]+)$`,
  "u",
);
/** 「<road>不要停」, with at most the traffic as the reason. */
const ROAD_REJECTED = new RegExp(
  `^(?<places>.+?)(?:[那這]邊)?(?:${CROWD})?(?:(?:${NO_STOP}|無法)停車?|不對|錯了?)$`,
  "u",
);

/** Whether every place in this list is a road known by its own name. */
function namesRoads(places: string | undefined, address: string) {
  return !!places?.split("、").every((place) => {
    if (SHARED_ROAD.test(place)) return true;
    const at = address.indexOf(place);
    return (
      /..(?:路|街|大道)(?:\d+號)?$/u.test(place) &&
      (at === 0 || /[市縣區鄉鎮里村]/u.test(address[at - 1] ?? ""))
    );
  });
}

/** Whether a clause means the same whatever was said next to it: an address, or
 * one of the two sentences above. */
function standsAlone(clause: string, address: string) {
  if (clause.startsWith("道路：")) return true;
  const said = clause.replace(/^地標：/u, "");
  const rejected = REJECTS_ROAD.exec(said) ?? ROAD_REJECTED.exec(said);
  return namesRoads(
    rejected
      ? rejected.groups?.places
      : said.replace(/^在?(?:\p{Script=Han}{1,3}[市縣區鄉鎮])*/u, ""),
    address,
  );
}

/**
 * Decides which words of a stop a shortened readback may leave out: only how the
 * passenger looks, and only when every other clause stands alone. Where to stop,
 * from which side, by which entrance and under which condition cannot be told
 * from an aside by its wording, so all of that is read. So is everything next to
 * a clause that is not known here: 「我穿紅色外套，不對，是藍色的」. A trip that does
 * not fit then is refused as too long, and the caller describes it again. The
 * lists only allow leaving out. A word that is missing from them is read.
 */
function withRequiredWords(stop: SpokenStop): SpokenStop {
  const clausesOf = (text: string) => text.split("，");
  const decided = stop.notes
    .flatMap(({ text }) => clausesOf(text))
    .every(
      (clause) => APPEARANCE.test(clause) || standsAlone(clause, stop.address),
    );
  return {
    ...stop,
    notes: stop.notes.map((note) => ({
      ...note,
      must: decided
        ? clausesOf(note.text)
            .filter((clause) => !APPEARANCE.test(clause))
            .join("，")
        : note.text,
    })),
  };
}

/** What the caller hears for a stop. A row without the spoken form falls back
 * to the address the driver receives. */
function spokenStop(
  location: Record<string, unknown> | null,
  fallback: string,
): SpokenStop {
  const plan = location?.pickupPlan as
    | { readback?: SpokenStop }
    | null
    | undefined;
  if (plan?.readback) return withRequiredWords(plan.readback);
  const address = location?.address as
    | VoiceResolvedLocation["address"]
    | undefined;
  return {
    address: address?.address || address?.normalizedAddress || fallback,
    notes: [],
  };
}

const NEED_LABELS: Record<string, string> = {
  wheelchair: "輪椅",
  child_seat: "兒童座椅",
};

const LUGGAGE_SIZES: Record<string, string> = {
  standard: "標準",
  oversized: "超規",
};

/** What the caller asks of the driver, in the form of the notes of a stop, see
 * newInformation in voice-location.service.ts. The order keeps the original. It
 * is never shortened: nothing tells which part of it matters. */
const sayInstructions = (text: string) =>
  text
    .split(/[，,。；;\n]+/u)
    .map((clause) => clause.trim())
    .filter(Boolean)
    .join("，");

/** Same code as in the booking SMS, read character by character. A full order
 * id alone can take more than half of the time. */
const spokenOrder = (orderId: string) =>
  [...buildOrderShortCode(orderId)].join(" ");

const sayNeeds = (needs: readonly string[], brief: boolean) =>
  needs.map((need) => (brief && NEED_LABELS[need]) || need).join("、");

// Readback and trip lookup share the Taipei clock.
const taipeiClock = (ms: number) => new Date(ms + 8 * 60 * 60 * 1000);

function pickupPeriod(hour: number) {
  if (hour < 6) return "凌晨";
  if (hour < 12) return "上午";
  if (hour === 12) return "中午";
  return hour < 18 ? "下午" : "晚上";
}

/** Taipei time as a person says it. Pickups are at most 30 days ahead, so the
 * year is left out. Asia/Taipei is a fixed UTC+8. */
function spokenTime(iso: string) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const at = taipeiClock(ms);
  const hour = at.getUTCHours();
  const minute = at.getUTCMinutes();
  const part = pickupPeriod(hour);
  return `${at.getUTCMonth() + 1}月${at.getUTCDate()}日${part}${hour > 12 ? hour - 12 : hour}點${minute ? `${minute}分` : ""}`;
}

function unexpired(row: VoiceLocationTaskRecord) {
  return !!row.expiresAt && Date.parse(row.expiresAt) > Date.now();
}

/** A place the caller turned down before the row's current candidate list was
 * made. The place may be listed and selected again if the caller changes their
 * mind, but the server never chooses it for them. */
const TURNED_DOWN_EARLIER = "turned_down:";

/** Time for completing missed selects. One provider answer may take 5 s
 * (google-geo.provider.ts) and the whole turn 8 s (voice-booking.controller.ts).
 * The rest is for saving the proposal or answering with the next step. */
const MISSED_SELECT_BUDGET_MS = 6_000;

/** Candidates this list has not had rejected. refine() drops a rejected place
 * from the list. This also covers a row written before that rule. */
function openCandidates(row: VoiceLocationTaskRecord) {
  return row.candidates.filter(
    (c) =>
      typeof c.candidate_ref === "string" &&
      !row.rejectedCandidateRefs.includes(c.candidate_ref) &&
      !row.rejectedCandidateRefs.includes(REJECTED_PLACE + placeKey(c)),
  );
}

/** Whether the caller turned the selected place down for this stop. */
function selectsRejectedPlace(
  row: Pick<
    VoiceLocationTaskRecord,
    "candidates" | "rejectedCandidateRefs" | "selectedCandidateRef"
  >,
) {
  const selected = row.candidates.find(
    (c) => c.candidate_ref === row.selectedCandidateRef,
  );
  return (
    !!selected &&
    [
      row.selectedCandidateRef,
      REJECTED_PLACE + placeKey(selected),
      TURNED_DOWN_EARLIER + placeKey(selected),
    ].some((entry) => row.rejectedCandidateRefs.includes(String(entry)))
  );
}

/** Whether only the caller can bring this candidate back. An explicit select on
 * the same list came after the rejection, so it already did. */
function turnedDownEarlier(
  row: VoiceLocationTaskRecord,
  candidate: Record<string, unknown>,
) {
  return (
    row.selectedCandidateRef !== candidate.candidate_ref &&
    row.rejectedCandidateRefs.includes(
      TURNED_DOWN_EARLIER + placeKey(candidate),
    )
  );
}

/** The candidate a search result stands for when it was sent in place of a
 * location_ref. Only a list with a single entry, still untouched by select and
 * never turned down for this stop, leaves nothing for the caller to choose. */
function missedSelection(row: VoiceLocationTaskRecord, ref: string) {
  const [candidate, ...others] = openCandidates(row);
  return candidate &&
    others.length === 0 &&
    row.candidates.length === 1 &&
    !turnedDownEarlier(row, candidate) &&
    row.resolutionState === "candidates" &&
    row.operationalStatus === "not_checked" &&
    !row.selectedCandidateRef &&
    !row.locationRef &&
    unexpired(row) &&
    [row.locationTaskRef, row.taskRef, candidate.candidate_ref].includes(ref)
    ? candidate
    : undefined;
}

type SelectedStops = Pick<
  Extract<
    VoiceAgentToolCall,
    { name: "prepare_booking_change" }
  >["args"]["changes"],
  "pickup_location_ref" | "dropoff_location_ref" | "pickup_point_ref"
> & { task_ref?: string | undefined };

function isDraftIntent(intent: VoiceIntentRecord) {
  return ["drafting", "collecting", "qualified"].includes(intent.status);
}

// Booking creation may declare its eventual resource type before any
// order exists. Neither representation may already identify an order.
function isUnboundBooking(intent: VoiceIntentRecord) {
  return (
    intent.boundOrderId == null &&
    intent.targetResourceRef == null &&
    (intent.targetResourceType == null || intent.targetResourceType === "order")
  );
}

// Each select mints a location_ref, even for the same candidate. Use the
// verified stop captured in each proposal. Resolution timestamps, candidate
// tokens and passenger instructions are not evidence of a new trip.
function distinctStop(previous: unknown, current: unknown) {
  const field = (value: unknown, key: string) =>
    value && typeof value === "object"
      ? (value as Record<string, unknown>)[key]
      : undefined;
  const differs = (a: unknown, b: unknown) =>
    typeof a === "string" &&
    typeof b === "string" &&
    !!a.trim() &&
    !!b.trim() &&
    a.trim() !== b.trim();
  const a = field(previous, "address");
  const b = field(current, "address");
  const placeA = field(previous, "placeId") ?? field(a, "placeId");
  const placeB = field(current, "placeId") ?? field(b, "placeId");
  if (typeof placeA === "string" && placeA.trim() && placeA === placeB) {
    return (
      differs(field(previous, "entranceId"), field(current, "entranceId")) ||
      differs(
        field(field(previous, "pickupPlan"), "pickupPointRef"),
        field(field(current, "pickupPlan"), "pickupPointRef"),
      )
    );
  }
  if (!differs(field(a, "normalizedAddress"), field(b, "normalizedAddress")))
    return false;
  if (placeA || placeB) return differs(placeA, placeB);
  // A verified address may have coordinates but no provider place ID.
  return ["lat", "lng"].some(
    (key) =>
      Number.isFinite(field(a, key)) &&
      Number.isFinite(field(b, key)) &&
      field(a, key) !== field(b, key),
  );
}

function samePlaceEditOnly(previous: unknown, current: unknown) {
  const field = (value: unknown, key: string) =>
    value && typeof value === "object"
      ? (value as Record<string, unknown>)[key]
      : undefined;
  const a = field(previous, "address");
  const b = field(current, "address");
  const placeA = field(previous, "placeId") ?? field(a, "placeId");
  const placeB = field(current, "placeId") ?? field(b, "placeId");
  return typeof placeA === "string" && !!placeA.trim() && placeA === placeB;
}

function distinctTiming(priorTiming: unknown, nextTiming: unknown) {
  const before = bookingTimingSchema.safeParse(priorTiming);
  const after = bookingTimingSchema.safeParse(nextTiming);
  if (!before.success || !after.success) return false;
  if (before.data.mode !== "scheduled" || after.data.mode !== "scheduled")
    return before.data.mode !== after.data.mode;
  const first = Date.parse(before.data.pickup_at);
  const second = Date.parse(after.data.pickup_at);
  return Number.isFinite(first) && Number.isFinite(second) && first !== second;
}

function distinctTrip(prior: VoiceProposalRecord, next: PrepareInput) {
  const before = bookingTimingSchema.safeParse(prior.payload.timing);
  const after = bookingTimingSchema.safeParse(next.payload.timing);
  if (
    !before.success ||
    !after.success ||
    prior.locationEvidenceRefs.length !== 2
  )
    return false;
  if (
    (["pickupLocation", "dropoffLocation"] as const).some(
      (key, index) =>
        prior.locationEvidenceRefs[index] !==
          next.locationEvidenceRefs[index] &&
        distinctStop(prior.payload[key], next.payload[key]),
    )
  )
    return true;
  return distinctTiming(prior.payload.timing, next.payload.timing);
}

// Never serialize a proposal payload, resolved addresses, financial terms,
// grant, confirmation or callback destination into the provider context.
function publicPreparation(proposal: VoiceProposalRecord) {
  const { payload: p, taskRef: task_ref } = proposal;
  const parse = (
    name: keyof typeof prepareTaskKinds,
    fields: Record<string, unknown>,
  ) => {
    const result = voiceAgentToolCallSchema.safeParse({
      name,
      args: { task_ref, ...fields },
    });
    if (result.success && result.data.name === name) return result.data;
  };
  switch (proposal.effect) {
    case "create_booking":
      return parse("prepare_booking", {
        pickup_location_ref: proposal.locationEvidenceRefs[0],
        dropoff_location_ref: proposal.locationEvidenceRefs[1],
        timing: p.timing,
        passenger_count: p.passengerCount,
        luggage_count: p.luggageCount,
        luggage_size: p.luggageSize,
        required_capabilities: p.requiredCapabilities,
        product_preference: p.productPreference,
        passenger_instructions: p.passengerInstructions ?? undefined,
      });
    case "change_booking":
      return parse("prepare_booking_change", {
        booking_ref: p.bookingRef,
        changes: p.changes,
      });
    case "cancel_booking":
      return parse("prepare_booking_cancellation", {
        booking_ref: p.bookingRef,
        reason: p.reason,
      });
    case "execute_policy_refund":
    case "submit_refund_review":
      return parse("prepare_refund", {
        booking_ref: p.bookingRef,
        reason: p.reason,
        requested_amount_minor: p.requestedAmountMinor ?? undefined,
      });
    case "create_customer_case":
    case "append_customer_case":
      return parse("prepare_customer_case", {
        mode: proposal.effect === "append_customer_case" ? "append" : "create",
        category: p.category,
        booking_ref: p.bookingRef ?? undefined,
        case_ref: p.caseRef ?? undefined,
        description: p.description,
        contact_ref: p.contactRef ?? undefined,
      });
    case "schedule_callback":
      return parse("prepare_callback", {
        contact_ref: p.contactRef,
        callback_window: p.callbackWindow,
        pending_goal: p.pendingGoal,
        replace_handoff_ref: p.replaceHandoffRef ?? undefined,
      });
  }
}

export type VoicePickupHints = (
  voiceSessionId: string,
) => Promise<FrequentPickupPlace[]>;

interface PendingVerificationChallenge {
  challengeRef: string;
  voiceSessionId: string;
  purpose:
    | "booking_access"
    | "case_access"
    | "refund_access"
    | "callback_contact";
  method: "sms_otp" | "voice_otp" | "callback_otp" | "agent_assisted";
  otpChallenge: string;
  destination: string;
  maskedDestination: string;
  expiresAt: string;
  resourceRefs: string[];
}

interface SealedEventPayload {
  keyVersion: string;
  nonce: string;
  ciphertext: string;
  authTag: string;
}

const IDENTITY_CHALLENGE_ISSUED_EVENT =
  "identity_verification_challenge_issued";
const IDENTITY_CHALLENGE_CONSUMED_EVENT =
  "identity_verification_challenge_consumed";
const IDENTITY_CONTACT_VERIFIED_EVENT =
  "identity_verification_contact_verified";

// Repo-scoped store for non-DB test harnesses so separate per-request
// `VoiceDomainToolPorts` instances sharing a repository share OTP challenges
// and verified callback contacts cleanly without leaking into plaintext events.
const REPO_CHALLENGES = new WeakMap<
  object,
  Map<string, PendingVerificationChallenge>
>();
const REPO_VERIFIED_CONTACTS = new WeakMap<object, Map<string, string>>();

function getRepoChallengeMap(
  repo: object,
): Map<string, PendingVerificationChallenge> {
  let map = REPO_CHALLENGES.get(repo);
  if (!map) {
    map = new Map();
    REPO_CHALLENGES.set(repo, map);
  }
  return map;
}

function getRepoVerifiedContactMap(repo: object): Map<string, string> {
  let map = REPO_VERIFIED_CONTACTS.get(repo);
  if (!map) {
    map = new Map();
    REPO_VERIFIED_CONTACTS.set(repo, map);
  }
  return map;
}

function parseSealedEventPayload(raw: unknown): SealedEventPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.keyVersion !== "string" ||
    typeof r.nonce !== "string" ||
    typeof r.ciphertext !== "string" ||
    typeof r.authTag !== "string"
  ) {
    return null;
  }
  return {
    keyVersion: r.keyVersion,
    nonce: r.nonce,
    ciphertext: r.ciphertext,
    authTag: r.authTag,
  };
}

/** Why the summary of an immediate ride can no longer be used. A ride that is now
 * offered on another basis needs a new summary. A service that is no longer sold
 * needs a person. */
const FARE_REFUSAL = {
  outdated: {
    errorCode: "PROPOSAL_EXPIRED",
    message:
      "摘要不是依目前的計費與派車條件準備，未建立訂單。請重新準備，並告知來電者需依最新條件再確認一次。",
    suggestedNextActions: ["prepare_booking"],
    revalidate: true,
  },
  withdrawn: {
    errorCode: "CAPABILITY_UNAVAILABLE",
    message: "這項叫車服務已停止提供，未建立訂單。請轉人工協助。",
    suggestedNextActions: ["request_handoff"],
    qualificationRejected: true,
  },
} satisfies Record<
  string,
  {
    errorCode: VoiceToolErrorCode;
    message: string;
    suggestedNextActions: VoiceAgentToolCall["name"][];
    revalidate?: true;
    qualificationRejected?: true;
  }
>;

/** On what basis an immediate ride is offered: every field of the product that
 * decides how the ride is charged or which cars may take it, and whether the
 * order itself carries a price. */
type KnownFareBasis = Pick<
  ServiceProductRecord,
  | "defaultBillingMode"
  | "meterRequired"
  | "fixedFareAllowed"
  | "allowedLicenseTypes"
> & { priced: boolean };

/** `undecided`: not an immediate ordinary taxi, so the qualification decides.
 * `withdrawn`: the service is not sold at all. */
type FareBasis = KnownFareBasis | "undecided" | "withdrawn";

/** Whether a summary may say that the meter applies. This is only about the
 * words. Whether an agreement still holds is decided by fareRefusal. */
const isMeterOnly = (basis: KnownFareBasis) =>
  basis.defaultBillingMode === "meter" &&
  basis.meterRequired &&
  !basis.fixedFareAllowed &&
  !basis.priced;

/** Whether the summary of an immediate ride still holds. A ride that is no longer
 * sold comes first. After that the basis must be the one the summary was prepared
 * on, also when neither can be put into words. A summary that was prepared while
 * the basis could not be read agrees with nothing, so it is prepared again. */
function fareRefusal(
  payload: VoiceProposalRecord["payload"],
  basis: FareBasis,
) {
  if (basis === "undecided") return;
  if (basis === "withdrawn") return FARE_REFUSAL.withdrawn;
  if (!isDeepStrictEqual(payload.fareBasis, basis))
    return FARE_REFUSAL.outdated;
}

class ConfirmedEffectRejectedError extends Error {
  readonly errorCode: VoiceToolErrorCode;
  readonly data?: Record<string, unknown>;
  readonly suggestedNextActions?: VoiceAgentToolCall["name"][];

  constructor(input: {
    errorCode: VoiceToolErrorCode;
    message: string;
    data?: Record<string, unknown>;
    suggestedNextActions?: VoiceAgentToolCall["name"][];
  }) {
    super(input.message);
    this.name = "ConfirmedEffectRejectedError";
    this.errorCode = input.errorCode;
    if (input.data !== undefined) {
      this.data = input.data;
    }
    if (input.suggestedNextActions !== undefined) {
      this.suggestedNextActions = input.suggestedNextActions;
    }
  }
}

interface BookingInstant {
  secondStartMs: number;
  fraction: string;
}

function bookingPickupTime(order: OwnedOrderRecord | null) {
  const pickup = originalPickupTime(order);
  if (!order || pickup.timing_mode !== "scheduled" || !pickup.requested_at)
    return pickup;

  // Rebooking validates the window and qualification at millisecond precision
  // and normalizes to UTC. Preserve finer digits for both booking reads.
  const window = order.reservationWindowStart;
  const requested = order.bookingQualification?.requestedAt;
  const subMs = (value: string) =>
    value.match(/\.\d{3}(\d+)/)?.[1]?.replace(/0+$/, "") ?? "";
  if (window && requested && subMs(window) !== subMs(requested))
    return { timing_mode: null, requested_at: null };
  const extra = subMs(window ?? requested ?? "");
  return {
    ...pickup,
    requested_at: pickup.requested_at.replace(/Z$/, `${extra}Z`),
  };
}

function bookingInstant(value: string): BookingInstant | null {
  // Date.parse handles the offset but loses precision beyond milliseconds.
  // Keep the decimal digits separate, including for stored requested_at values.
  const fraction = value.match(/\.(\d+)/)?.[1] ?? "";
  const secondStartMs = Date.parse(value.replace(/\.\d+/, ""));
  return Number.isFinite(secondStartMs) ? { secondStartMs, fraction } : null;
}

function compareBookingInstants(a: BookingInstant, b: BookingInstant): number {
  if (a.secondStartMs !== b.secondStartMs)
    return a.secondStartMs - b.secondStartMs;
  const precision = Math.max(a.fraction.length, b.fraction.length);
  const left = a.fraction.padEnd(precision, "0");
  const right = b.fraction.padEnd(precision, "0");
  return left < right ? -1 : left > right ? 1 : 0;
}

function bookingQueryBoundary(value: string, side: "from" | "to") {
  if (value.length !== 10) {
    return voiceAbsoluteTimeSchema.safeParse(value).success
      ? bookingInstant(value)
      : null;
  }
  // Date.parse alone silently rolls impossible dates into the next month.
  if (!voiceAbsoluteTimeSchema.safeParse(`${value}T00:00Z`).success)
    return null;
  const range = convertCalendarRangeToInstantRange(value, value);
  return bookingInstant(side === "from" ? range.dateFrom : range.dateTo);
}

const taipeiDay = new Intl.DateTimeFormat("sv-SE", {
  timeZone: DEFAULT_PRODUCT_TIMEZONE,
});

const relativeDays = new Map([
  ["昨天", -1],
  ["今天", 0],
  ["明天", 1],
  ["後天", 2],
]);

// Validate the whole number before conversion. In particular a run such as
// 二九 must not turn into 九, and unsupported place/time clues must survive.
const clockNumber = String.raw`(?:\d{1,2}|[零〇兩]|[零〇]?[一二三四五六七八九]|[一二三四五]?十[一二三四五六七八九]?)`;
const bookingTimePattern = new RegExp(
  String.raw`^\s*(?<period>凌晨|早上|上午|中午|下午|晚上)?\s*` +
    String.raw`(?:(?<hour>${clockNumber})\s*點\s*(?:(?<half>半)|(?<minute>${clockNumber})\s*分|整)?|(?<hh>\d{1,2})[:：](?<mm>\d{2}))?` +
    String.raw`\s*(?:的?\s*(?:那一?[趟筆張](?:預約單?|訂單)?|預約單?|訂單))?$`,
  "u",
);

// Readback needs one label, but callers can describe 18:00 as either 下午
// or 晚上. Keep overlapping hours until all filters determine uniqueness.
function matchesBookingPeriod(period: string, hour: number) {
  switch (period) {
    case "凌晨":
      return hour <= 5;
    case "早上":
    case "上午":
      return hour >= 4 && hour <= 11;
    case "中午":
      return hour >= 11 && hour <= 13;
    case "下午":
      return hour >= 13 && hour <= 18;
    case "晚上":
      return hour >= 17;
    default:
      return false;
  }
}

function bookingTimeHint(hint: string) {
  const text = normalizeTranscriptText(hint);
  const offset = relativeDays.get(text.slice(0, 2));
  if (offset === undefined) return;
  const parts = bookingTimePattern.exec(text.slice(2))?.groups;
  if (!parts) return;

  const day = taipeiDay.format(Date.now() + offset * 86_400_000);
  const period = parts.period;
  const hour = parseChineseNumber(parts.hour ?? parts.hh ?? "");
  const minute = parts.half
    ? 30
    : parseChineseNumber(parts.minute ?? parts.mm ?? "0");
  const scheduled = text.includes("預約");
  return (time: BookingInstant | null, mode: string | null) => {
    if (scheduled && mode !== "scheduled") return false;
    if (!time || taipeiDay.format(time.secondStartMs) !== day) return false;
    const at = taipeiClock(time.secondStartMs);
    const actual = at.getUTCHours();
    if (period && !matchesBookingPeriod(period, actual)) return false;
    if (hour === null) return true;
    if (at.getUTCMinutes() !== minute) return false;
    // A spoken 九點 can be 09:00 or 21:00. Keep both until all filters
    // intersect. An unqualified HH:mm is an explicit 24-hour clock.
    return (
      actual === hour ||
      (!!(parts.hour || period) && (actual % 12 || 12) === hour)
    );
  };
}

const bookingStatuses = new Set<string>([
  ...OWNED_ORDER_STATUSES,
  "active",
  "unknown",
]);

function assertValidScheduledWindowIso(
  pickupAt: string,
  nowMs = Date.now(),
):
  | { ok: true; requestedAtIso: string; windowEndIso: string }
  | { ok: false; message: string } {
  const requestedMs = Date.parse(pickupAt);
  if (!Number.isFinite(requestedMs)) {
    return {
      ok: false,
      message: "Scheduled pickup_at must be a valid ISO timestamp.",
    };
  }
  if (
    requestedMs <= nowMs + 5 * 60_000 ||
    requestedMs > nowMs + 30 * 24 * 60 * 60_000
  ) {
    return {
      ok: false,
      message:
        "Scheduled pickup time must be between 5 minutes and 30 days in the future.",
    };
  }
  return {
    ok: true,
    requestedAtIso: new Date(requestedMs).toISOString(),
    windowEndIso: new Date(requestedMs + 30 * 60_000).toISOString(),
  };
}

function buildRecoveredReceiptProjection(
  proposal: VoiceProposalRecord,
  receipt: VoiceOperationReceiptView,
): Record<string, unknown> {
  const resourceRef = receipt.resourceRef ?? null;
  const resourceField =
    proposal.effect === "create_customer_case" ||
    proposal.effect === "append_customer_case" ||
    proposal.effect === "submit_refund_review"
      ? "case_ref"
      : proposal.effect === "execute_policy_refund"
        ? "refund_ref"
        : proposal.effect === "schedule_callback"
          ? "callback_ref"
          : "booking_ref";
  return {
    effect: proposal.effect,
    operation_ref: receipt.operationRef ?? proposal.operationRef,
    task_ref: receipt.taskRef ?? proposal.taskRef,
    ...(resourceRef ? { [resourceField]: resourceRef } : {}),
    status:
      proposal.effect === "cancel_booking"
        ? "cancelled"
        : proposal.effect === "submit_refund_review"
          ? "review_submitted"
          : receipt.state,
    receipt_status: receipt.state,
    idempotent_replay: true,
  };
}

function maskPhone(phone: string): string {
  const trimmed = phone.trim();
  if (trimmed.length <= 4) return "****";
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-3)}`;
}

function hashPayload(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function unwrapComplaintCaseResult(result: unknown): { caseNo: string } {
  if (
    result &&
    typeof result === "object" &&
    "data" in result &&
    (result as { data?: unknown }).data &&
    typeof (result as { data: { caseNo?: unknown } }).data.caseNo === "string"
  ) {
    return (result as { data: { caseNo: string } }).data;
  }
  return result as { caseNo: string };
}

function parseCallbackWindowSchedule(rawWindow: unknown): {
  scheduledAt: string | null;
  dueAt: string | null;
} {
  if (typeof rawWindow !== "string") {
    return { scheduledAt: null, dueAt: null };
  }
  const trimmed = rawWindow.trim();
  if (!trimmed) {
    return { scheduledAt: null, dueAt: null };
  }
  const rangeParts = trimmed.split(/\s*(?:\.\.|\/|to|~|至)\s*/i);
  if (rangeParts.length === 2) {
    const startMs = Date.parse(rangeParts[0]!);
    const endMs = Date.parse(rangeParts[1]!);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return {
        scheduledAt: new Date(startMs).toISOString(),
        dueAt: new Date(endMs).toISOString(),
      };
    }
  }
  const singleMs = Date.parse(trimmed);
  if (Number.isFinite(singleMs)) {
    return {
      scheduledAt: new Date(singleMs).toISOString(),
      dueAt: new Date(singleMs + 30 * 60_000).toISOString(),
    };
  }
  return { scheduledAt: null, dueAt: null };
}

interface OrderRejection {
  ok: false;
  errorCode: VoiceToolErrorCode;
  message: string;
  suggestedNextActions?: VoiceAgentToolCall["name"][];
}

/** Both preview and commit derive the same inputs from server-owned stops.
 * Only the commit result can be written to the order. */
function changeQualification(
  currentOrder: OwnedOrderRecord,
  changes: Record<string, unknown>,
  updatedPickup: Record<string, unknown> | null,
  updatedDropoff: Record<string, unknown> | null,
  expectedScope: NonNullable<
    QualifyResolvedVoiceBookingCommand["expectedScope"]
  >,
):
  | OrderRejection
  | {
      ok: true;
      command: QualifyResolvedVoiceBookingCommand;
      scheduledTimingWindow: {
        requestedAtIso: string;
        windowEndIso: string;
      } | null;
    } {
  const changedTimingInput =
    changes.timing && typeof changes.timing === "object"
      ? (changes.timing as { mode?: string; pickup_at?: string })
      : null;
  let scheduledTimingWindow: {
    requestedAtIso: string;
    windowEndIso: string;
  } | null = null;
  if (
    changedTimingInput?.mode === "scheduled" &&
    changedTimingInput.pickup_at
  ) {
    const checkedWindow = assertValidScheduledWindowIso(
      String(changedTimingInput.pickup_at),
    );
    if (!checkedWindow.ok) {
      return {
        ok: false,
        errorCode: "PICKUP_NOT_SERVICEABLE",
        message: checkedWindow.message,
      };
    }
    scheduledTimingWindow = {
      requestedAtIso: checkedWindow.requestedAtIso,
      windowEndIso: checkedWindow.windowEndIso,
    };
  }
  const existingQualification = currentOrder.bookingQualification;
  const existingRequirements = currentOrder.bookingRequirements;
  if (!existingQualification || !existingRequirements) {
    return {
      ok: false,
      errorCode: "CAPABILITY_UNAVAILABLE",
      message:
        "Order is missing a qualification snapshot; cannot requalify this change.",
    };
  }
  const nextLuggageSize: "standard" | "oversized" | undefined =
    changes.luggage_size === "standard" || changes.luggage_size === "oversized"
      ? changes.luggage_size
      : undefined;
  const mergedRequirementsInput: Omit<
    BookingRequirements,
    "policyVersion" | "validationReference"
  > = {
    passengerCount:
      typeof changes.passenger_count === "number"
        ? changes.passenger_count
        : existingRequirements.passengerCount,
    luggageCount:
      typeof changes.luggage_count === "number"
        ? changes.luggage_count
        : existingRequirements.luggageCount,
    luggageSize: nextLuggageSize ?? existingRequirements.luggageSize,
    requiredCapabilities: Array.isArray(changes.required_capabilities)
      ? (changes.required_capabilities as BookingRequirements["requiredCapabilities"])
      : existingRequirements.requiredCapabilities,
    bookerContact: existingRequirements.bookerContact,
    passengerContact: existingRequirements.passengerContact,
    driverContactRole: existingRequirements.driverContactRole,
  };
  const mergedPickup: VoiceResolvedLocation = updatedPickup
    ? (updatedPickup as unknown as VoiceResolvedLocation)
    : existingQualification.pickup;
  const mergedDropoff: VoiceResolvedLocation = updatedDropoff
    ? (updatedDropoff as unknown as VoiceResolvedLocation)
    : existingQualification.dropoff;
  const mergedTimingMode: "on_demand" | "scheduled" =
    changedTimingInput?.mode === "scheduled" ||
    changedTimingInput?.mode === "on_demand"
      ? changedTimingInput.mode
      : existingQualification.timingMode;
  const mergedRequestedAtIso =
    mergedTimingMode === "on_demand"
      ? new Date().toISOString()
      : scheduledTimingWindow
        ? scheduledTimingWindow.requestedAtIso
        : existingQualification.requestedAt;
  return {
    ok: true,
    scheduledTimingWindow,
    command: {
      pickup: mergedPickup,
      dropoff: mergedDropoff,
      committedStops: {
        pickup: !updatedPickup,
        dropoff: !updatedDropoff,
        hadArea: !!existingQualification.serviceArea?.serviceAreaCodes?.length,
      },
      timingMode: mergedTimingMode,
      requestedAt: mergedRequestedAtIso,
      timeZone: "Asia/Taipei",
      requirements: mergedRequirementsInput,
      expectedScope,
    },
  };
}

function isClosedOrder(order: OwnedOrderRecord) {
  return order.status === "completed" || order.status === "cancelled";
}

/** The driver has departed, or the trip is under way, but it is not closed. */
function isJourneyUnderway(order: OwnedOrderRecord) {
  return !canPrepareVoiceChange(order) && !isClosedOrder(order);
}

// Workflow writes can move the status without raising aggregateVersion, so
// the status is judged on its own. Only a journey under way has something
// left for an agent to arrange.
function rejectUnchangeableOrder(
  order: OwnedOrderRecord,
): OrderRejection | null {
  if (
    order.status === "exception_hold" ||
    order.reservationHoldStatus === "exception_hold"
  ) {
    return {
      ok: false,
      errorCode: "ORDER_VERSION_CHANGED",
      message:
        "訂單目前在調度異常保留中，原單保留，無法直接修改，請轉人工協助。",
      suggestedNextActions: ["request_handoff"],
    };
  }
  if (canPrepareVoiceChange(order)) return null;
  return isJourneyUnderway(order)
    ? {
        ok: false,
        errorCode: "ORDER_VERSION_CHANGED",
        message: "司機已出發或行程進行中，原單保留，無法修改，請轉人工協助。",
        suggestedNextActions: ["request_handoff"],
      }
    : {
        ok: false,
        errorCode: "ORDER_VERSION_CHANGED",
        message: `訂單狀態為 ${order.status}，無法修改。`,
      };
}

function isOrderCancelableWindow(order: OwnedOrderRecord): {
  cancelable: boolean;
  feeMinor: number | null;
  feeKnown: boolean;
  policyNote: string;
} {
  if (isClosedOrder(order)) {
    return {
      cancelable: false,
      feeMinor: 0,
      feeKnown: true,
      policyNote: `訂單狀態為 ${order.status}，無法再次取消。`,
    };
  }
  if (order.dispatchSemantics === "reservation" && order.cancelableUntil) {
    const deadlineMs = Date.parse(order.cancelableUntil);
    if (Number.isFinite(deadlineMs) && Date.now() > deadlineMs) {
      return {
        cancelable: false,
        feeMinor: 0,
        feeKnown: true,
        policyNote: `已超過可免費取消截止時間（${order.cancelableUntil}），須由客服協調。`,
      };
    }
  }
  const rawFee = (order as unknown as Record<string, unknown>)
    .cancellationFeeMinor;
  if (typeof rawFee === "number" && Number.isFinite(rawFee)) {
    const feeMinor = Math.max(0, Math.trunc(rawFee));
    return {
      cancelable: true,
      feeMinor,
      feeKnown: true,
      policyNote:
        feeMinor > 0
          ? `依該產品取消條款，取消費用為 ${feeMinor} 元。`
          : "依目前訂單階段與產品政策，本次取消免收手續費。",
    };
  }
  return {
    cancelable: true,
    feeMinor: null,
    feeKnown: false,
    policyNote:
      "尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
  };
}

/**
 * Single authoritative domain tool execution port covering all 20 canonical
 * tools (Doc 3 §2 + contact_driver). Zero mock cancellation or hardcoded fees.
 */
export class VoiceDomainToolPorts implements VoiceToolDomainPorts {
  constructor(
    private readonly handoffPorts: VoiceHandoffToolPorts,
    private readonly geo: GeoService | undefined,
    private readonly dispatchProjection:
      | VoiceDispatchProjectionService
      | undefined,
    private readonly booking?: {
      sessions: VoiceSessionService;
      sessionRepository?: VoiceSessionRepository;
      contacts: VoiceContactService;
      repository: VoiceBookingRepository;
      drafts: VoiceBookingDraftService;
      confirmation: VoiceConfirmationService;
      credential: string;
      commands?: VoiceBookingCommandService;
    },
    private readonly pickupHints?: VoicePickupHints,
    private readonly knowledge?: {
      retrieval: PassengerKnowledgeRetrievalService;
      policy: VoicePolicyService;
      audit?: PassengerKnowledgeAuditSink;
    },
    private readonly domain?: CapacitySources & {
      locationService?: VoiceLocationService;
      ownedMobility?: OwnedMobilityService;
      ownedMobilityRepository?: OwnedMobilityRepository;
      complaints?: ComplaintService;
      paymentRefund?: PaymentRefundService;
      otp?: PassengerOtpService;
      callbacks?: VoiceCallbackService;
      handoffService?: VoiceHandoffService;
      maskedCallPort?: MaskedCallPort;
    },
  ) {}

  async executeToolCall(
    toolCall: VoiceAgentToolCall,
    context: {
      claims: VoiceCapabilityTokenClaims;
      trustedContext: TrustedExecutionContext;
      authorizedOrderIds: string[];
      verifiedCallScope?: {
        lineBindingId: string;
        resourceScope: {
          brandId: string;
          runtimeMapping: Record<string, unknown>;
        };
      } | null;
      signal: AbortSignal;
    },
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    context.signal.throwIfAborted();

    switch (toolCall.name) {
      case "request_handoff":
      case "get_handoff_status":
      case "cancel_handoff":
        return this.handoffPorts.executeHandoffTool(toolCall, {
          claims: context.claims,
          trustedContext: context.trustedContext,
          signal: context.signal,
        });

      case "search_service_knowledge":
        return this.handleSearchKnowledge(
          toolCall.args.query,
          context.claims.voiceSessionId,
          context.verifiedCallScope,
          corr,
          context.signal,
        );

      case "resolve_location":
        return this.handleResolveLocation(
          toolCall.args as ResolveLocationToolInput,
          context,
        );

      case "begin_identity_verification":
        return this.handleBeginIdentityVerification(toolCall.args, context);

      case "complete_identity_verification":
        return this.handleCompleteIdentityVerification(toolCall.args, context);

      case "list_bookings":
        return this.handleListBookings(toolCall.args, context);

      case "get_booking":
        return this.handleGetBooking(toolCall.args.booking_ref, context);

      case "prepare_booking":
        return this.handlePrepareBooking(toolCall.args, context);

      case "prepare_booking_change":
        return this.handlePrepareBookingChange(toolCall.args, context);

      case "prepare_booking_cancellation":
        return this.handlePrepareBookingCancellation(toolCall.args, context);

      case "present_confirmation":
        return this.handlePresentConfirmation(
          toolCall.args.proposal_ref,
          context,
        );

      case "respond_to_confirmation":
        return this.handleRespondToConfirmation(toolCall.args, context);

      case "get_operation_status":
        return this.handleGetOperationStatus(
          toolCall.args.operation_ref,
          context,
        );

      case "prepare_customer_case":
        return this.handlePrepareCustomerCase(toolCall.args, context);

      case "get_customer_case":
        return this.handleGetCustomerCase(toolCall.args, context);

      case "prepare_refund":
        return this.handlePrepareRefund(toolCall.args, context);

      case "prepare_callback":
        return this.handlePrepareCallback(toolCall.args, context);

      case "contact_driver":
        return this.handleContactDriver(toolCall.args, context);
    }
  }

  private ok(
    tool: VoiceAgentToolCall["name"],
    data: Record<string, unknown>,
    corr: string,
    suggestedNextActions?: VoiceAgentToolCall["name"][],
  ): VoiceToolExecutionResult {
    return {
      tool,
      outcome: "ok",
      data,
      ...(suggestedNextActions
        ? { suggested_next_actions: suggestedNextActions }
        : {}),
      correlation_ref: corr,
    };
  }

  private rejected(
    tool: VoiceAgentToolCall["name"],
    errorCode: VoiceToolErrorCode,
    message: string,
    corr: string,
    data: Record<string, unknown> = {},
    suggestedNextActions?: VoiceAgentToolCall["name"][],
  ): VoiceToolExecutionResult {
    return {
      tool,
      outcome: "rejected",
      error_code: errorCode,
      error_message: message,
      data,
      ...(suggestedNextActions
        ? { suggested_next_actions: suggestedNextActions }
        : {}),
      correlation_ref: corr,
    };
  }

  /**
   * Refuses an unusable pickup time before a summary is read out, so the
   * caller is asked again instead of agreeing to a trip the commit rejects.
   * The commit repeats the check: time passes while the caller decides.
   */
  private rejectUnusablePickupTime(
    tool: "prepare_booking" | "prepare_booking_change",
    timing:
      | Extract<
          VoiceAgentToolCall,
          { name: "prepare_booking" }
        >["args"]["timing"]
      | undefined,
    corr: string,
  ): VoiceToolExecutionResult | null {
    if (timing?.mode !== "scheduled") return null;
    const nowMs = Date.now();
    const checked = assertValidScheduledWindowIso(timing.pickup_at, nowMs);
    if (checked.ok) return null;
    const now = new Date(nowMs + 8 * 60 * 60_000)
      .toISOString()
      .replace(/\.\d+Z$/, "+08:00");
    return this.rejected(
      tool,
      "PICKUP_NOT_SERVICEABLE",
      `上車時間 ${timing.pickup_at} 無法預約，須在 5 分鐘後到 30 天內。現在是台北時間 ${now}。請重新詢問乘客上車的日期與時間，再用新的 pickup_at 呼叫 ${tool}。這不是地點或服務範圍的問題。`,
      corr,
      { reason: "pickup_time_out_of_range", current_time: now },
    );
  }

  private unavailable(
    tool: VoiceAgentToolCall["name"],
    message: string,
    corr: string,
    data: Record<string, unknown> = {},
    suggestedNextActions?: VoiceAgentToolCall["name"][],
  ): VoiceToolExecutionResult {
    return {
      tool,
      outcome: "unavailable",
      error_code: "CAPABILITY_UNAVAILABLE",
      error_message: message,
      data,
      ...(suggestedNextActions
        ? { suggested_next_actions: suggestedNextActions }
        : {}),
      correlation_ref: corr,
    };
  }

  // The next step offered to the model must follow the currently available
  // delivery channels, not just the existence of the begin_identity_verification
  // tool: suggesting it when no method is connected only sends the caller into
  // a guaranteed CAPABILITY_UNAVAILABLE retry instead of a real alternative.
  private identityVerificationNextActions(
    availableMethods: readonly string[],
  ): VoiceAgentToolCall["name"][] {
    return availableMethods.length > 0
      ? ["begin_identity_verification", "request_handoff"]
      : ["request_handoff"];
  }

  private async handleSearchKnowledge(
    query: string,
    voiceSessionId: string,
    verifiedCallScope:
      | {
          lineBindingId: string;
          resourceScope: {
            brandId: string;
            runtimeMapping: Record<string, unknown>;
          };
        }
      | null
      | undefined,
    corr: string,
    signal: AbortSignal,
  ): Promise<VoiceToolExecutionResult> {
    if (!this.knowledge) {
      return this.unavailable(
        "search_service_knowledge",
        "Passenger knowledge service is unavailable.",
        corr,
      );
    }
    const audit = this.knowledge.audit ?? defaultPassengerKnowledgeAuditSink;
    const correlationId = randomUUID();
    const auditedQuery =
      this.knowledge.policy.maskSensitiveData(query).maskedText;
    const scope = deriveTrustedPassengerKnowledgeScope(
      verifiedCallScope,
      new Date(),
    );
    if (!scope) {
      audit({
        query: auditedQuery,
        decision: "out_of_scope",
        sourceVersions: [],
        correlationId,
        voiceSessionId,
      });
      return this.ok(
        "search_service_knowledge",
        { status: "out_of_scope", evidence: [], correlationId },
        corr,
      );
    }
    signal.throwIfAborted();
    const result = await this.knowledge.retrieval.search(query, scope);
    signal.throwIfAborted();
    const sanitized = sanitizePassengerKnowledgeToolResult(result);
    audit({
      query: auditedQuery,
      decision: sanitized.status,
      sourceVersions: sourceVersionsOf(result),
      correlationId,
      voiceSessionId,
    });
    return this.ok(
      "search_service_knowledge",
      { ...sanitized, correlationId },
      corr,
    );
  }

  private async handleResolveLocation(
    input: ResolveLocationToolInput,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    completesMissedSelect = false,
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const locService =
      this.domain?.locationService ??
      (this.geo ? new VoiceLocationService(this.geo) : undefined);
    const repo = this.booking?.repository;
    if (!locService || !repo) {
      return this.unavailable(
        "resolve_location",
        "Location resolution service is unavailable.",
        corr,
      );
    }
    let rejectionVersion: number | undefined;
    const store: ConversationalLocationStore = {
      findLocationTaskByRef: (ref) =>
        repo.findLocationTaskByRef(
          ref,
        ) as Promise<ConversationalLocationTaskState | null>,
      recordRejection: async (row) => {
        const saved = await store.upsertLocationTask(row);
        rejectionVersion = saved?.resolutionVersion;
        return saved;
      },
      upsertLocationTask: async (row) => {
        // No geo IO is pending. Serialize the CAS and retirement of the old
        // proposal/slot with prepare, present and respond under the call lock.
        const save = async (tx?: VoiceQueryExecutor) => {
          const sid = row.voiceSessionId;
          if (tx) {
            const live = await repo.findSessionById(sid, tx, true);
            const versionMismatch =
              !!live &&
              live.sessionVersion !== context.trustedContext.sessionVersion &&
              (context.trustedContext.providerConnectionGeneration > 1 ||
                live.sessionVersion < context.trustedContext.sessionVersion ||
                (await this.hasDialogueSnapshot(sid)));
            if (
              !live ||
              live.controlOwner !== "ai" ||
              live.dialogState === "closed" ||
              live.voiceSessionId !== context.claims.voiceSessionId ||
              versionMismatch ||
              live.inputEpoch !== context.trustedContext.inputEpoch ||
              live.leaseEpoch !== context.claims.leaseEpoch ||
              live.resourceScopeId !== context.claims.resourceScopeId ||
              live.routeProfileVersion !== context.claims.routeProfileVersion ||
              !["active", "handoff_wait"].includes(
                resolveSessionConversationMode(live),
              )
            )
              throw new Error("Location session changed");
          }
          context.signal.throwIfAborted();
          const next = tx ? await this.withEarlierRejections(row, tx) : row;
          // The caller may have turned the place down through another search
          // while geo was asked. That does not change this row's version.
          if (completesMissedSelect && selectsRejectedPlace(next)) return null;
          if (
            tx &&
            repo instanceof VoiceBookingRepository &&
            next.expectedVersion !== undefined &&
            next.expectedVersion === rejectionVersion
          ) {
            // recordRejection already advanced the version for this edit. Take
            // that step back in this transaction: the media worker only follows
            // an edit that takes a single one.
            const { rowCount } = await tx.query(
              `UPDATE voice.location_task
               SET resolution_version = resolution_version - 1
               WHERE location_task_ref = $1 AND voice_session_id = $2
                 AND resolution_version = $3`,
              [next.locationTaskRef, sid, next.expectedVersion],
            );
            if (rowCount !== 1) return null;
            next.expectedVersion -= 1;
          }
          const saved = await repo.upsertLocationTask(next, tx);
          if (saved && tx) {
            const intent = (await repo.listSessionIntents(sid, tx)).find(
              (i) => i.taskRef === saved.taskRef,
            );
            if (
              intent &&
              isDraftIntent(intent) &&
              (intent.effect === "create_booking" ||
                intent.effect === "change_booking")
            ) {
              await repo.invalidateProposalsForTask(sid, saved.taskRef, tx);
              await tx.query(
                `UPDATE voice.confirmation SET state = 'invalidated'
                 WHERE voice_session_id = $1 AND intent_id = $2
                   AND state IN ('readback_playing', 'awaiting_answer')`,
                [sid, intent.intentId],
              );
            }
          }
          context.signal.throwIfAborted();
          return saved as ConversationalLocationTaskState | null;
        };
        const useLocationTx =
          Boolean(repo.isEnabled?.()) &&
          (!(repo instanceof VoiceBookingRepository) ||
            repo.upsertLocationTask ===
              VoiceBookingRepository.prototype.upsertLocationTask ||
            repo.withTransaction !==
              VoiceBookingRepository.prototype.withTransaction);
        return useLocationTx ? repo.withTransaction(save) : save();
      },
    };
    const hints = this.pickupHints
      ? await this.pickupHints(context.claims.voiceSessionId).catch(() => [])
      : [];
    const hintAddresses = hints
      .map((h) =>
        typeof h.address === "string"
          ? h.address
          : (h.address?.address ?? h.label ?? ""),
      )
      .filter((s): s is string => s.length > 0);
    const runtimeMapping =
      context.verifiedCallScope?.resourceScope.runtimeMapping;
    const productKind =
      runtimeMapping?.runtimeProfileCode === "av_pilot"
        ? "autonomous"
        : "ordinary_taxi";
    const approvedAutonomousZoneIds = Array.isArray(
      runtimeMapping?.approvedPickupZones,
    )
      ? runtimeMapping.approvedPickupZones.map((z) => String(z))
      : undefined;

    // Bind the per-call Google Destinations budget to the gateway-verified
    // call identity (never a tool argument) before any geo provider request.
    const geoCallScope = new GeoCallScope(
      new VoiceGeoCallBudget(this.booking?.sessionRepository, {
        claims: context.claims,
        ...(context.verifiedCallScope !== undefined
          ? { verifiedCallScope: context.verifiedCallScope }
          : {}),
      }),
    );
    const outcome = await withGeoCallScope(geoCallScope, () =>
      locService.executeConversationalResolve({
        voiceSessionId: context.claims.voiceSessionId,
        input,
        store,
        productKind,
        ...(approvedAutonomousZoneIds ? { approvedAutonomousZoneIds } : {}),
        pickupHints: hintAddresses,
        completesMissedSelect,
      }),
    );
    if (
      input.mode === "select" &&
      outcome.errorCode === "ORDER_VERSION_CHANGED"
    ) {
      const selected = await this.repeatedSelection(input, context);
      if (selected) return this.ok("resolve_location", selected, corr);
    }
    return {
      tool: "resolve_location",
      outcome: outcome.outcome,
      ...(outcome.errorCode ? { error_code: outcome.errorCode } : {}),
      data: outcome.data,
      ...(outcome.suggestedNextActions
        ? { suggested_next_actions: [...outcome.suggestedNextActions] }
        : {}),
      correlation_ref: corr,
    };
  }

  // A select advances resolution_version, so repeating the same call fails its
  // own version check. Return the selection it already made, and write nothing.
  // A candidate_ref is minted per candidate list: while it is still the
  // selected one, no refine, re-search or other choice has happened since.
  // Once a proposal uses the selection, an old select stays rejected.
  private async repeatedSelection(
    input: Extract<ResolveLocationToolInput, { mode: "select" }>,
    { claims }: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<Record<string, unknown> | undefined> {
    const row = await this.booking!.repository.findLocationTaskByRef(
      input.location_task_ref,
    );
    if (
      !row ||
      row.voiceSessionId !== claims.voiceSessionId ||
      row.field !== input.field ||
      row.selectedCandidateRef !== input.candidate_ref ||
      input.expected_resolution_version >= row.resolutionVersion ||
      !validSelection(row)
    )
      return;
    const points = row.candidates.find(
      (c) => c.candidate_ref === input.candidate_ref,
    )?.pickup_point_options;
    const options = Array.isArray(points) ? points : [];
    // Without a pickup point the original call would have asked for one.
    if (
      input.pickup_point_ref
        ? row.pickupPlan?.pickupPointRef !== input.pickup_point_ref
        : options.length > 1
    )
      return;
    if (await this.isProposedStop(claims.voiceSessionId, row.locationRef!))
      return;
    return {
      task_ref: row.taskRef,
      location_task_ref: row.locationTaskRef,
      field: row.field,
      resolution_version: row.resolutionVersion,
      current_clues: row.currentClues,
      resolution_state: row.resolutionState,
      location_ref: row.locationRef,
      location_kind: row.locationKind,
      pickup_point_options: options,
      operational_status: row.operationalStatus,
      unresolved_constraints: [],
      expires_at: row.expiresAt,
      idempotent_replay: true,
    };
  }

  /** A new search result or selection clears or replaces the row's
   * location_ref. An expired selection keeps it. */
  private async isReplacedStop(sid: string, locationRef: string) {
    if (await this.findLocationByLocationRef(sid, locationRef)) return false;
    return this.booking!.repository.withTransaction(async (tx) => {
      const { rows } = await tx.query<{ location_task_ref: string }>(
        `SELECT location_task_ref FROM voice.location_task
         WHERE voice_session_id = $1 AND location_ref = $2`,
        [sid, locationRef],
      );
      return rows.length === 0;
    });
  }

  private async isProposedStop(sid: string, locationRef: string) {
    const repo = this.booking!.repository;
    return repo.withTransaction(async (tx) => {
      for (const intent of await repo.listSessionIntents(sid, tx))
        for (const version of await this.proposalVersions(tx, intent)) {
          const proposal = await repo.findProposalByRef(
            version.proposal_ref,
            tx,
          );
          if (proposal?.locationEvidenceRefs.includes(locationRef)) return true;
        }
      return false;
    });
  }

  /** Keeps what the caller turned down for this stop in this call. A new search
   * starts another row, or empties the record of the row it reuses. A select
   * that brings a rejected place back keeps the mark as well: after another
   * search, the server still asks before choosing it. Runs under the session
   * lock, before the row is overwritten. */
  private async withEarlierRejections<
    T extends {
      voiceSessionId: string;
      field: StopField;
      rejectedCandidateRefs: string[];
    },
  >(row: T, tx: VoiceQueryExecutor): Promise<T> {
    const { rows } = await tx.query<{ rejected_candidate_refs: unknown }>(
      `SELECT rejected_candidate_refs FROM voice.location_task
       WHERE voice_session_id = $1 AND field = $2`,
      [row.voiceSessionId, row.field],
    );
    const rejected = new Set(row.rejectedCandidateRefs);
    for (const { rejected_candidate_refs: entries } of rows)
      for (const entry of Array.isArray(entries) ? entries.map(String) : []) {
        const prefix = [REJECTED_PLACE, TURNED_DOWN_EARLIER].find((p) =>
          entry.startsWith(p),
        );
        const place = prefix && entry.slice(prefix.length);
        if (place && !rejected.has(REJECTED_PLACE + place))
          rejected.add(TURNED_DOWN_EARLIER + place);
      }
    return { ...row, rejectedCandidateRefs: [...rejected] };
  }

  /** The search this call last worked on for a stop. An older search for the
   * same stop has been superseded by whatever the caller said next. */
  private async currentLocationTask(sid: string, field: StopField) {
    const repo = this.booking!.repository;
    if (!repo.isEnabled?.()) return null;
    return repo.withTransaction(async (tx) => {
      const { rows } = await tx.query<{ location_task_ref: string }>(
        `SELECT location_task_ref FROM voice.location_task
         WHERE voice_session_id = $1 AND field = $2
         ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
        [sid, field],
      );
      const ref = rows[0]?.location_task_ref;
      const row = ref ? await repo.findLocationTaskByRef(ref, tx) : null;
      return row?.voiceSessionId === sid && row.field === field ? row : null;
    });
  }

  /** What the model has to do for a stop without a usable location_ref.
   * next_call is a complete resolve_location call except for the arguments
   * listed in fill, which only the conversation can supply. */
  private nextLocationStep(
    field: StopField,
    row: VoiceLocationTaskRecord | null,
    ref: string,
    failedSelect?: VoiceToolExecutionResult,
  ): Record<string, unknown> {
    const nextCall = (
      args: Record<string, unknown>,
      fill: readonly string[] = [],
    ) => ({
      next_call: { name: "resolve_location", args: { field, ...args } },
      ...(fill.length ? { fill } : {}),
    });
    const search = {
      status: "search_required",
      ...nextCall({ mode: "search" }, ["description"]),
    };
    if (!row) return search;
    if (validSelection(row))
      return {
        status: "already_selected",
        location_task_ref: row.locationTaskRef,
        resolution_version: row.resolutionVersion,
        location_ref: row.locationRef,
        expires_at: row.expiresAt,
      };
    const edit = {
      location_task_ref: row.locationTaskRef,
      expected_resolution_version: row.resolutionVersion,
    };
    // select can renew an expired list only through a stable place identity.
    const open = openCandidates(row).filter(
      (c) => unexpired(row) || c.placeId || c.providerCandidateId,
    );
    const named =
      open.length === 1 ? open[0] : open.find((c) => c.candidate_ref === ref);
    const points = named?.pickup_point_options;
    const choosePoint = Array.isArray(points) && points.length > 1;
    const details = {
      status: "details_required",
      operational_status:
        failedSelect?.data.operational_status ?? row.operationalStatus,
      unresolved_constraints:
        failedSelect?.data.unresolved_constraints ??
        row.pickupPlan?.unresolvedConstraints ??
        [],
      ...nextCall({ mode: "refine", ...edit }, ["description", "clue_updates"]),
    };
    const choice = (c: Record<string, unknown>) => ({
      candidate_ref: c.candidate_ref,
      label: c.label,
      region: c.region,
      ...(turnedDownEarlier(row, c) ? { turned_down_earlier: true } : {}),
    });
    if (
      ["needs_input", "ineligible"].includes(row.operationalStatus) ||
      // The provider no longer vouches for this candidate. Repeating the
      // same select cannot succeed.
      (!choosePoint &&
        (failedSelect?.outcome === "needs_input" ||
          failedSelect?.error_code === "LOCATION_AMBIGUOUS"))
    )
      return details;
    // A new search may find the place the caller just turned down. A refine
    // of this list leaves it out.
    if (open.length === 0)
      return row.rejectedCandidateRefs.length ? details : search;
    if (!named)
      return {
        status: "candidate_choice_required",
        candidates: open.map(choice),
        ...nextCall({ mode: "select", ...edit }, ["candidate_ref"]),
      };
    if (turnedDownEarlier(row, named))
      return {
        status: "caller_confirmation_required",
        candidates: [choice(named)],
        ...(choosePoint ? { pickup_point_options: points } : {}),
        ...nextCall({ mode: "select", ...edit }, [
          "candidate_ref",
          ...(choosePoint ? ["pickup_point_ref"] : []),
        ]),
      };
    return {
      status: choosePoint ? "candidate_choice_required" : "select_required",
      label: named.label,
      ...(choosePoint ? { pickup_point_options: points } : {}),
      ...nextCall(
        { mode: "select", ...edit, candidate_ref: named.candidate_ref },
        choosePoint ? ["pickup_point_ref"] : [],
      ),
    };
  }

  private unusableLocation(
    tool: "prepare_booking" | "prepare_booking_change",
    locations: Partial<Record<StopField, Record<string, unknown>>>,
    corr: string,
    errorCode: VoiceToolErrorCode = "LOCATION_AMBIGUOUS",
  ) {
    const steps = Object.values(locations);
    const hasStatus = (status: string) =>
      steps.some((step) => step.status === status);
    const resolveBeforeRetry = Object.entries(locations)
      .filter(([, step]) => !step.location_ref)
      .map(([field]) => field);
    // Gemini Live receives this result as its function response. Keep the
    // instructions in sync with next_call, including a search with no ID yet.
    const guidance = [
      "location_ref 無效或已過期。這次未產生提案，不可用原參數重試、捏造或沿用 proposal_ref，也不可呼叫 present_confirmation。",
      resolveBeforeRetry.length > 0 &&
        `下一步對 ${resolveBeforeRetry.join("、")} 逐一呼叫 resolve_location。照 data.locations 各自的 next_call.args 傳送，只補 fill 列出的欄位。沒有 fill 就直接執行，不要重問。`,
      hasStatus("search_required") &&
        "search_required 請用來電者已說的地點填入 description，先用 mode=search 重新查詢。",
      hasStatus("candidate_choice_required") &&
        "candidate_choice_required 請先問清楚候選地點或接送點，不要自行挑選。",
      hasStatus("details_required") &&
        "details_required 請先問缺少的線索，再用 mode=refine 更新。",
      hasStatus("caller_confirmation_required") &&
        "caller_confirmation_required 表示來電者曾否決此地，須先取得明確肯定才能選取，否則依回答用 mode=refine 修正。",
      resolveBeforeRetry.length > 0 &&
        "候選明確後用 mode=select，帶入最新的 candidate_ref、location_task_ref，並將 resolution_version 填入 expected_resolution_version。只用選取成功回傳的 data.location_ref。",
      hasStatus("already_selected") &&
        "already_selected 只用該地點在本次回應中的 location_ref。",
      `取得所需的有效 location_ref 後才重試 ${tool}。只有成功回傳 proposal_ref 並指示確認時，才能用該值呼叫 present_confirmation。`,
    ]
      .filter(Boolean)
      .join("");
    return this.rejected(
      tool,
      errorCode,
      guidance,
      corr,
      {
        proposal_created: false,
        resolve_before_retry: resolveBeforeRetry,
        locations,
      },
      resolveBeforeRetry.length ? ["resolve_location"] : [tool],
    );
  }

  /**
   * VOICE-LOCATION-SELECT-MISSED-20261223: a model that searched both stops
   * but skipped mode=select used to be rejected until the call ran out of
   * turns. Make the missed select here when nothing is left to choose, through
   * the same handler as an explicit one: provider re-resolution, product and
   * stopping rules, version check and session lock all apply. The caller still
   * hears both full addresses and has to confirm before an order exists.
   *
   * A select that fails, or takes longer than MISSED_SELECT_BUDGET_MS, is
   * answered with a rejection. The media worker ends the call when
   * prepare_booking has no definite outcome, and nothing was proposed yet.
   * Throws only once the turn itself was cancelled.
   */
  private async usableBookingStops(
    args: Extract<VoiceAgentToolCall, { name: "prepare_booking" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    completeSelection: boolean,
  ) {
    const sid = context.claims.voiceSessionId;
    const corr = context.trustedContext.executionRef;
    const refs = {
      pickup: args.pickup_location_ref,
      dropoff: args.dropoff_location_ref,
    };
    const resolved = {
      pickup: await this.findLocationByLocationRef(sid, refs.pickup),
      dropoff: await this.findLocationByLocationRef(sid, refs.dropoff),
    };
    const missing = (["pickup", "dropoff"] as const).filter(
      (field) => !resolved[field],
    );
    const selected: Record<string, unknown>[] = [];
    const reject = async (
      failed: Partial<Record<StopField, VoiceToolExecutionResult>> = {},
    ) => {
      const locations: Partial<Record<StopField, Record<string, unknown>>> = {};
      for (const field of missing)
        locations[field] = this.nextLocationStep(
          field,
          await this.currentLocationTask(sid, field),
          refs[field],
          failed[field],
        );
      return this.unusableLocation(
        "prepare_booking",
        locations,
        corr,
        Object.values(failed).find(
          (result) => result.error_code === "PICKUP_NOT_SERVICEABLE",
        )?.error_code,
      );
    };

    // Settle both stops before writing either one.
    const pending: {
      field: StopField;
      row: VoiceLocationTaskRecord;
      candidateRef: string;
    }[] = [];
    for (const field of missing) {
      const row = completeSelection
        ? await this.currentLocationTask(sid, field)
        : null;
      if (!row) return reject();
      // The model did select, then sent the search result it came from.
      if (
        validSelection(row) &&
        [row.locationTaskRef, row.taskRef, row.selectedCandidateRef].includes(
          refs[field],
        )
      ) {
        refs[field] = row.locationRef!;
        continue;
      }
      const candidate = missedSelection(row, refs[field]);
      if (!candidate) return reject();
      // A select without a needed pickup point fails. Find out before the
      // other stop is written.
      const options = candidate.pickup_point_options;
      const points = Array.isArray(options) ? options : [];
      const point = field === "pickup" ? args.pickup_point_ref : undefined;
      if (
        point
          ? !points.some((p) => p.pickup_point_ref === point)
          : points.length > 1
      )
        return reject();
      pending.push({
        field,
        row,
        candidateRef: String(candidate.candidate_ref),
      });
    }
    if (pending.length) {
      // Both at once: two slow provider answers in a row can outlast the turn.
      const budget = new AbortController();
      const spent = new Promise<undefined>((resolve) =>
        budget.signal.addEventListener("abort", () => resolve(undefined), {
          once: true,
        }),
      );
      const timer = setTimeout(() => budget.abort(), MISSED_SELECT_BUDGET_MS);
      const attempt = {
        ...context,
        // Also stops a late provider answer from being written.
        signal: AbortSignal.any([context.signal, budget.signal]),
      };
      const results = await Promise.all(
        pending.map(({ field, row, candidateRef }) =>
          Promise.race([
            spent,
            this.handleResolveLocation(
              {
                mode: "select",
                field,
                location_task_ref: row.locationTaskRef,
                expected_resolution_version: row.resolutionVersion,
                candidate_ref: candidateRef,
                ...(field === "pickup" && args.pickup_point_ref
                  ? { pickup_point_ref: args.pickup_point_ref }
                  : {}),
              },
              attempt,
              true,
            ).catch(() => undefined),
          ]),
        ),
      ).finally(() => clearTimeout(timer));
      context.signal.throwIfAborted();
      const failed: Partial<Record<StopField, VoiceToolExecutionResult>> = {};
      for (const [i, { field, row }] of pending.entries()) {
        const result = results[i];
        if (result?.outcome !== "ok") {
          if (result) failed[field] = result;
          continue;
        }
        refs[field] = String(result.data.location_ref);
        selected.push({
          field,
          location_task_ref: row.locationTaskRef,
          resolution_version: result.data.resolution_version,
          location_ref: refs[field],
          expires_at: result.data.expires_at,
        });
      }
      if (selected.length < pending.length) return reject(failed);
    }
    const [pickupLoc, dropoffLoc] = [
      resolved.pickup ??
        (await this.findLocationByLocationRef(sid, refs.pickup)),
      resolved.dropoff ??
        (await this.findLocationByLocationRef(sid, refs.dropoff)),
    ];
    if (!pickupLoc || !dropoffLoc) return reject();
    return {
      args: {
        ...args,
        pickup_location_ref: refs.pickup,
        dropoff_location_ref: refs.dropoff,
      },
      pickupLoc,
      dropoffLoc,
      selected,
    };
  }

  private async handleBeginIdentityVerification(
    args: Extract<
      VoiceAgentToolCall,
      { name: "begin_identity_verification" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const sid = context.claims.voiceSessionId;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "begin_identity_verification",
        "Verification storage unavailable.",
        corr,
      );
    }
    const otpService = this.domain?.otp;
    if (!otpService || typeof otpService.request !== "function") {
      return this.unavailable(
        "begin_identity_verification",
        "OTP verification service unavailable.",
        corr,
        { available_methods: availableVoiceIdentityMethods(otpService) },
        ["request_handoff"],
      );
    }

    if (typeof repo.findSessionById === "function") {
      const session = await repo.findSessionById(sid);
      const modeCheck = this.checkSessionAllowsVerificationPurpose(
        session,
        args.purpose,
      );
      if (!modeCheck.ok) {
        return this.rejected(
          "begin_identity_verification",
          modeCheck.errorCode,
          modeCheck.message,
          corr,
          modeCheck.data,
        );
      }
    }

    let destination = "";
    if (args.target.kind === "claimed_contact") {
      destination = args.target.phone;
    } else {
      const targetContactRef = args.target.contact_ref;
      const grants = await repo.listActiveIdentityGrants(sid);
      const matched = grants.find((g) => g.contactRef === targetContactRef);
      const verifiedContact = matched
        ? await this.resolveVerifiedContactDestination(
            repo,
            sid,
            targetContactRef,
          )
        : null;
      if (!matched || !verifiedContact) {
        return this.rejected(
          "begin_identity_verification",
          "RESOURCE_NOT_ACCESSIBLE",
          "Unmasked verified contact destination is not available in this session.",
          corr,
        );
      }
      if (
        matched.purpose === "callback_contact" &&
        args.purpose !== "callback_contact"
      ) {
        return this.rejected(
          "begin_identity_verification",
          "RESOURCE_NOT_ACCESSIBLE",
          "Callback-only contact reference cannot be escalated to booking, case, or refund access.",
          corr,
        );
      }
      destination = verifiedContact.phone;
    }

    const dbBacked =
      typeof repo.isEnabled === "function" ? repo.isEnabled() : false;
    const encryptionKey = resolveDialogueSnapshotEncryptionKey();
    if (dbBacked && !encryptionKey) {
      return this.unavailable(
        "begin_identity_verification",
        "Identity challenge encryption is unconfigured.",
        corr,
      );
    }

    // Only methods backed by a currently connected delivery channel may proceed;
    // an unsupported or momentarily unavailable method must be reported honestly
    // rather than silently falling through to SMS while still recording the
    // requested label (see voice-identity-otp-delivery.ts).
    const delivery = await deliverVoiceIdentityOtp(
      otpService,
      args.method,
      destination,
    );
    if (!delivery.ok) {
      const available = availableVoiceIdentityMethods(otpService);
      const nextActions = this.identityVerificationNextActions(available);
      if (delivery.reason === "request_rejected") {
        // The connected SMS channel itself refused this specific
        // destination (e.g. a landline cannot receive SMS at all), not a
        // wrong/expired code. Offer a real alternative instead of a dead end.
        return this.unavailable(
          "begin_identity_verification",
          "This phone number cannot receive an SMS verification code (for example, a landline). Ask for a mobile number that can receive SMS, or offer a live-agent handoff.",
          corr,
          { available_methods: available },
          nextActions,
        );
      }
      if (
        delivery.reason === "unsupported_method" ||
        delivery.reason === "sms_unavailable"
      ) {
        return this.unavailable(
          "begin_identity_verification",
          delivery.reason === "unsupported_method"
            ? `Verification method "${args.method}" has no connected delivery channel.`
            : "SMS delivery is currently unavailable.",
          corr,
          { available_methods: available },
          nextActions,
        );
      }
      // A genuinely transient delivery failure (provider timeout, malformed
      // response) rather than a destination/method rejection. The channel
      // itself may still be usable, so offer the same retry/handoff guidance
      // instead of a dead-end message with no next step.
      return this.unavailable(
        "begin_identity_verification",
        "Failed to dispatch OTP challenge. Please try again or offer a live-agent handoff.",
        corr,
        { available_methods: available },
        nextActions,
      );
    }

    const method = delivery.method;
    const challengeRef = `chal_${randomUUID().slice(0, 12)}`;
    const otpChallenge = delivery.challenge;
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const maskedDestination = maskPhone(destination);
    const challengeRecord: PendingVerificationChallenge = {
      challengeRef,
      voiceSessionId: sid,
      purpose: args.purpose,
      method,
      otpChallenge,
      destination,
      maskedDestination,
      expiresAt,
      resourceRefs: [],
    };

    const repoAny = repo as unknown as {
      appendApplicationEvent?: VoiceBookingRepository["appendApplicationEvent"];
    };
    if (
      encryptionKey &&
      typeof repoAny.appendApplicationEvent === "function" &&
      (dbBacked ||
        typeof (repo as unknown as { listApplicationEvents?: unknown })
          .listApplicationEvents === "function")
    ) {
      const sealed = encryptDialogueSnapshotContent(
        challengeRecord,
        encryptionKey,
        `${sid}:${challengeRef}`,
      );
      await repoAny.appendApplicationEvent({
        eventRef: `evt_${randomUUID().slice(0, 12)}`,
        voiceSessionId: sid,
        operationRef: challengeRef,
        causationRef: corr,
        eventType: IDENTITY_CHALLENGE_ISSUED_EVENT,
        publicProjection: {
          challenge_ref: challengeRef,
          purpose: args.purpose,
          method,
          masked_destination: maskedDestination,
          expires_at: expiresAt,
          sealed_payload: {
            keyVersion: sealed.keyVersion,
            nonce: sealed.nonce.toString("base64"),
            ciphertext: sealed.ciphertext.toString("base64"),
            authTag: sealed.authTag.toString("base64"),
          },
        },
        occurredAt: new Date().toISOString(),
      });
    } else {
      getRepoChallengeMap(repo).set(`${sid}:${challengeRef}`, challengeRecord);
    }

    return this.ok(
      "begin_identity_verification",
      {
        challenge_ref: challengeRef,
        purpose: args.purpose,
        method,
        masked_destination: maskedDestination,
        expires_at: expiresAt,
      },
      corr,
      ["complete_identity_verification"],
    );
  }

  private async handleCompleteIdentityVerification(
    args: Extract<
      VoiceAgentToolCall,
      { name: "complete_identity_verification" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const sid = context.claims.voiceSessionId;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "complete_identity_verification",
        "Verification storage unavailable.",
        corr,
      );
    }
    const otpService = this.domain?.otp;
    if (!otpService || typeof otpService.verify !== "function") {
      return this.unavailable(
        "complete_identity_verification",
        "OTP verification service unavailable.",
        corr,
      );
    }

    const challenge = await this.loadPendingChallenge(
      repo,
      sid,
      args.challenge_ref,
    );
    if (
      !challenge ||
      challenge.voiceSessionId !== sid ||
      Date.parse(challenge.expiresAt) <= Date.now()
    ) {
      return this.rejected(
        "complete_identity_verification",
        "IDENTITY_REQUIRED",
        "Verification code is invalid or expired.",
        corr,
      );
    }
    // A challenge issued under a prior release can carry a method label
    // (voice_otp/callback_otp/agent_assisted) that was never actually backed
    // by its own delivery channel — it was silently routed through SMS and
    // recorded under the requested label. Honoring it now would still mint a
    // grant that misrepresents how the caller was really verified, so any
    // method not currently implemented must be re-verified from scratch
    // rather than accepted here, even if its underlying SMS code is correct.
    if (
      !(IMPLEMENTED_VERIFICATION_METHODS as readonly string[]).includes(
        challenge.method,
      )
    ) {
      const available = availableVoiceIdentityMethods(otpService);
      return this.rejected(
        "complete_identity_verification",
        "IDENTITY_REQUIRED",
        "This verification method is no longer supported. Please start a new verification.",
        corr,
        { available_methods: available },
        this.identityVerificationNextActions(available),
      );
    }

    if (typeof repo.findSessionById === "function") {
      const session = await repo.findSessionById(sid);
      const modeCheck = this.checkSessionAllowsVerificationPurpose(
        session,
        challenge.purpose,
      );
      if (!modeCheck.ok) {
        return this.rejected(
          "complete_identity_verification",
          modeCheck.errorCode,
          modeCheck.message,
          corr,
          modeCheck.data,
        );
      }
    }

    try {
      await otpService.verify(
        {
          provider: "phone",
          target: challenge.destination,
          code: args.code.trim(),
          challenge: challenge.otpChallenge,
        },
        null,
      );
    } catch {
      return this.rejected(
        "complete_identity_verification",
        "IDENTITY_REQUIRED",
        "Verification code is invalid or expired.",
        corr,
      );
    }

    await this.consumePendingChallenge(repo, sid, args.challenge_ref, corr);

    const isCallbackOnly = challenge.purpose === "callback_contact";
    let grantPlans: Array<{
      actorRole: "passenger" | "booker" | "callback_recipient";
      allowedResourceRefs: string[];
    }> = [
      {
        actorRole: isCallbackOnly ? "callback_recipient" : "passenger",
        allowedResourceRefs: [],
      },
    ];
    if (!isCallbackOnly) {
      const authService = new VoiceBookingAuthorizationService(
        repo,
        this.domain?.ownedMobilityRepository,
      );
      const dbBackedRepo =
        typeof repo.isEnabled === "function" &&
        repo.isEnabled() &&
        typeof (repo as unknown as { withTransaction?: unknown })
          .withTransaction === "function";
      const dbBackedOwnedRepo =
        typeof this.domain?.ownedMobilityRepository?.isEnabled === "function" &&
        this.domain.ownedMobilityRepository.isEnabled();
      const fallbackOrders =
        !dbBackedRepo &&
        !dbBackedOwnedRepo &&
        typeof this.domain?.ownedMobility?.listOrdersForRead === "function"
          ? await this.domain.ownedMobility
              .listOrdersForRead(undefined, {
                createdSince: new Date(
                  Date.now() -
                    DEFAULT_HISTORICAL_ORDER_LOOKBACK_DAYS * 86_400_000,
                ),
              })
              .catch(() => [])
          : undefined;
      const resolved =
        await authService.resolveAuthorizedHistoricalOrdersForVerifiedPhone({
          voiceSessionId: sid,
          resourceScopeId: context.claims.resourceScopeId,
          verifiedPhone: challenge.destination,
          purpose: challenge.purpose,
          verifiedScopeFallback:
            context.verifiedCallScope?.resourceScope ?? null,
          ...(this.domain?.ownedMobilityRepository
            ? { ownedMobilityRepository: this.domain.ownedMobilityRepository }
            : {}),
          ...(fallbackOrders ? { fallbackOrders } : {}),
        });
      const rolePlans: typeof grantPlans = [];
      if (resolved.orderIdsByRole.passenger.length > 0) {
        rolePlans.push({
          actorRole: "passenger",
          allowedResourceRefs: resolved.orderIdsByRole.passenger,
        });
      }
      if (resolved.orderIdsByRole.booker.length > 0) {
        rolePlans.push({
          actorRole: "booker",
          allowedResourceRefs: resolved.orderIdsByRole.booker,
        });
      }
      if (rolePlans.length > 0) {
        grantPlans = rolePlans;
      }
    }

    const normalizedSubjectPhone =
      normalizePhoneForOwnershipMatch(challenge.destination) ||
      challenge.destination;
    const subjectRef = isCallbackOnly
      ? null
      : `pax_${hashPayload(normalizedSubjectPhone).slice(0, 12)}`;
    const contactRef = `cref_${randomUUID().slice(0, 12)}`;
    const expiresAt = new Date(Date.now() + 1_800_000).toISOString();
    const createPlannedGrants = async (tx?: VoiceQueryExecutor) => {
      const created = [];
      for (const plan of grantPlans) {
        const grantRef = `grant_${randomUUID().slice(0, 12)}`;
        const grantInput = {
          grantRef,
          voiceSessionId: sid,
          purpose: challenge.purpose,
          subjectRef,
          actorRole: plan.actorRole,
          contactRef,
          maskedDestination: challenge.maskedDestination,
          verifiedMethod: challenge.method,
          accountVerified: !isCallbackOnly,
          allowedResourceRefs: plan.allowedResourceRefs,
          expiresAt,
        };
        const stored = tx
          ? await repo.createIdentityGrant(grantInput, tx)
          : await repo.createIdentityGrant(grantInput);
        created.push(stored);
      }
      return created;
    };
    const dbBackedForGrantTx =
      typeof repo.isEnabled === "function" &&
      repo.isEnabled() &&
      typeof (repo as unknown as { withTransaction?: unknown })
        .withTransaction === "function";
    const txResult = dbBackedForGrantTx
      ? await repo.withTransaction(async (tx) => {
          await tx.query(
            "SELECT voice_session_id FROM voice.session WHERE voice_session_id = $1 FOR UPDATE",
            [sid],
          );
          const liveSession = await repo.findSessionById(sid, tx);
          const modeCheck = this.checkSessionAllowsVerificationPurpose(
            liveSession,
            challenge.purpose,
          );
          if (!modeCheck.ok) {
            return { ok: false as const, check: modeCheck };
          }
          return {
            ok: true as const,
            grants: await createPlannedGrants(tx),
          };
        })
      : await (async () => {
          if (typeof repo.findSessionById === "function") {
            const liveSession = await repo.findSessionById(sid);
            const modeCheck = this.checkSessionAllowsVerificationPurpose(
              liveSession,
              challenge.purpose,
            );
            if (!modeCheck.ok) {
              return { ok: false as const, check: modeCheck };
            }
          }
          return {
            ok: true as const,
            grants: await createPlannedGrants(),
          };
        })();
    if (!txResult.ok) {
      return this.rejected(
        "complete_identity_verification",
        txResult.check.errorCode,
        txResult.check.message,
        corr,
        txResult.check.data,
      );
    }
    const createdGrants = txResult.grants;
    const primaryGrant = createdGrants[0]!;
    await this.storeVerifiedContactDestination(
      repo,
      sid,
      contactRef,
      challenge.destination,
      corr,
    );

    return this.ok(
      "complete_identity_verification",
      {
        grant_ref: primaryGrant.grantRef,
        ...(createdGrants.length > 1
          ? {
              grant_refs: createdGrants.map((g) => g.grantRef),
              grants: createdGrants.map((g) => ({
                grant_ref: g.grantRef,
                actor_role: g.actorRole,
              })),
            }
          : {}),
        purpose: primaryGrant.purpose,
        actor_role: primaryGrant.actorRole,
        contact_ref: primaryGrant.contactRef,
        masked_destination: primaryGrant.maskedDestination,
        account_verified: primaryGrant.accountVerified,
        expires_at: primaryGrant.expiresAt,
      },
      corr,
    );
  }

  private async loadPendingChallenge(
    repo: VoiceBookingRepository,
    sid: string,
    challengeRef: string,
  ): Promise<PendingVerificationChallenge | null> {
    const repoAny = repo as unknown as {
      listApplicationEvents?: VoiceBookingRepository["listApplicationEvents"];
    };
    const encryptionKey = resolveDialogueSnapshotEncryptionKey();
    if (encryptionKey && typeof repoAny.listApplicationEvents === "function") {
      const events = await repoAny.listApplicationEvents(sid, 0);
      const consumed = events.some(
        (ev) =>
          ev.eventType === IDENTITY_CHALLENGE_CONSUMED_EVENT &&
          ev.operationRef === challengeRef,
      );
      if (consumed) return null;
      const issued = [...events]
        .reverse()
        .find(
          (ev) =>
            ev.eventType === IDENTITY_CHALLENGE_ISSUED_EVENT &&
            ev.operationRef === challengeRef,
        );
      const sealed = parseSealedEventPayload(
        issued?.publicProjection?.sealed_payload,
      );
      if (sealed) {
        try {
          return decryptDialogueSnapshotContent(
            {
              keyVersion: sealed.keyVersion,
              nonce: Buffer.from(sealed.nonce, "base64"),
              ciphertext: Buffer.from(sealed.ciphertext, "base64"),
              authTag: Buffer.from(sealed.authTag, "base64"),
            },
            (version) =>
              version === encryptionKey.version ? encryptionKey.key : null,
            `${sid}:${challengeRef}`,
          ) as PendingVerificationChallenge;
        } catch {
          return null;
        }
      }
    }
    return getRepoChallengeMap(repo).get(`${sid}:${challengeRef}`) ?? null;
  }

  private async consumePendingChallenge(
    repo: VoiceBookingRepository,
    sid: string,
    challengeRef: string,
    corr: string,
  ): Promise<void> {
    getRepoChallengeMap(repo).delete(`${sid}:${challengeRef}`);
    const dbBacked =
      typeof repo.isEnabled === "function" ? repo.isEnabled() : false;
    const repoAny = repo as unknown as {
      appendApplicationEvent?: VoiceBookingRepository["appendApplicationEvent"];
    };
    if (
      typeof repoAny.appendApplicationEvent === "function" &&
      (dbBacked ||
        (resolveDialogueSnapshotEncryptionKey() !== null &&
          typeof (repo as unknown as { listApplicationEvents?: unknown })
            .listApplicationEvents === "function"))
    ) {
      await repoAny.appendApplicationEvent({
        eventRef: `evt_${randomUUID().slice(0, 12)}`,
        voiceSessionId: sid,
        operationRef: challengeRef,
        causationRef: corr,
        eventType: IDENTITY_CHALLENGE_CONSUMED_EVENT,
        publicProjection: { challenge_ref: challengeRef },
        occurredAt: new Date().toISOString(),
      });
    }
  }

  private async storeVerifiedContactDestination(
    repo: VoiceBookingRepository,
    sid: string,
    contactRef: string,
    phone: string,
    corr: string,
  ): Promise<void> {
    const dbBacked =
      typeof repo.isEnabled === "function" ? repo.isEnabled() : false;
    const encryptionKey = resolveDialogueSnapshotEncryptionKey();
    const repoAny = repo as unknown as {
      appendApplicationEvent?: VoiceBookingRepository["appendApplicationEvent"];
    };
    if (
      encryptionKey &&
      typeof repoAny.appendApplicationEvent === "function" &&
      (dbBacked ||
        typeof (repo as unknown as { listApplicationEvents?: unknown })
          .listApplicationEvents === "function")
    ) {
      const sealed = encryptDialogueSnapshotContent(
        { contactRef, phone },
        encryptionKey,
        `${sid}:${contactRef}`,
      );
      await repoAny.appendApplicationEvent({
        eventRef: `evt_${randomUUID().slice(0, 12)}`,
        voiceSessionId: sid,
        operationRef: contactRef,
        causationRef: corr,
        eventType: IDENTITY_CONTACT_VERIFIED_EVENT,
        publicProjection: {
          contact_ref: contactRef,
          masked_destination: maskPhone(phone),
          sealed_payload: {
            keyVersion: sealed.keyVersion,
            nonce: sealed.nonce.toString("base64"),
            ciphertext: sealed.ciphertext.toString("base64"),
            authTag: sealed.authTag.toString("base64"),
          },
        },
        occurredAt: new Date().toISOString(),
      });
      return;
    }
    getRepoVerifiedContactMap(repo).set(`${sid}:${contactRef}`, phone);
  }

  private async resolveVerifiedContactDestination(
    repo: VoiceBookingRepository,
    sid: string,
    contactRef: string,
    tx?: VoiceQueryExecutor,
  ): Promise<{ phone: string; eventRef: string | null } | null> {
    const encryptionKey = resolveDialogueSnapshotEncryptionKey();
    const repoAny = repo as unknown as {
      listApplicationEvents?: VoiceBookingRepository["listApplicationEvents"];
    };
    if (encryptionKey && typeof repoAny.listApplicationEvents === "function") {
      const events = await repoAny.listApplicationEvents(sid, 0, tx);
      const matched = [...events]
        .reverse()
        .find(
          (ev) =>
            ev.eventType === IDENTITY_CONTACT_VERIFIED_EVENT &&
            ev.operationRef === contactRef,
        );
      const sealed = parseSealedEventPayload(
        matched?.publicProjection?.sealed_payload,
      );
      if (matched && sealed) {
        try {
          const decrypted = decryptDialogueSnapshotContent(
            {
              keyVersion: sealed.keyVersion,
              nonce: Buffer.from(sealed.nonce, "base64"),
              ciphertext: Buffer.from(sealed.ciphertext, "base64"),
              authTag: Buffer.from(sealed.authTag, "base64"),
            },
            (version) =>
              version === encryptionKey.version ? encryptionKey.key : null,
            `${sid}:${contactRef}`,
          ) as { contactRef?: unknown; phone?: unknown };
          if (
            decrypted?.contactRef === contactRef &&
            typeof decrypted.phone === "string" &&
            decrypted.phone.trim()
          ) {
            return { phone: decrypted.phone, eventRef: matched.eventRef };
          }
        } catch {
          return null;
        }
      }
    }
    const phone = getRepoVerifiedContactMap(repo).get(`${sid}:${contactRef}`);
    return phone ? { phone, eventRef: null } : null;
  }

  private async handleListBookings(
    args: Extract<VoiceAgentToolCall, { name: "list_bookings" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    if (context.authorizedOrderIds.length === 0) {
      const repo = this.booking?.repository;
      const hasActiveBookingGrant =
        repo && typeof repo.listActiveIdentityGrants === "function"
          ? (
              await repo.listActiveIdentityGrants(
                context.claims.voiceSessionId,
                "booking_access",
              )
            ).some(
              (g) =>
                g.purpose === "booking_access" &&
                !g.revokedAt &&
                (!g.expiresAt || Date.parse(g.expiresAt) > Date.now()),
            )
          : false;
      if (!hasActiveBookingGrant) {
        const available = availableVoiceIdentityMethods(this.domain?.otp);
        return {
          tool: "list_bookings",
          outcome: "needs_identity",
          error_code: "IDENTITY_REQUIRED",
          error_message:
            "No bookings are bound to this call yet; complete identity verification to look up historical bookings.",
          data: {
            bookings: [],
            available_methods: available,
          },
          suggested_next_actions:
            this.identityVerificationNextActions(available),
          correlation_ref: corr,
        };
      }
    }

    const clarify = (message: string): VoiceToolExecutionResult => ({
      tool: "list_bookings",
      outcome: "needs_input",
      error_message: message,
      data: { bookings: [] },
      suggested_next_actions: ["list_bookings"],
      correlation_ref: corr,
    });
    const from =
      args.from === undefined
        ? undefined
        : bookingQueryBoundary(args.from, "from");
    const to =
      args.to === undefined ? undefined : bookingQueryBoundary(args.to, "to");
    if (
      from === null ||
      to === null ||
      (from && to && compareBookingInstants(from, to) >= 0)
    )
      return clarify("Please clarify the booking date or time range.");

    const status =
      args.status === "已取消"
        ? "cancelled"
        : args.status === "已完成"
          ? "completed"
          : args.status?.toLowerCase();
    if (status !== undefined && !bookingStatuses.has(status)) {
      return clarify("Please clarify the booking status.");
    }
    const hint = args.hint;
    const matchesTime = hint && bookingTimeHint(hint);
    const items = [];
    for (const orderId of context.authorizedOrderIds) {
      let order: OwnedOrderRecord | undefined;
      try {
        order = await this.domain?.ownedMobility?.getOrderForRead(orderId);
      } catch (error) {
        // A partial read can make an ambiguous hint look unique. Only a
        // confirmed missing order can be ruled out without reading its fields.
        const missing =
          error instanceof ApiRequestError &&
          error.getStatus() === 404 &&
          error.code === "ORDER_NOT_FOUND";
        if (!missing && (hint || status || args.from || args.to)) {
          return {
            ...this.unavailable(
              "list_bookings",
              "Unable to check all bookings. Please retry.",
              corr,
              { bookings: [] },
            ),
            retryable: true,
          };
        }
      }
      if (hint && !order) continue;
      const pickup = bookingPickupTime(order ?? null);
      const time = pickup.requested_at
        ? bookingInstant(pickup.requested_at)
        : null;
      if (from && (!time || compareBookingInstants(time, from) < 0)) continue;
      if (to && (!time || compareBookingInstants(time, to) >= 0)) continue;
      if (hint) {
        const matches = matchesTime
          ? matchesTime(time, pickup.timing_mode)
          : orderId === hint ||
            order?.pickup?.address?.includes(hint) ||
            order?.dropoff?.address?.includes(hint);
        if (!matches) continue;
      }
      // Dispatch projection can require another database transaction.
      if (status && order && order.status !== status) continue;
      const proj = this.dispatchProjection
        ? await this.dispatchProjection
            .projectDispatch(orderId)
            .catch(() => null)
        : null;
      const projectedStatus = order?.status ?? (proj ? "active" : "unknown");
      if (!order && status && projectedStatus !== status) continue;
      items.push({
        time,
        booking: {
          booking_ref: orderId,
          status: projectedStatus,
          dispatch_announcement: proj?.announcement ?? null,
          pickup_address: order?.pickup?.address ?? null,
          dropoff_address: order?.dropoff?.address ?? null,
          ...pickup,
        },
      });
    }
    if (hint && items.length !== 1) {
      return clarify(VOICE_BOOKING_LOOKUP_GUIDANCE);
    }
    items.sort((a, b) => {
      if (a.time && b.time) {
        const byTime = compareBookingInstants(b.time, a.time);
        if (byTime) return byTime;
      } else if (a.time || b.time) {
        return a.time ? -1 : 1;
      }
      const left = a.booking.booking_ref;
      const right = b.booking.booking_ref;
      return left < right ? -1 : left > right ? 1 : 0;
    });
    return this.ok(
      "list_bookings",
      { bookings: items.map((item) => item.booking) },
      corr,
    );
  }

  private async handleGetBooking(
    bookingRef: string,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    if (!context.authorizedOrderIds.includes(bookingRef)) {
      return this.rejected(
        "get_booking",
        "RESOURCE_NOT_ACCESSIBLE",
        "The requested booking is not accessible under this session.",
        corr,
      );
    }
    const order = this.domain?.ownedMobility
      ? await this.domain.ownedMobility
          .getOrderForRead(bookingRef)
          .catch(() => null)
      : null;
    const proj = this.dispatchProjection
      ? await this.dispatchProjection
          .projectDispatch(bookingRef)
          .catch(() => null)
      : null;
    if (!order && !proj) {
      return this.rejected(
        "get_booking",
        "RESOURCE_NOT_ACCESSIBLE",
        "The requested booking is not accessible under this session.",
        corr,
      );
    }
    return this.ok(
      "get_booking",
      {
        booking_ref: bookingRef,
        status: order?.status ?? "active",
        order_version: order?.aggregateVersion ?? 1,
        ...(order && order.orderId === bookingRef
          ? {
              replacement_task_ref: replacementTaskRef(
                context.claims.voiceSessionId,
                order,
              ),
            }
          : {}),
        service_product_code: order?.serviceProductCode ?? null,
        passenger_count: order?.bookingRequirements?.passengerCount ?? null,
        luggage_count: order ? originalLuggageCount(order) : null,
        luggage_size: order?.bookingRequirements?.luggageSize ?? null,
        required_capabilities:
          order?.bookingRequirements?.requiredCapabilities ?? null,
        dispatch_announcement: proj?.announcement ?? null,
        pickup_address: order?.pickup?.address ?? null,
        dropoff_address: order?.dropoff?.address ?? null,
        ...bookingPickupTime(order),
        data_as_of: new Date().toISOString(),
      },
      corr,
    );
  }

  private async handleContactDriver(
    args: Extract<VoiceAgentToolCall, { name: "contact_driver" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!context.authorizedOrderIds.includes(args.booking_ref)) {
      return this.rejected(
        "contact_driver",
        "RESOURCE_NOT_ACCESSIBLE",
        "The requested booking is not accessible under this session.",
        corr,
        {},
        ["begin_identity_verification", "request_handoff"],
      );
    }
    if (repo && typeof repo.isEnabled === "function" && repo.isEnabled()) {
      const auth = await new VoiceBookingAuthorizationService(
        repo,
        this.domain?.ownedMobilityRepository,
      ).resolveOrderMutationAuthorization({
        voiceSessionId: context.claims.voiceSessionId,
        resourceScopeId: context.claims.resourceScopeId,
        orderId: args.booking_ref,
      });
      if (!auth.authorized) {
        return this.rejected(
          "contact_driver",
          "RESOURCE_NOT_ACCESSIBLE",
          "The requested booking is not accessible under this session.",
          corr,
          {},
          ["begin_identity_verification", "request_handoff"],
        );
      }
    }

    let order: Awaited<
      ReturnType<OwnedMobilityService["getOrderForRead"]>
    > | null = null;
    if (this.domain?.ownedMobility) {
      try {
        order = await this.domain.ownedMobility.getOrderForRead(
          args.booking_ref,
        );
      } catch (err) {
        if (err instanceof ApiRequestError && err.getStatus() === 404) {
          order = null;
        } else {
          return {
            tool: "contact_driver",
            outcome: "unavailable",
            error_code: "CAPABILITY_UNAVAILABLE",
            error_message:
              "目前暫時無法讀取訂單資料，無法確認是否已派車，請稍後重試或轉接人工客服協助。",
            retryable: true,
            data: {
              booking_ref: args.booking_ref,
              driver_assigned: null,
              contact_status: "order_lookup_failed",
              masked_call_available: false,
            },
            suggested_next_actions: ["get_booking", "request_handoff"],
            correlation_ref: corr,
          };
        }
      }
    }
    if (!order) {
      return this.rejected(
        "contact_driver",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order not found.",
        corr,
      );
    }

    if (isClosedOrder(order)) {
      return this.rejected(
        "contact_driver",
        "ORDER_VERSION_CHANGED",
        "此訂單已結束或已取消，無法直接聯絡司機；如有遺失物或後續需求可建立客服案件或轉接人工。",
        corr,
        {
          booking_ref: order.orderId,
          status: order.status,
          driver_assigned: false,
          contact_status: "order_closed",
        },
        ["prepare_customer_case", "request_handoff"],
      );
    }

    if (
      typeof this.domain?.ownedMobility
        ?.resolvePersistedPassengerAssignmentDisclosure !== "function"
    ) {
      return {
        tool: "contact_driver",
        outcome: "unavailable",
        error_code: "CAPABILITY_UNAVAILABLE",
        error_message:
          "目前暫時無法確認此訂單的司機派車狀態，無法直接聯絡司機。請稍後重試，或由人工客服協助查詢與聯繫。",
        retryable: true,
        data: {
          booking_ref: order.orderId,
          driver_assigned: null,
          contact_status: "assignment_lookup_unavailable",
          masked_call_available: false,
        },
        suggested_next_actions: ["get_booking", "request_handoff"],
        correlation_ref: corr,
      };
    }

    let assignment: Awaited<
      ReturnType<
        OwnedMobilityService["resolvePersistedPassengerAssignmentDisclosure"]
      >
    >;
    try {
      assignment =
        await this.domain.ownedMobility.resolvePersistedPassengerAssignmentDisclosure(
          order.orderId,
        );
    } catch {
      return {
        tool: "contact_driver",
        outcome: "unavailable",
        error_code: "CAPABILITY_UNAVAILABLE",
        error_message:
          "目前暫時無法確認此訂單的司機派車狀態，無法直接聯絡司機。請稍後重試，或由人工客服協助查詢與聯繫。",
        retryable: true,
        data: {
          booking_ref: order.orderId,
          driver_assigned: null,
          contact_status: "assignment_lookup_failed",
          masked_call_available: false,
        },
        suggested_next_actions: ["get_booking", "request_handoff"],
        correlation_ref: corr,
      };
    }
    if (!assignment || !assignment.driver?.driverId) {
      return this.unavailable(
        "contact_driver",
        "目前尚未指派司機，無法直接聯絡司機。您可稍後再查詢派車進度，或由人工客服協助。",
        corr,
        {
          booking_ref: order.orderId,
          driver_assigned: false,
          contact_status: "no_driver_assigned",
          masked_call_available: false,
        },
        ["get_booking", "request_handoff"],
      );
    }

    const maskedCallPort = this.domain?.maskedCallPort;
    if (!maskedCallPort?.isAvailable()) {
      return this.unavailable(
        "contact_driver",
        "目前尚未開通隱碼直撥司機服務，無法直接轉接司機，可為您轉接人工客服協助聯繫。",
        corr,
        {
          booking_ref: order.orderId,
          assignment_id: assignment.assignmentId,
          driver_assigned: true,
          contact_status: "masked_call_not_provisioned",
          masked_call_available: false,
        },
        ["request_handoff"],
      );
    }

    try {
      // Deliberately identifier-only: raw driver phone never enters API/LLM/logs.
      const session = await maskedCallPort.createSession(
        {
          orderId: order.orderId,
          assignmentId: assignment.assignmentId,
          driverId: assignment.driver.driverId,
          passengerSubjectRef: context.claims.voiceSessionId,
        },
        { requestId: corr },
      );
      const nowIso = new Date().toISOString();
      if (repo && typeof repo.appendApplicationEvent === "function") {
        await repo
          .appendApplicationEvent({
            eventRef: `evt_driver_contact_${randomUUID()}`,
            voiceSessionId: context.claims.voiceSessionId,
            causationRef: corr,
            eventType: "driver_contact_session_created",
            publicProjection: {
              booking_ref: order.orderId,
              assignment_id: assignment.assignmentId,
              contact_mode: "masked_call",
              provider_name: session.providerName,
              expires_at: session.expiresAt,
              reason: args.reason ?? null,
            },
            occurredAt: nowIso,
          })
          .catch(() => undefined);
      }
      return this.ok(
        "contact_driver",
        {
          booking_ref: order.orderId,
          assignment_id: assignment.assignmentId,
          driver_assigned: true,
          contact_status: "masked_session_ready",
          contact_mode: "masked_call",
          masked_contact_uri: session.contactUri,
          expires_at: session.expiresAt,
          provider_name: session.providerName,
          reason: args.reason ?? null,
          data_as_of: nowIso,
        },
        corr,
      );
    } catch {
      return {
        tool: "contact_driver",
        outcome: "unavailable",
        error_code: "CAPABILITY_UNAVAILABLE",
        error_message:
          "隱碼通話服務暫時無法建立司機連線，請稍後重試或轉接人工客服協助。",
        retryable: true,
        data: {
          booking_ref: order.orderId,
          assignment_id: assignment.assignmentId,
          driver_assigned: true,
          contact_status: "masked_call_provider_error",
          masked_call_available: false,
        },
        suggested_next_actions: ["request_handoff"],
        correlation_ref: corr,
      };
    }
  }

  private async hasDialogueSnapshot(sid: string): Promise<boolean> {
    try {
      const restore = this.booking?.sessions?.getDialogueSnapshotRestoration;
      if (typeof restore === "function") {
        const { snapshot } = await restore.call(this.booking!.sessions, sid);
        return snapshot !== null;
      }
      const findLatest =
        this.booking?.sessionRepository?.findLatestDialogueSnapshot;
      if (typeof findLatest === "function") {
        return (
          (await findLatest.call(this.booking!.sessionRepository, sid)) !== null
        );
      }
      return false;
    } catch {
      return true;
    }
  }

  private async readSessionTasks(
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ) {
    const { claims, trustedContext: trusted } = context;
    const sid = claims.voiceSessionId;
    const restore = this.booking?.sessions?.getDialogueSnapshotRestoration;
    if (typeof restore !== "function") {
      if (trusted.providerConnectionGeneration > 1) return;
      const latest =
        await this.booking?.sessionRepository?.findLatestDialogueSnapshot?.(
          sid,
        );
      return latest ? undefined : null;
    }
    const { session, snapshot } = await restore.call(
      this.booking!.sessions,
      sid,
    );
    const tasks = snapshot?.content.tasks;
    if (snapshot === null) return null;
    if (
      !snapshot ||
      !tasks?.length ||
      snapshot.voiceSessionId !== sid ||
      session.voiceSessionId !== sid ||
      trusted.voiceSessionId !== sid ||
      session.sessionVersion !== trusted.sessionVersion ||
      session.resourceScopeId !== claims.resourceScopeId ||
      session.leaseEpoch !== claims.leaseEpoch ||
      session.routeProfileVersion !== claims.routeProfileVersion ||
      session.controlOwner !== "ai" ||
      session.dialogState === "closed" ||
      session.leaseEpoch !== trusted.leaseEpoch ||
      session.resourceScopeId !== trusted.resourceScopeId ||
      session.routeProfileVersion !== trusted.routeProfileVersion ||
      session.inputEpoch !== trusted.inputEpoch ||
      snapshot.sessionVersion > session.sessionVersion ||
      snapshot.inputEpoch > session.inputEpoch ||
      !(Date.parse(snapshot.retentionExpiresAt) > Date.now())
    )
      return;

    return { session, snapshot, tasks };
  }

  // location_ref is not unique in V0147. Lock and verify the single
  // current selection before the first intent write, including on wire one.
  private async selectedStopOwners(
    tx: VoiceQueryExecutor,
    sid: string,
    stops: SelectedStops,
    allowDirectSeeded = false,
  ) {
    const owners = [];
    for (const field of ["pickup", "dropoff"] as const) {
      const ref = stops[`${field}_location_ref`];
      if (!ref) continue;
      const { rows } = await tx.query<{ location_task_ref: string }>(
        `SELECT location_task_ref FROM voice.location_task
         WHERE voice_session_id = $1 AND location_ref = $2 FOR SHARE`,
        [sid, ref],
      );
      if (rows.length !== 1) return;
      const key = rows[0]!.location_task_ref;
      const row = await this.booking!.repository.findLocationTaskByRef(key, tx);
      if (
        !row ||
        row.voiceSessionId !== sid ||
        row.locationTaskRef !== key ||
        row.field !== field ||
        row.locationRef !== ref ||
        !validSelection(row, allowDirectSeeded) ||
        (field === "pickup" &&
          stops.pickup_point_ref &&
          row.pickupPlan?.pickupPointRef !== stops.pickup_point_ref)
      )
        return;
      owners.push(row);
    }
    return owners;
  }

  // A provider event identifies a proposal, never the durable action. An
  // existing operation may predate the current task-based allocation rule.
  private async savePreparedProposal(
    tool: keyof typeof prepareTaskKinds,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    input: PrepareInput,
    stops?: SelectedStops,
  ): Promise<VoiceProposalRecord | VoiceToolExecutionResult> {
    const { repository: repo } = this.booking!;
    const { claims, trustedContext: trusted, signal } = context;
    const { voiceSessionId: sid } = claims;
    const {
      operationRef: newOperation,
      action,
      targetResourceType,
      targetResourceRef,
      ...details
    } = input;
    const { effect } = details;
    const implicitBooking =
      tool === "prepare_booking" && stops && !stops.task_ref;
    const kind = prepareTaskKinds[tool];
    const generation = trusted.providerConnectionGeneration ?? 0;
    const proposalRef = this.deterministicRef(
      "prop",
      sid,
      tool,
      JSON.stringify([generation, trusted.executionRef]),
    );
    const shorten = READBACK_REMEDY[tool];
    const { passengerInstructions, changes } = details.payload as {
      passengerInstructions?: string | null;
      changes?: { passenger_instructions?: string };
    };
    // The caller would hear silence instead of this summary.
    if (estimateReadbackMs(details.authoritativeReadback) > MAX_READBACK_MS)
      return {
        tool,
        outcome: "needs_input",
        error_message:
          "這份確認摘要太長，無法在一次覆誦內播完，尚未建立提案。" +
          (shorten
            ? `請來電者${shorten.how}，再準備一次；無法縮短時請轉人工。`
            : "請轉人工協助。"),
        data: { reason: "readback_too_long" },
        suggested_next_actions: [
          // An instruction is shortened in the next call, without a new location.
          ...((passengerInstructions ?? changes?.passenger_instructions)
            ? [tool]
            : []),
          ...(shorten ? [shorten.next] : []),
          "request_handoff",
        ],
        correlation_ref: trusted.executionRef,
      };
    // VOICE-PREPARE-BOOKING-TASK-BINDING-20261216: when prepare_booking's
    // pickup/dropoff stops do not already share one still-unbound task, the
    // caller retrying the identical prepare_booking call (as happened in
    // hosted run 49733750833) only ever gets the same rejection again. Name
    // the one concrete step the current worker can actually carry out --
    // no passenger input, address, phone, internal ref or exception detail.
    const taskBindingConflict = () =>
      this.rejected(
        tool,
        "RESOURCE_NOT_ACCESSIBLE",
        "These two locations do not belong to the same unsubmitted booking. Call resolve_location to search and select again for the location that needs correcting, then retry prepare_booking with its new location_ref. If you already have a prepare_booking result, pass that result's task_ref instead.",
        trusted.executionRef,
        {},
        ["resolve_location"],
      );
    const conflict = () =>
      tool === "prepare_booking"
        ? taskBindingConflict()
        : this.rejected(
            tool,
            "RESOURCE_NOT_ACCESSIBLE",
            "Cannot bind the proposal to an unsubmitted action in this session.",
            trusted.executionRef,
          );
    const matchesIntent = (intent: VoiceIntentRecord, operationRef: string) =>
      intent.voiceSessionId === sid &&
      intent.taskRef === details.taskRef &&
      intent.operationRef === operationRef &&
      intent.action === action &&
      intent.effect === effect &&
      (tool === "prepare_booking"
        ? isUnboundBooking(intent)
        : !intent.boundOrderId &&
          (intent.targetResourceType ?? null) ===
            (targetResourceType ?? null) &&
          (intent.targetResourceRef ?? null) === (targetResourceRef ?? null));
    const save = async (
      operationRef: string,
      tx?: VoiceQueryExecutor,
      existing?: VoiceIntentRecord,
      prior?: VoiceProposalRecord,
    ) => {
      signal.throwIfAborted();
      const intent = await repo.createOrGetTaskIntent(
        {
          voiceSessionId: sid,
          taskRef: details.taskRef,
          operationRef,
          action,
          effect,
          targetResourceType: targetResourceType ?? null,
          targetResourceRef: targetResourceRef ?? null,
        },
        tx,
      );
      if (
        !matchesIntent(intent, operationRef) ||
        (existing && existing.intentId !== intent.intentId) ||
        (tx && !isDraftIntent(intent))
      )
        return conflict();

      signal.throwIfAborted();
      const proposal = await repo.createProposal(
        {
          ...details,
          proposalRef,
          voiceSessionId: sid,
          intentId: intent.intentId,
          operationRef,
          proposalVersion: (prior?.proposalVersion ?? 0) + 1,
        },
        tx,
      );
      // ON CONFLICT reads the stored proposal. A retry cannot extend its
      // deadline, alter its payload or make a retired confirmation current.
      if (
        proposal.voiceSessionId !== sid ||
        proposal.intentId !== intent.intentId ||
        proposal.taskRef !== details.taskRef ||
        proposal.operationRef !== operationRef ||
        proposal.effect !== effect ||
        proposal.proposalRef !== proposalRef ||
        proposal.payloadHash !== details.payloadHash ||
        proposal.authoritativeReadback !== details.authoritativeReadback ||
        proposal.policyVersion !== details.policyVersion ||
        (proposal.identityGrantRef ?? null) !==
          (details.identityGrantRef ?? null)
      )
        return conflict();
      if (
        !(Date.parse(proposal.expiresAt) > Date.now()) ||
        ["expired", "invalidated", "consumed", "confirmed"].includes(
          proposal.status,
        )
      )
        return this.rejected(
          tool,
          "PROPOSAL_EXPIRED",
          "Prepare again with a fresh tool event.",
          trusted.executionRef,
        );
      if (tx && prior && prior.proposalRef !== proposalRef) {
        if (prior.status !== "expired" && prior.status !== "invalidated") {
          await repo.updateProposalStatus(prior.proposalId, "invalidated", tx);
        }
        await tx.query(
          `UPDATE voice.confirmation SET state = 'invalidated'
           WHERE voice_session_id = $1 AND intent_id = $2 AND proposal_id = $3
             AND state IN ('readback_playing', 'awaiting_answer')`,
          [sid, intent.intentId, prior.proposalId],
        );
      }
      signal.throwIfAborted();
      return proposal;
    };

    const waitingCallback =
      tool === "prepare_callback" &&
      (details.payload.replaceHandoffRef || details.payload.waitingHandoffRef);
    let firstGenerationReplay = false;
    let initialWrite = false;
    let replayIntent: string | undefined;
    if (generation <= 1) {
      // The first wire can edit an existing task too. Only a new operation
      // without an event collision can use the initial allocation path.
      const intents = await repo.listSessionIntents?.(sid);
      const existing = intents
        ? intents.find(
            (i) =>
              i.taskRef === details.taskRef || i.operationRef === newOperation,
          )
        : await repo.findIntentByOperationRef?.(sid, newOperation);
      const event = await repo.findProposalByRef?.(proposalRef);
      if (event && (!existing || event.intentId !== existing.intentId)) {
        // An implicit correction kept the original operation. Check the
        // stored event against that intent once we hold the call lock.
        if (existing || !implicitBooking || event.voiceSessionId !== sid)
          return conflict();
        replayIntent = event.intentId;
      }
      // Booking comparisons always require the stored trip set. A replay
      // for another tool may arrive before its first snapshot is written.
      firstGenerationReplay = tool !== "prepare_booking" && !!event;
      // A historical lookup can also carry create_owned_order. Only a
      // durable booking operation can own a trip receipt.
      const priorTrip =
        tool === "prepare_booking" &&
        intents?.some(
          (i) =>
            i.operationRef &&
            (i.status === "committed" || isDraftIntent(i)) &&
            (i.action === action || i.effect === effect),
        );
      // On the first wire, create and append are independent actions.
      // Only a repeat of the same action needs the previous goal.
      const priorCase =
        tool === "prepare_customer_case" &&
        intents?.some(
          (i) => i.operationRef && (i.action === action || i.effect === effect),
        );
      if (!existing && !priorTrip && !priorCase && !replayIntent) {
        // Only the persistent store has snapshot/location rows and a call lock.
        if (!repo.isEnabled?.()) return save(newOperation);
        initialWrite = true;
      }
    }
    const needsSnapshot =
      generation > 1 || (!waitingCallback && !firstGenerationReplay);
    const restored = needsSnapshot
      ? await this.readSessionTasks(context)
      : undefined;
    const directGen1NoSnapshot =
      generation <= 1 &&
      (needsSnapshot
        ? restored === null
        : !(await this.hasDialogueSnapshot(sid)));
    if (needsSnapshot && !restored && !directGen1NoSnapshot) return conflict();
    const session = restored?.session ?? (await repo.findSessionById(sid));
    if (
      !session ||
      (directGen1NoSnapshot
        ? session.sessionVersion < trusted.sessionVersion
        : session.sessionVersion !== trusted.sessionVersion)
    )
      return conflict();
    const tasks = restored?.tasks ?? [];

    // Serialize with present/respond. A confirmation may have crossed the
    // acceptance boundary since the worker read get_operation_status.
    return repo.withTransaction(async (tx) => {
      const live = await repo.findSessionById(sid, tx, true);
      if (
        !live ||
        live.voiceSessionId !== sid ||
        live.callId !== session.callId ||
        live.sessionVersion !== session.sessionVersion ||
        live.controlOwner !== "ai" ||
        live.commitStatus === "pending" ||
        live.confirmationState === "accepted" ||
        live.inputEpoch !== trusted.inputEpoch ||
        live.dialogState === "closed" ||
        live.resourceScopeId !== claims.resourceScopeId ||
        live.routeProfileVersion !== claims.routeProfileVersion ||
        live.leaseEpoch !== claims.leaseEpoch ||
        live.leaseEpoch !== trusted.leaseEpoch ||
        ((!directGen1NoSnapshot || trusted.resourceScopeId !== undefined) &&
          live.resourceScopeId !== trusted.resourceScopeId) ||
        ((!directGen1NoSnapshot || trusted.routeProfileVersion !== undefined) &&
          live.routeProfileVersion !== trusted.routeProfileVersion) ||
        (restored &&
          !(Date.parse(restored.snapshot.retentionExpiresAt) > Date.now()))
      )
        return conflict();
      const mode = resolveSessionConversationMode(live);
      if (
        mode !== "active" &&
        !(mode === "handoff_wait" && tool === "prepare_callback")
      )
        return conflict();
      const active = await repo.findActiveSessionConfirmation(sid, tx);
      if (active?.state === "accepted") return conflict();
      const intents = await repo.listSessionIntents(sid, tx);
      const owners = stops
        ? await this.selectedStopOwners(tx, sid, stops, directGen1NoSnapshot)
        : [];
      if (
        !owners ||
        (stops &&
          (owners.length !== details.locationEvidenceRefs.length ||
            owners.some(
              (row, index) =>
                row.locationRef !== details.locationEvidenceRefs[index],
            )))
      )
        return conflict();

      // A select replaces location_ref in place. Keep its stable row and
      // version so that a corrected stop can be distinguished from a fresh
      // search on an unrelated task, even for a merged pair of placeholders.
      if (tool === "prepare_booking" && owners.length === 2) {
        details.resourceVersions = Object.fromEntries(
          owners.map((row) => [
            row.locationTaskRef,
            String(row.resolutionVersion),
          ]),
        );
      }
      const declined =
        implicitBooking &&
        owners.length === 2 &&
        !active &&
        live.confirmationState === "invalidated"
          ? await repo.findDeclinedBooking(live, tx)
          : null;
      // A new trip with two unrelated selections still uses normal allocation.
      // One matching stop alone must never authorize the other.
      const sharesStop = (prior: VoiceProposalRecord) =>
        owners.some(
          (row) =>
            row.taskRef === prior.taskRef ||
            prior.locationEvidenceRefs.includes(row.locationRef!) ||
            Object.hasOwn(prior.resourceVersions, row.locationTaskRef),
        );
      const resume = declined && sharesStop(declined) ? declined : null;
      if (resume) {
        if (
          isRebook(resume) ||
          !["prepared", "invalidated"].includes(resume.status) ||
          resume.locationEvidenceRefs.length !== 2 ||
          resume.payload.taskRef !== resume.taskRef ||
          !isDeepStrictEqual(
            resume.payload.qualificationScope,
            details.payload.qualificationScope,
          ) ||
          !isDeepStrictEqual(
            resume.payload.scopeOwner,
            details.payload.scopeOwner,
          ) ||
          computePayloadHash(resume.payload) !== resume.payloadHash ||
          !owners.every((row, i) => {
            if (
              row.taskRef === resume.taskRef ||
              row.locationRef === resume.locationEvidenceRefs[i]
            )
              return true;
            const original = Number(
              resume.resourceVersions[row.locationTaskRef],
            );
            return (
              Number.isSafeInteger(original) &&
              original > 0 &&
              original < row.resolutionVersion
            );
          })
        )
          return conflict();
        details.taskRef = resume.taskRef;
        details.payload = { ...details.payload, taskRef: resume.taskRef };
        details.payloadHash = computePayloadHash(details.payload);
      }
      if (replayIntent && replayIntent !== resume?.intentId) return conflict();
      const taskRef = details.taskRef;
      const task = tasks.find((t) => t.taskRef === taskRef);
      const operationRef =
        resume?.operationRef ?? task?.operationRef ?? newOperation;
      const firstChange =
        tool === "prepare_booking_change" &&
        task?.kind === "booking" &&
        task.status === "collecting" &&
        !task.operationRef &&
        !task.activeProposalRef &&
        !task.resourceRefs?.length &&
        stops?.task_ref === taskRef &&
        !!input.locationEvidenceRefs.length;
      if (
        (task &&
          ((!firstChange && task.kind !== kind) ||
            !["collecting", "prepared", "awaiting_confirmation"].includes(
              task.status,
            ) ||
            (!task.operationRef &&
              (task.status !== "collecting" || task.activeProposalRef)))) ||
        tasks.some(
          (t) =>
            t !== task &&
            (t.taskRef === taskRef || t.operationRef === operationRef),
        )
      )
        return conflict();

      if (
        (resume &&
          !directGen1NoSnapshot &&
          (task?.operationRef !== resume.operationRef ||
            (task.activeProposalRef !== resume.proposalRef &&
              task.activeProposalRef !== proposalRef) ||
            task.resourceRefs?.length)) ||
        (firstChange &&
          !owners.every((row) =>
            restored?.snapshot.content.locationTaskRefs?.includes(
              row.locationTaskRef,
            ),
          ))
      )
        return conflict();
      const matches = intents.filter(
        (i) => i.taskRef === taskRef || i.operationRef === operationRef,
      );
      // The snapshot may still point to the active-mode draft. Every
      // waiting edit, including the first transition, needs the live queue.
      const waitingEdit =
        matches.length > 0 &&
        mode === "handoff_wait" &&
        tool === "prepare_callback";
      if (
        !restored &&
        !initialWrite &&
        !waitingEdit &&
        !firstGenerationReplay &&
        !directGen1NoSnapshot
      )
        return conflict();
      const orphanSeededStops =
        directGen1NoSnapshot &&
        !stops?.task_ref &&
        owners.length > 0 &&
        owners.every((row) => !intents.some((i) => i.taskRef === row.taskRef));
      // VOICE-PREPARE-BOOKING-TASK-BINDING-20261216: a caller that omits
      // task_ref on resolve_location(search) gets a brand-new task per
      // call, so pickup and dropoff each still land on their own
      // still-collecting, still-unbound task. prepare_booking omitting
      // task_ref then mints yet another task neither stop belongs to; and a
      // caller correcting one stop before confirmation re-sends the
      // *explicit* task_ref prepare_booking already returned, while the
      // other, untouched stop still physically belongs to its own original
      // placeholder task (location_task.task_ref is never rewritten). Let
      // either shape merge through only when *neither* owner already
      // belongs to this call's own task (a partial match -- one owner
      // already this task's own, the other borrowed from some unrelated
      // task -- must still fall through to the existing checks below; VA-R06
      // AD's "mixed" case depends on that) and each owner is still a fresh,
      // unbound booking placeholder (no intent, no operation, no active
      // proposal of its own) that the live snapshot already recorded, whose
      // selected location is not claimed -- as of right now in the
      // database, not a possibly-stale snapshot, and excluding this call's
      // own task's current proposal -- by any other task's still-live
      // proposal. Two owners that already share one task need no merge and
      // are rejected here on purpose: that pair must be prepared under its
      // own task_ref instead, never re-split onto a third. Never by
      // relaxing version/expiry/scope/session checks, which stay enforced
      // by `owners` (selectedStopOwners) above.
      const unboundSelectedStopOwner = async (
        row: (typeof owners)[number],
        excludeTaskRef: string,
      ) => {
        const locationRef = row.locationRef;
        const ownerTask = tasks.find((t) => t.taskRef === row.taskRef);
        if (
          !locationRef ||
          !ownerTask ||
          ownerTask.kind !== "booking" ||
          ownerTask.status !== "collecting" ||
          ownerTask.operationRef ||
          ownerTask.activeProposalRef ||
          !restored?.snapshot.content.locationTaskRefs?.includes(
            row.locationTaskRef,
          ) ||
          intents.some((i) => i.taskRef === row.taskRef)
        )
          return false;
        // A still-draft intent's latest proposal still owns its evidence
        // even after respond_to_confirmation(decision:"correct") invalidates
        // that one proposal version -- the task itself has not been
        // abandoned, it is waiting on a corrected re-prepare under its own
        // task_ref. Excluding every invalidated row here would let an
        // omitted-task_ref retry mint a second, duplicate draft over the
        // same stop instead of being forced back onto the original task_ref.
        const { rows: liveClaims } = await tx.query<{ claimed: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM voice.proposal p
             JOIN voice.intent vi ON vi.intent_id = p.intent_id
             WHERE p.voice_session_id = $1
               AND p.task_ref <> $2
               AND p.location_evidence_refs ? $3
               AND (
                 p.status NOT IN ('invalidated', 'expired')
                 OR (
                   vi.status IN ('drafting', 'collecting', 'qualified')
                   AND p.proposal_version = (
                     SELECT MAX(p2.proposal_version) FROM voice.proposal p2
                     WHERE p2.intent_id = p.intent_id
                       AND p2.operation_ref = p.operation_ref
                   )
                 )
               )
           ) AS claimed`,
          [sid, excludeTaskRef, locationRef],
        );
        return !liveClaims[0]?.claimed;
      };
      if (resume) {
        for (const row of owners) {
          if (
            row.taskRef !== taskRef &&
            !(await unboundSelectedStopOwner(row, taskRef))
          )
            return conflict();
        }
      }
      const sameTask =
        !!resume || owners.every((row) => row.taskRef === taskRef);
      let unboundSelectedStops =
        !resume &&
        tool === "prepare_booking" &&
        owners.length === 2 &&
        owners[0]!.taskRef !== owners[1]!.taskRef &&
        owners.every((row) => row.taskRef !== taskRef) &&
        // An explicit task_ref may only merge in someone else's unbound
        // placeholders when it is itself either brand new (task_ref
        // omitted) or the D3 correction shape (already prepared, with its
        // own active proposal) -- never an invented/hijacked/explicit
        // task_ref that never earned that shape.
        (!stops?.task_ref ||
          (!!task?.operationRef && !!task?.activeProposalRef));
      if (unboundSelectedStops && stops?.task_ref) {
        // Even in the D3 shape, this task_ref must never have resolved a
        // stop directly under its own task_ref -- otherwise an explicit
        // task_ref that already owns its own prepared draft's stops could
        // have those stops silently overwritten by an unrelated pair of
        // fresh placeholders.
        const { rows: ownLocationTaskRows } = await tx.query<{
          location_task_ref: string;
        }>(
          `SELECT location_task_ref FROM voice.location_task
           WHERE voice_session_id = $1 AND task_ref = $2 LIMIT 1`,
          [sid, taskRef],
        );
        if (ownLocationTaskRows.length > 0) unboundSelectedStops = false;
      }
      if (unboundSelectedStops) {
        for (const row of owners) {
          if (!(await unboundSelectedStopOwner(row, taskRef))) {
            unboundSelectedStops = false;
            break;
          }
        }
      }
      if (
        !sameTask &&
        !orphanSeededStops &&
        (tool !== "prepare_booking" ||
          (task
            ? !task.operationRef || !task.activeProposalRef
            : !!stops?.task_ref))
      )
        return conflict();
      if (!task?.operationRef && tool !== "prepare_booking" && !firstChange) {
        const { rows: taskLocations } = await tx.query<{
          location_task_ref: string;
        }>(
          `SELECT location_task_ref FROM voice.location_task
           WHERE voice_session_id = $1 AND task_ref = $2 FOR SHARE`,
          [sid, taskRef],
        );
        if (taskLocations.length > 0) return conflict();
      }
      if (
        tool === "prepare_booking" &&
        (!task || !sameTask || !!task.operationRef || owners.length > 0)
      ) {
        // Two independently issued searches may describe the same trip.
        // The very same evidence must never issue a second action, even
        // for a snapshot written before task ownership was enforced.
        const separate = (prior: VoiceProposalRecord) => {
          if (resume && sharesStop(prior)) return false;
          return (
            (sameTask &&
              (task
                ? !task.operationRef
                : directGen1NoSnapshot && matches.length === 0) &&
              prior.locationEvidenceRefs.length === 2 &&
              prior.locationEvidenceRefs.every(
                (ref, i) => ref !== details.locationEvidenceRefs[i],
              )) ||
            distinctTrip(prior, input)
          );
        };
        const checkDraftBooking = async (
          otherTaskRef: string,
          proposal: VoiceProposalRecord,
        ): Promise<boolean> => {
          const borrowsFromOther = owners.some(
            (row) =>
              row.taskRef === otherTaskRef ||
              (row.locationRef != null &&
                proposal.locationEvidenceRefs.includes(row.locationRef)),
          );
          if (
            borrowsFromOther &&
            proposal.status === "invalidated" &&
            !distinctTiming(proposal.payload.timing, details.payload.timing) &&
            owners.some((row) => {
              if (row.taskRef !== otherTaskRef) return false;
              const idx = row.field === "pickup" ? 0 : 1;
              const key =
                row.field === "pickup" ? "pickupLocation" : "dropoffLocation";
              return (
                proposal.locationEvidenceRefs[idx] !== row.locationRef &&
                !samePlaceEditOnly(proposal.payload[key], details.payload[key])
              );
            })
          )
            return false;
          if (!separate(proposal)) return false;
          if (proposal.status === "invalidated" && !borrowsFromOther) {
            const { rows: otherLocs } = await tx.query<{
              location_task_ref: string;
            }>(
              `SELECT location_task_ref FROM voice.location_task
               WHERE voice_session_id = $1 AND task_ref = $2 FOR SHARE`,
              [sid, otherTaskRef],
            );
            const nextRefs = [...proposal.locationEvidenceRefs];
            const nextPayload: Record<string, unknown> = {
              ...proposal.payload,
            };
            let updated = false;
            for (const { location_task_ref } of otherLocs) {
              const row = await repo.findLocationTaskByRef(
                location_task_ref,
                tx,
              );
              if (
                !row ||
                row.voiceSessionId !== sid ||
                row.taskRef !== otherTaskRef ||
                !validSelection(row)
              )
                continue;
              const idx = row.field === "pickup" ? 0 : 1;
              if (row.locationRef && nextRefs[idx] !== row.locationRef) {
                const resolved = await this.findLocationByLocationRef(
                  sid,
                  row.locationRef,
                  tx,
                );
                if (!resolved) return false;
                nextRefs[idx] = row.locationRef;
                nextPayload[
                  row.field === "pickup" ? "pickupLocation" : "dropoffLocation"
                ] = resolved;
                updated = true;
              }
            }
            if (
              updated &&
              !separate({
                ...proposal,
                locationEvidenceRefs: nextRefs,
                payload: nextPayload,
              })
            )
              return false;
          }
          return true;
        };
        const compared = new Set<string>();
        for (const saved of tasks) {
          if (saved.kind !== "booking" || !saved.operationRef || saved === task)
            continue;
          const intent = intents.find(
            (i) => i.operationRef === saved.operationRef,
          );
          if (
            !intent ||
            intent.voiceSessionId !== sid ||
            intent.taskRef !== saved.taskRef ||
            intent.action !== action ||
            intent.effect !== effect
          )
            return conflict();
          // A receipt can arrive before the snapshot advances. Verify
          // committed work below against the consumed proposal instead.
          if (!isDraftIntent(intent)) continue;
          const proposal =
            saved.activeProposalRef &&
            (await repo.findProposalByRef(saved.activeProposalRef, tx));
          if (
            !["collecting", "prepared", "awaiting_confirmation"].includes(
              saved.status,
            ) ||
            !isUnboundBooking(intent) ||
            !proposal ||
            proposal.voiceSessionId !== sid ||
            proposal.intentId !== intent.intentId ||
            proposal.taskRef !== saved.taskRef ||
            proposal.operationRef !== saved.operationRef ||
            proposal.proposalRef !== saved.activeProposalRef ||
            proposal.effect !== effect ||
            !(await checkDraftBooking(saved.taskRef, proposal))
          )
            return conflict();
          compared.add(saved.taskRef);
        }
        for (const intent of intents) {
          if (isDraftIntent(intent)) {
            if (
              intent.taskRef === taskRef ||
              !intent.taskRef ||
              compared.has(intent.taskRef) ||
              (intent.effect !== effect && intent.action !== action)
            )
              continue;
            if (
              intent.voiceSessionId !== sid ||
              intent.action !== action ||
              intent.effect !== effect ||
              !intent.operationRef ||
              !isUnboundBooking(intent)
            )
              return conflict();
            const [latest] = await this.proposalVersions(tx, intent);
            const proposal =
              latest && (await repo.findProposalByRef(latest.proposal_ref, tx));
            if (
              !proposal ||
              proposal.voiceSessionId !== sid ||
              proposal.intentId !== intent.intentId ||
              proposal.taskRef !== intent.taskRef ||
              proposal.operationRef !== intent.operationRef ||
              proposal.effect !== effect ||
              !(await checkDraftBooking(intent.taskRef, proposal))
            )
              return conflict();
            compared.add(intent.taskRef);
            continue;
          }
          if (
            (!intent.operationRef && !intent.effect) ||
            (intent.effect !== effect && intent.action !== action)
          )
            continue;
          if (
            intent.voiceSessionId !== sid ||
            intent.action !== action ||
            intent.effect !== effect ||
            !intent.operationRef ||
            !intent.taskRef
          )
            return conflict();
          const receipt = await repo.findOperationReceiptByExecutionRef(
            sid,
            intent.operationRef,
            tx,
          );
          const consumed = await this.consumedProposal(intent, receipt, tx);
          const saved = tasks.find(
            (t) => t.operationRef === intent.operationRef,
          );
          if (
            !consumed ||
            !receipt?.resourceRef ||
            (intent.boundOrderId &&
              intent.boundOrderId !== receipt.resourceRef) ||
            (saved &&
              (saved.kind !== kind ||
                saved.taskRef !== intent.taskRef ||
                (saved.status === "succeeded" &&
                  saved.resourceRefs?.length &&
                  !saved.resourceRefs.includes(receipt.resourceRef)))) ||
            !separate(consumed)
          )
            return conflict();
          compared.add(intent.taskRef);
        }
        // Only a proven different journey can reuse a stop from a
        // prior booking. Unrelated receipts cannot split collecting work.
        if (
          !sameTask &&
          !orphanSeededStops &&
          !unboundSelectedStops &&
          !owners.some((row) => compared.has(row.taskRef))
        )
          return taskBindingConflict();
      }
      const directGen1Edit = directGen1NoSnapshot && matches.length > 0;
      if (
        !resume &&
        !task?.operationRef &&
        !waitingEdit &&
        !firstGenerationReplay &&
        !directGen1Edit
      ) {
        // A provider event that already belongs to another task must not
        // leave an orphan intent on a proposal_ref conflict.
        if (matches.length || (await repo.findProposalByRef(proposalRef, tx)))
          return conflict();
        if (tool === "prepare_customer_case") {
          // Never key a create by the resulting case number. Compare its
          // original order, or the actual case for an append, even when
          // the worker first saw only a successful snapshot receipt.
          const cases = intents.filter(caseIntent);
          for (const saved of tasks) {
            if (
              saved.kind === "customer_case" &&
              saved.operationRef &&
              !cases.some(
                (i) =>
                  i.taskRef === saved.taskRef &&
                  i.operationRef === saved.operationRef,
              )
            )
              return conflict();
          }
          for (const prior of cases) {
            const saved = tasks.find(
              (t) => t.operationRef === prior.operationRef,
            );
            if (
              prior.voiceSessionId !== sid ||
              prior.targetResourceType !== "customer_case" ||
              !prior.operationRef ||
              !prior.taskRef ||
              prior.action !== prior.effect ||
              (saved &&
                (saved.taskRef !== prior.taskRef || saved.kind !== kind))
            )
              return conflict();
            const receipt = await repo.findOperationReceiptByExecutionRef(
              sid,
              prior.operationRef,
              tx,
            );
            const draft = isDraftIntent(prior);
            const proposal = draft
              ? !receipt &&
                saved?.activeProposalRef &&
                (await repo.findProposalByRef(saved.activeProposalRef, tx))
              : await this.consumedProposal(prior, receipt, tx);
            if (
              !proposal ||
              proposal.voiceSessionId !== sid ||
              proposal.intentId !== prior.intentId ||
              proposal.taskRef !== prior.taskRef ||
              proposal.operationRef !== prior.operationRef ||
              proposal.effect !== prior.effect ||
              (draft && proposal.proposalRef !== saved?.activeProposalRef) ||
              (!draft &&
                (!receipt?.resourceRef ||
                  (saved?.status === "succeeded" &&
                    saved.resourceRefs?.length &&
                    !saved.resourceRefs.includes(receipt.resourceRef))))
            )
              return conflict();
            const call = await this.authorizedPreparation(
              context,
              prior,
              proposal,
              receipt,
              tx,
            );
            if (call?.name !== "prepare_customer_case") return conflict();
            const { mode, booking_ref, case_ref } = call.args;
            const targets = [booking_ref, case_ref].filter(Boolean);
            if (
              mode !== proposal.payload.mode ||
              (mode === "create" && case_ref) ||
              targets.length !== proposal.resourceRefs.length ||
              targets.some(
                (ref, index) => ref !== proposal.resourceRefs[index],
              ) ||
              (prior.effect === effect &&
                (mode === "append"
                  ? case_ref === details.payload.caseRef
                  : (booking_ref ?? null) === details.payload.bookingRef))
            )
              return conflict();
          }
        }
        // An unbound task (including a provider-supplied reference) cannot
        // give the same refund a second action key. Compare the original
        // orders, never a refund/case number written back after commitment.
        if (tool === "prepare_refund") {
          for (const prior of intents) {
            if (
              prior.effect !== "execute_policy_refund" &&
              prior.effect !== "submit_refund_review"
            )
              continue;
            if (prior.voiceSessionId !== sid || !prior.operationRef)
              return conflict();
            const order = await this.refundOrder(
              prior,
              isDraftIntent(prior)
                ? null
                : await repo.findOperationReceiptByExecutionRef(
                    sid,
                    prior.operationRef,
                    tx,
                  ),
              tx,
            );
            if (!order || order === targetResourceRef) return conflict();
          }
        }
        return save(operationRef, tx);
      }
      const [intent] = matches;
      if (
        matches.length !== 1 ||
        !intent ||
        (resume && intent.intentId !== resume.intentId) ||
        !matchesIntent(intent, operationRef) ||
        !isDraftIntent(intent)
      )
        return conflict();
      const brandId = context.verifiedCallScope?.resourceScope.brandId;
      if (!brandId) return conflict();
      if (
        (await repo.findOperationReceiptByExecutionRef(
          sid,
          operationRef,
          tx,
        )) ||
        (await repo.findReceiptByActionKey(
          brandId,
          live.callId,
          intent.intentId,
          action,
          tx,
        ))
      )
        return this.rejected(
          tool,
          "OPERATION_PENDING",
          "Reconcile the existing operation before proceeding.",
          trusted.executionRef,
          { operation_ref: operationRef },
        );

      let cancelledPreviewBase: string | undefined;
      let previousRef = waitingEdit
        ? await this.waitingCallbackProposal(
            tx,
            live,
            intent,
            details.payload.replaceHandoffRef ??
              details.payload.waitingHandoffRef,
          )
        : task?.activeProposalRef;
      if (!waitingEdit) {
        const [latest, ...older] = await this.proposalVersions(tx, intent);
        if (latest) {
          // A retried event can precede its snapshot write. Only the
          // exact latest event may use that exception.
          if (
            older.some(
              (p) =>
                p.proposal_version >= latest.proposal_version ||
                !["invalidated", "expired"].includes(p.status),
            )
          )
            return conflict();
          if (
            resume &&
            latest.proposal_ref !== resume.proposalRef &&
            latest.proposal_ref !== proposalRef
          )
            return conflict();
          if (latest.proposal_ref === proposalRef) previousRef = proposalRef;
          else if (directGen1Edit && !previousRef)
            previousRef = latest.proposal_ref;
          if (previousRef !== latest.proposal_ref) {
            // Waiting edits do not advance the active snapshot. A withdrawn
            // wait may leave the original task pointing at its retired base.
            if (
              tool !== "prepare_callback" ||
              !previousRef ||
              !older.some(
                (p) =>
                  p.proposal_ref === previousRef && p.status === "invalidated",
              )
            )
              return conflict();
            cancelledPreviewBase = previousRef;
            previousRef = latest.proposal_ref;
          }
        } else if (previousRef || firstGenerationReplay) return conflict();
      }
      if (!previousRef)
        return !waitingEdit &&
          task?.status === "collecting" &&
          active?.intentId !== intent.intentId
          ? save(operationRef, tx, intent)
          : conflict();
      const prior = await repo.findProposalByRef(previousRef, tx);
      if (
        !prior ||
        prior.voiceSessionId !== sid ||
        prior.intentId !== intent.intentId ||
        prior.taskRef !== taskRef ||
        prior.operationRef !== operationRef ||
        prior.effect !== effect ||
        prior.proposalRef !== previousRef ||
        (active?.intentId === intent.intentId &&
          active.proposalId !== prior.proposalId) ||
        prior.payload.rebook ||
        // A distinct departure which reused a stop can renew the proven
        // journey, but cannot borrow different selections or time -- unless
        // this call's owners were just proven (above) to still be this
        // task's own, still-unbound placeholders, in which case this is a
        // pre-confirmation correction of this very booking's own stops, not
        // a borrow from another trip.
        (!sameTask &&
          !unboundSelectedStops &&
          (prior.locationEvidenceRefs.length !==
            details.locationEvidenceRefs.length ||
            prior.locationEvidenceRefs.some(
              (ref, i) => ref !== details.locationEvidenceRefs[i],
            ) ||
            computePayloadHash(prior.payload.timing) !==
              computePayloadHash(details.payload.timing))) ||
        prior.confirmationPurpose !== details.confirmationPurpose ||
        (prior.identityGrantRef ?? null) !==
          (details.identityGrantRef ?? null) ||
        ![
          "prepared",
          "presenting",
          "awaiting_confirmation",
          "expired",
          "invalidated",
        ].includes(prior.status) ||
        prior.resourceRefs.length !== details.resourceRefs.length ||
        prior.resourceRefs.some(
          (ref, index) => ref !== details.resourceRefs[index],
        ) ||
        prior.payload.contactRef !== details.payload.contactRef
      )
        return conflict();
      if (
        !(await this.authorizedPreparation(
          context,
          intent,
          prior,
          undefined,
          tx,
        ))
      )
        return conflict();
      if (
        cancelledPreviewBase &&
        !(await this.isCancelledWaitPreview(
          tx,
          live,
          prior,
          cancelledPreviewBase,
        ))
      )
        return conflict();
      if (waitingEdit) {
        // Only the time window may change. Pin the recipient, verification
        // event, contact revision, queue and purpose from the original preview.
        const contact = details.payload.contactRef;
        // Only the active-mode proposal can acquire a queue binding.
        // Later previews must carry it unchanged, even when the snapshot
        // still names the pre-wait proposal.
        const enteringWait =
          prior.payload.replaceHandoffRef === null &&
          prior.payload.waitingHandoffRef === undefined &&
          prior.payload.waitingLeaseEpoch === undefined;
        if (
          typeof contact !== "string" ||
          details.payload.waitingLeaseEpoch !== live.leaseEpoch ||
          (enteringWait &&
            (!details.payload.waitingHandoffRef ||
              (restored && task?.activeProposalRef !== previousRef))) ||
          (prior.status === "invalidated"
            ? enteringWait ||
              !(await this.hasCallbackCorrection(tx, live, prior))
            : !["prepared", "presenting", "awaiting_confirmation"].includes(
                prior.status,
              )) ||
          !(Date.parse(prior.expiresAt) > Date.now()) ||
          computePayloadHash(prior.payload) !== prior.payloadHash ||
          computePayloadHash({
            ...prior.payload,
            ...(enteringWait
              ? {
                  waitingHandoffRef: details.payload.waitingHandoffRef,
                  waitingLeaseEpoch: live.leaseEpoch,
                }
              : {}),
            callbackWindow: details.payload.callbackWindow,
          }) !== details.payloadHash
        )
          return conflict();
      }
      return save(operationRef, tx, intent, prior);
    });
  }

  private async proposalVersions(
    tx: VoiceQueryExecutor,
    intent: VoiceIntentRecord,
  ) {
    const { rows } = await tx.query<{
      proposal_ref: string;
      proposal_version: number;
      status: string;
    }>(
      `SELECT proposal_ref, proposal_version, status FROM voice.proposal
        WHERE voice_session_id = $1 AND intent_id = $2 AND operation_ref = $3
        ORDER BY proposal_version DESC`,
      [intent.voiceSessionId, intent.intentId, intent.operationRef],
    );
    return rows;
  }

  // The active snapshot still points to the pre-wait proposal. Reuse
  // exactly the same withdrawal proof as an edit, under the session lock.
  // Never offer the invalidated base window as a fallback.
  private async readCallbackPreparation(
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    intent: VoiceIntentRecord,
    session: VoiceSessionRecord,
    savedRef: string,
  ) {
    const repo = this.booking!.repository;
    return repo.withTransaction(async (tx) => {
      const sid = session.voiceSessionId;
      const live = await repo.findSessionById(sid, tx, true);
      if (
        !live ||
        live.voiceSessionId !== sid ||
        live.callId !== session.callId ||
        live.sessionVersion !== session.sessionVersion ||
        live.leaseEpoch !== session.leaseEpoch ||
        live.resourceScopeId !== session.resourceScopeId ||
        live.routeProfileVersion !== session.routeProfileVersion ||
        live.inputEpoch !== session.inputEpoch ||
        live.dialogState === "closed" ||
        live.controlOwner !== "ai" ||
        resolveSessionConversationMode(live) !== "active" ||
        live.commitStatus === "pending" ||
        live.confirmationState === "accepted" ||
        intent.action !== "schedule_callback" ||
        !intent.operationRef ||
        !isDraftIntent(intent)
      )
        return;
      const active = await repo.findActiveSessionConfirmation(sid, tx);
      if (
        active?.state === "accepted" ||
        (await repo.findOperationReceiptByExecutionRef(
          sid,
          intent.operationRef,
          tx,
        )) ||
        (await repo.findReceiptByActionKey(
          context.verifiedCallScope?.resourceScope.brandId ?? "default",
          live.callId,
          intent.intentId,
          intent.action,
          tx,
        ))
      )
        return;
      const [latest, ...older] = await this.proposalVersions(tx, intent);
      if (
        !latest ||
        ![
          "prepared",
          "presenting",
          "awaiting_confirmation",
          "expired",
        ].includes(latest.status) ||
        older.some(
          (p) =>
            p.proposal_version >= latest.proposal_version ||
            !["invalidated", "expired"].includes(p.status),
        )
      )
        return;
      const preview = await repo.findProposalByRef(latest.proposal_ref, tx);
      if (
        !preview ||
        preview.proposalRef !== latest.proposal_ref ||
        preview.proposalVersion !== latest.proposal_version ||
        preview.status !== latest.status ||
        preview.voiceSessionId !== sid ||
        preview.intentId !== intent.intentId ||
        preview.taskRef !== intent.taskRef ||
        preview.operationRef !== intent.operationRef ||
        preview.effect !== "schedule_callback" ||
        preview.confirmationPurpose !== preview.effect ||
        preview.payload.replaceHandoffRef !== null ||
        preview.payload.rebook ||
        computePayloadHash(preview.payload) !== preview.payloadHash ||
        (active?.intentId === intent.intentId &&
          active.proposalId !== preview.proposalId)
      )
        return;
      if (preview.proposalRef !== savedRef) {
        if (
          !older.some(
            (p) => p.proposal_ref === savedRef && p.status === "invalidated",
          ) ||
          !(await this.isCancelledWaitPreview(tx, live, preview, savedRef))
        )
          return;
      } else if (preview.payload.waitingHandoffRef !== undefined) return;
      return this.authorizedPreparation(
        context,
        intent,
        preview,
        undefined,
        tx,
      );
    });
  }

  private async isCancelledWaitPreview(
    tx: VoiceQueryExecutor,
    live: VoiceSessionRecord,
    preview: VoiceProposalRecord,
    baseRef: string,
  ) {
    const handoff = preview.payload.waitingHandoffRef;
    if (
      typeof handoff !== "string" ||
      preview.payload.replaceHandoffRef !== null ||
      preview.payload.waitingLeaseEpoch !== live.leaseEpoch ||
      computePayloadHash(preview.payload) !== preview.payloadHash
    )
      return false;

    const base = await this.booking!.repository.findProposalByRef(baseRef, tx);
    if (
      !base ||
      base.proposalRef !== baseRef ||
      base.voiceSessionId !== live.voiceSessionId ||
      base.intentId !== preview.intentId ||
      base.taskRef !== preview.taskRef ||
      base.operationRef !== preview.operationRef ||
      base.effect !== preview.effect ||
      base.identityGrantRef !== preview.identityGrantRef ||
      base.status !== "invalidated" ||
      base.payload.waitingHandoffRef !== undefined ||
      computePayloadHash(base.payload) !== base.payloadHash ||
      computePayloadHash({
        ...base.payload,
        callbackWindow: preview.payload.callbackWindow,
        waitingHandoffRef: handoff,
        waitingLeaseEpoch: live.leaseEpoch,
      }) !== preview.payloadHash
    )
      return false;

    const {
      rows: [queue],
    } = await tx.query<CallbackQueueRow>(
      `SELECT handoff_id, call_id, resource_scope_id, queue_status, handoff_status,
              cancelled_at, media_ack_at, replaced_by_callback_id
         FROM voice.handoff
        WHERE voice_session_id = $1 AND handoff_id = $2
        FOR SHARE SKIP LOCKED`,
      [live.voiceSessionId, handoff],
    );
    return (
      queue?.handoff_id === handoff &&
      queue.call_id === live.callId &&
      queue.resource_scope_id === live.resourceScopeId &&
      queue.queue_status === "cancelled" &&
      queue.handoff_status === "cancelled" &&
      !!queue.cancelled_at &&
      !queue.media_ack_at &&
      !queue.replaced_by_callback_id
    );
  }

  // Waiting previews are intentionally absent from the active snapshot.
  // Match the sole outstanding proposal against the live queue in this
  // transaction. A concurrent takeover can lock the queue before the session,
  // so refuse a locked row instead of waiting in the opposite order.
  private async waitingCallbackProposal(
    tx: VoiceQueryExecutor,
    session: VoiceSessionRecord,
    intent: VoiceIntentRecord,
    handoffRef: unknown,
  ) {
    const { rows } = await tx.query<
      CallbackQueueRow & {
        proposal_ref: string;
        proposal_version: number;
        status: string;
      }
    >(
      `SELECT p.proposal_ref, p.proposal_version, p.status,
              h.handoff_id, h.call_id, h.resource_scope_id,
              h.queue_status, h.handoff_status, h.cancelled_at, h.media_ack_at,
              h.replaced_by_callback_id
         FROM voice.proposal p
         JOIN voice.handoff h ON h.voice_session_id = p.voice_session_id
           AND h.state IN ('queued', 'claimed', 'active')
        WHERE p.voice_session_id = $1 AND p.intent_id = $2 AND p.operation_ref = $3
        ORDER BY p.proposal_version DESC
        FOR SHARE OF h SKIP LOCKED`,
      [session.voiceSessionId, intent.intentId, intent.operationRef],
    );
    // A correction invalidates the latest version. Never fall back to
    // an older one, or pick a winner among duplicate live proposals.
    const [row, ...older] = rows;
    if (
      !row ||
      older.some(
        (p) =>
          p.proposal_version >= row.proposal_version ||
          p.status !== "invalidated",
      ) ||
      row.handoff_id !== handoffRef ||
      row.call_id !== session.callId ||
      row.resource_scope_id !== session.resourceScopeId ||
      !["queued", "assigned", "ringing"].includes(row.queue_status) ||
      !["requested", "queued", "ringing"].includes(row.handoff_status) ||
      row.cancelled_at ||
      row.media_ack_at ||
      row.replaced_by_callback_id
    )
      return;
    return row.proposal_ref;
  }

  // VoiceConfirmationService records the decision on the original slot.
  // The decision only permits another preview, never confirmation or reuse.
  private async hasCallbackCorrection(
    tx: VoiceQueryExecutor,
    session: VoiceSessionRecord,
    proposal: VoiceProposalRecord,
  ) {
    const {
      rows: [slot],
    } = await tx.query<{
      voice_session_id: string;
      intent_id: string;
      action: string;
      confirmation_purpose: string;
      snapshot_hash: string;
      lease_epoch: number;
      expires_at: Date;
      decision: string | null;
      state: string;
    }>(
      `SELECT voice_session_id, intent_id, action, confirmation_purpose,
              snapshot_hash, lease_epoch, expires_at, decision, state
         FROM voice.confirmation
        WHERE proposal_id = $1 AND voice_session_id = $2 AND intent_id = $3
        ORDER BY created_at DESC LIMIT 1`,
      [proposal.proposalId, session.voiceSessionId, proposal.intentId],
    );
    return (
      slot?.state === "invalidated" &&
      slot.decision === "correct" &&
      slot.voice_session_id === session.voiceSessionId &&
      slot.intent_id === proposal.intentId &&
      slot.action === proposal.effect &&
      slot.confirmation_purpose === proposal.confirmationPurpose &&
      slot.snapshot_hash === proposal.payloadHash &&
      slot.lease_epoch === session.leaseEpoch &&
      new Date(slot.expires_at).getTime() > Date.now()
    );
  }

  private async handlePrepareBooking(
    requested: Extract<VoiceAgentToolCall, { name: "prepare_booking" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo || !this.booking) {
      return this.unavailable(
        "prepare_booking",
        "Booking preparation service unavailable.",
        corr,
      );
    }

    const session = await repo.findSessionById(context.claims.voiceSessionId);
    if (!session) {
      return this.rejected(
        "prepare_booking",
        "OWNER_CHANGED",
        "Session unavailable.",
        corr,
      );
    }

    let request: RebookRequest | null = null;
    if (requested.task_ref && isReplacementTask(requested.task_ref)) {
      const sid = context.claims.voiceSessionId;
      request = await beginPreflight(
        repo,
        sid,
        requested.task_ref,
        this.deterministicRef("rebook", sid, "prepare_booking", corr),
        context.authorizedOrderIds,
        context.claims.leaseEpoch,
      );
      if (!request)
        return this.rejected(
          "prepare_booking",
          "RESOURCE_NOT_ACCESSIBLE",
          "無法核對本次換車要求。",
          corr,
        );
    }

    const badTime = this.rejectUnusablePickupTime(
      "prepare_booking",
      requested.timing,
      corr,
    );
    if (badTime) return badTime;

    // Replacing an existing order is bound to a request recorded above. Its
    // stops still have to be selected explicitly.
    const stops = await this.usableBookingStops(requested, context, !request);
    if ("outcome" in stops) return stops;
    const { args, pickupLoc, dropoffLoc, selected } = stops;
    const scope = await repo.findResourceScopeById(
      context.claims.resourceScopeId,
    );
    if (!scope)
      return this.unavailable(
        "prepare_booking",
        "Resource scope unavailable.",
        corr,
      );

    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task",
        context.claims.voiceSessionId,
        "prepare_booking",
        newTaskSeed(context.trustedContext),
      );
    const operationRef = this.deterministicRef(
      "op_book",
      context.claims.voiceSessionId,
      "prepare_booking",
      taskRef,
    );
    const timingLabel =
      args.timing.mode === "scheduled"
        ? `預約時間 ${args.timing.pickup_at} (${args.timing.time_zone})`
        : "即時叫車";
    const pickup = spokenStop(pickupLoc, "已驗證上車點");
    const dropoff = spokenStop(dropoffLoc, "已驗證下車點");
    const briefTiming =
      args.timing.mode === "scheduled"
        ? `預約${spokenTime(args.timing.pickup_at)}`
        : timingLabel;
    const needs: readonly string[] = args.required_capabilities ?? [];
    const instructions = sayInstructions(args.passenger_instructions ?? "");
    const repeated = [pickup, dropoff].some(({ notes }) =>
      notes.some((note) => note.text === instructions),
    );
    // A need the caller also gave with a stop is read once, with the needs. An
    // instruction is read once with its stop, which then keeps all of it.
    const others = (stop: SpokenStop) => ({
      ...stop,
      notes: stop.notes
        .filter((note) => !needs.includes(note.text))
        .map((note) =>
          note.text === instructions ? { ...note, must: note.text } : note,
        ),
    });
    const luggageCount = args.luggage_count ?? 0;
    const luggageSize = args.luggage_size ?? "standard";
    // Everything below reaches the order, so the caller hears it. No luggage of
    // the standard size is what an order has when nothing was said about it.
    const conditions = (brief: boolean) =>
      [
        needs.length > 0 && `，需求 ${sayNeeds(needs, brief)}`,
        (luggageCount > 0 || luggageSize !== "standard") &&
          `，${LUGGAGE_SIZES[luggageSize]}行李 ${luggageCount} 件`,
        instructions && !repeated && `，接送指示：${instructions}`,
      ]
        .filter(Boolean)
        .join("");
    // A replacement has its own two summaries, and its original order may have
    // been charged differently. Only a new booking states its fare here. Any
    // other fare, or an unknown one, is left out rather than promised. The basis
    // itself is kept when it is known, and checked again before the summary is
    // played and before the order.
    const basis = request
      ? "undecided"
      : await this.currentFareBasis(
          args.timing.mode,
          args.product_preference,
          scope,
        ).catch(() => "unknown" as const);
    const fareBasis = typeof basis === "object" ? basis : undefined;
    const fare =
      fareBasis && isMeterOnly(fareBasis) ? "，預估費率依跳表計費" : "";
    const authoritativeReadback = fitReadback(
      (say, brief) =>
        brief
          ? `${briefTiming}，上車 ${say(others(pickup))}，下車 ${say(others(dropoff))}，乘客 ${args.passenger_count} 位${conditions(brief)}${fare}。`
          : `請確認本次${timingLabel}：上車地點 ${say(others(pickup))}，下車地點 ${say(others(dropoff))}，乘客 ${args.passenger_count} 位${conditions(brief)}${fare}。`,
      { full: "如果資料正確請告訴我確認。", brief: "請問正確嗎？" },
    );

    const payload = {
      taskRef,
      qualificationScope: {
        resourceScopeId: scope.scopeId,
        scopeVersion: scope.version,
      },
      scopeOwner: scopeOwnerOf(scope),
      pickupLocation: pickupLoc,
      dropoffLocation: dropoffLoc,
      timing: args.timing,
      passengerCount: args.passenger_count,
      luggageCount,
      luggageSize,
      requiredCapabilities: args.required_capabilities ?? [],
      productPreference: args.product_preference ?? "ordinary_taxi",
      passengerInstructions: args.passenger_instructions ?? null,
      // What the caller agrees to, said or not. Checked again before the order.
      ...(fareBasis ? { fareBasis } : {}),
    };
    if (request) {
      return this.prepareReplacement(
        request,
        args,
        context,
        session.callId,
        scope,
        payload,
        `${timingLabel}，上車地點 ${sayStop(pickup)}，下車地點 ${sayStop(dropoff)}，乘客 ${args.passenger_count} 位，行李 ${payload.luggageCount} 件`,
      );
    }
    const payloadHash = computePayloadHash(payload);
    const expiresAt = new Date(Date.now() + 180_000).toISOString();

    const proposal = await this.savePreparedProposal(
      "prepare_booking",
      context,
      {
        operationRef,
        taskRef,
        action: "create_owned_order",
        effect: "create_booking",
        resourceRefs: [],
        payload,
        payloadHash,
        resourceVersions: {},
        policyVersion: `scope-v${scope.version}`,
        locationEvidenceRefs: [
          args.pickup_location_ref,
          args.dropoff_location_ref,
        ],
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: "create_booking",
        expiresAt,
      },
      // V0147 selections carry the repository's operational status.
      pickupLoc.operationalStatus != null ||
        dropoffLoc.operationalStatus != null
        ? args
        : undefined,
    );
    if ("outcome" in proposal)
      // Shortening a note starts from the version these selections produced.
      return proposal.data.reason === "readback_too_long" && selected.length
        ? {
            ...proposal,
            data: { ...proposal.data, selected_locations: selected },
          }
        : proposal;

    return this.ok(
      "prepare_booking",
      {
        task_ref: proposal.taskRef,
        operation_ref: proposal.operationRef,
        proposal_ref: proposal.proposalRef,
        effect: "create_booking",
        timing_mode: args.timing.mode,
        authoritative_readback: authoritativeReadback,
        expires_at: proposal.expiresAt,
        // A later correction needs the version these selections produced.
        ...(selected.length ? { selected_locations: selected } : {}),
      },
      corr,
      ["present_confirmation"],
    );
  }

  /**
   * On what basis an order of this product is offered, from what
   * prepareRuntimeProfileServiceProduct loaded last. No fixed price on the
   * order only shows that no amount was agreed, so the catalog's own fields are
   * kept with it.
   */
  private fareBasisOf(
    order: Pick<OwnedOrderRecord, "fixedPrice" | "quotedFare">,
    runtimeProfileCode: BookingQualification["runtimeProfileCode"],
    serviceProductCode: BookingQualification["serviceProductCode"],
  ): FareBasis {
    const products = this.domain!.products!;
    const product = products.getRuntimeServiceProductByType(serviceProductCode);
    if (!product?.active || product.timing !== "realtime") return "withdrawn";
    try {
      products.assertRuntimeProfileServiceProductActive(
        runtimeProfileCode,
        serviceProductCode,
      );
    } catch (error) {
      if (error instanceof ApiRequestError) return "withdrawn";
      throw error;
    }
    return {
      defaultBillingMode: product.defaultBillingMode,
      meterRequired: product.meterRequired,
      fixedFareAllowed: product.fixedFareAllowed,
      // The catalog keeps these in the order they were typed.
      allowedLicenseTypes: [...product.allowedLicenseTypes].sort(),
      priced: !!order.fixedPrice || !!order.quotedFare,
    };
  }

  /**
   * On what basis a new booking would be offered now. Only an immediate ordinary
   * taxi is decided here. Throws when the catalog cannot be read: that says
   * nothing about the fare.
   */
  private async currentFareBasis(
    timingMode: unknown,
    productPreference: string | undefined,
    scope: VoiceResourceScopeRecord | null,
  ): Promise<FareBasis> {
    const mapping = voiceOrdinaryRuntimeMappingSchema.safeParse(
      scope?.runtimeMapping,
    );
    if (scope?.status !== "active" || !mapping.success) return "withdrawn";
    if (timingMode !== "on_demand") return "undecided";
    const profile = mapping.data.runtimeProfileCode;
    const product = "taxi_realtime";
    // Same rule as qualifyResolved, which refuses any other preference.
    const preference = productPreference?.trim() || profile;
    if (preference !== profile && preference !== product) return "undecided";
    const products = this.domain?.products;
    if (!products) throw new Error("Service product catalog unavailable.");
    await products.prepareRuntimeProfileServiceProduct(profile, product);
    return this.fareBasisOf(newVoiceOrderDefaults(), profile, product);
  }

  // The catalogs are locked and qualifyResolved has refreshed the same
  // service. Recheck time-dependent conditions synchronously in ORDERCORE's
  // precondition as even the final aggregate read can cross a deadline.
  private stillQualified(result: {
    bookingQualification: BookingQualification;
    bookingRequirements: BookingRequirements;
  }) {
    const q = result.bookingQualification;
    const products = this.domain?.products;
    if (
      !products ||
      !(Date.parse(q.validUntil) > Date.now()) ||
      (q.timingMode === "scheduled" &&
        !assertValidScheduledWindowIso(q.requestedAt).ok)
    )
      return false;
    const product = products.getRuntimeServiceProductByType(
      q.serviceProductCode,
    );
    if (
      !product?.active ||
      product.timing !==
        (q.timingMode === "scheduled" ? "reservation" : "realtime")
    )
      return false;
    try {
      const policy = products.assertRuntimeProfileServiceProductActive(
        q.runtimeProfileCode,
        q.serviceProductCode,
      );
      return (
        result.bookingRequirements.policyVersion ===
        `voice-v1:${q.scopeVersion}:${policy.updatedAt}:${product.updatedAt}`
      );
    } catch (error) {
      if (error instanceof ApiRequestError) return false;
      throw error;
    }
  }

  private async qualifyReplacement(
    original: OwnedOrderRecord,
    payload: Record<string, unknown>,
    locations: string[],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    tx?: VoiceQueryExecutor,
  ) {
    const sid = context.claims.voiceSessionId;
    const [pickupRef, dropoffRef] = locations;
    const contacts = rebookContacts(original);
    if (
      !contacts ||
      !pickupRef ||
      !dropoffRef ||
      !this.booking?.commands?.enqueue ||
      !this.domain?.ownedMobility?.createVoiceOrder ||
      !this.booking.drafts?.qualifyResolved
    )
      return null;
    const [phone, pickup, dropoff] = await Promise.all([
      this.booking.sessionRepository?.findAssertedCallerPhone(sid),
      this.findLocationByLocationRef(sid, pickupRef, tx),
      this.findLocationByLocationRef(sid, dropoffRef, tx),
    ]);
    if (
      !phone?.trim() ||
      !pickup ||
      !dropoff ||
      computePayloadHash([pickup, dropoff]) !==
        computePayloadHash([payload.pickupLocation, payload.dropoffLocation]) ||
      (typeof payload.pickupPointRef === "string" &&
        !this.isPickupPointRefConsistent(pickup, payload.pickupPointRef))
    )
      return null;
    const timing = payload.timing as Extract<
      VoiceAgentToolCall,
      { name: "prepare_booking" }
    >["args"]["timing"];
    if (timing.mode === "scheduled" && timing.time_zone !== "Asia/Taipei")
      return null;
    try {
      const taxi =
        original.serviceProductCode === "taxi_realtime" ||
        original.serviceProductCode === "taxi_reservation";
      // Use ORDERCORE's assignment/task/job/order lock order. During
      // cancellation these locks and the matrix lock live until outer commit.
      // Previews release their short-lived assignment read before playback.
      let locked;
      if (taxi || tx) {
        const orders = this.domain.ownedMobilityRepository;
        if (!orders) return null;
        const lock = (client: VoiceQueryExecutor) =>
          lockDispatch(orders, client, original.orderId);
        locked = tx
          ? await lock(tx)
          : await this.booking.repository.withTransaction(lock);
        if (
          !locked ||
          originalConditions(locked.order) !== originalConditions(original)
        )
          return null;
      }
      const capacity = await readCapacity(this.domain, tx);
      if (tx) await lockRebookProducts(tx);
      if (taxi && locked?.assignment && original.bookingQualification) {
        await capacity?.vehicles.prepareVehicleCapabilities([
          locked.assignment.vehicleId,
        ]);
        await this.domain.products?.prepareRuntimeProfileServiceProduct(
          "ordinary_taxi",
          original.bookingQualification.serviceProductCode,
        );
      }
      const command = bookingCommand(
        payload,
        pickup,
        dropoff,
        contacts,
        timing.mode === "scheduled"
          ? timing.pickup_at
          : new Date().toISOString(),
      );
      const result = await this.booking.drafts.qualifyResolved(
        sid,
        command,
        tx,
      );
      if (
        taxi &&
        (original.bookingQualification?.resourceScopeId !==
          result.bookingQualification.resourceScopeId ||
          (original.status !== "assigned" &&
            original.status !== "driver_accepted"))
      )
        return null;
      if (!this.stillQualified(result) || !hasBookingCapacity(capacity, result))
        return null;
      // `create_booking` refuses a proposal whose scope owner changed or was
      // never stored. The original order may not be cancelled for such a one.
      if (!isDeepStrictEqual(result.scopeOwner, payload.scopeOwner))
        return null;
      const dispatchHash =
        taxi && locked
          ? replacementDispatchHash(
              original,
              locked,
              result.bookingRequirements,
              capacity,
            )
          : null;
      if (taxi && !dispatchHash) return null;
      return { ...result, callerPhone: phone, capacity, dispatchHash, locked };
    } catch (err) {
      if (err instanceof ApiRequestError) return null;
      throw err;
    }
  }

  private async prepareReplacement(
    request: RebookRequest,
    args: Extract<VoiceAgentToolCall, { name: "prepare_booking" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    callId: string,
    voiceScope: VoiceResourceScopeRecord,
    booking: Record<string, unknown>,
    trip: string,
  ) {
    const { voiceSessionId: sid, leaseEpoch } = context.claims;
    const corr = context.trustedContext.executionRef;
    const repo = this.booking!.repository;
    const bookingRef = request.publicProjection.booking_ref;
    if (
      !request.attemptRef ||
      !request.taskRef ||
      request.taskRef !== args.task_ref ||
      typeof bookingRef !== "string" ||
      !context.authorizedOrderIds.includes(bookingRef)
    ) {
      return this.rejected(
        "prepare_booking",
        "RESOURCE_NOT_ACCESSIBLE",
        "無法核對本次換車要求。",
        corr,
      );
    }
    const authorization = await new VoiceBookingAuthorizationService(
      repo,
      this.domain?.ownedMobilityRepository,
    ).resolveOrderMutationAuthorization({
      voiceSessionId: sid,
      resourceScopeId: context.claims.resourceScopeId,
      orderId: bookingRef,
    });
    if (!authorization.authorized) {
      return this.rejected(
        "prepare_booking",
        "RESOURCE_NOT_ACCESSIBLE",
        "無法核對原單的換車授權。",
        corr,
      );
    }
    const order = await this.domain?.ownedMobility
      ?.getOrderForRead(bookingRef)
      .catch(() => null);
    const scope = booking.qualificationScope as {
      resourceScopeId: string;
      scopeVersion: number;
    };
    if (
      !order?.aggregateVersion ||
      order.orderId !== bookingRef ||
      !isOrderWithinVoiceScope(order, {
        brandId: voiceScope.brandId,
        resourceScopeId: voiceScope.scopeId,
        operatingUnitId: voiceScope.operatingUnitId,
        tenantId: extractTenantIdFromRuntimeMapping(voiceScope.runtimeMapping),
      }) ||
      !order.serviceProductCode ||
      !args.product_preference ||
      !isOrderCancelableWindow(order).cancelable ||
      !matchesRequest(
        request,
        args,
        order,
        callId,
        leaseEpoch,
        scope.resourceScopeId,
        scope.scopeVersion,
      )
    ) {
      return this.rejected(
        "prepare_booking",
        "ORDER_VERSION_CHANGED",
        "無法核對原單或換車條件，原單保留。請補齊接送點、時間、人數、行李及特殊需求，仍無法核對時請轉人工。",
        corr,
      );
    }
    if (
      args.booker_contact_ref ||
      args.passenger_contact_ref ||
      !rebookContacts(order)
    ) {
      return this.unavailable(
        "prepare_booking",
        "無法核對原單乘客與聯絡資料，原單保留，請轉人工協助。",
        corr,
      );
    }
    const locations = [args.pickup_location_ref, args.dropoff_location_ref];
    const payload = {
      ...booking,
      taskRef: request.taskRef,
      pickupPointRef: args.pickup_point_ref ?? null,
    };
    const result = await this.qualifyReplacement(
      order,
      payload,
      locations,
      context,
    );
    if (
      !result ||
      !matchesOriginalRoute(request, order, result.bookingQualification) ||
      result.bookingQualification.serviceProductCode ===
        order.serviceProductCode
    ) {
      return this.unavailable(
        "prepare_booking",
        "無法核實新產品、車型、人數或服務資格，原單保留，請轉人工協助。",
        corr,
      );
    }
    const q = result.bookingQualification;
    const expiresAt = new Date(
      Math.min(
        Date.parse(String(request.publicProjection.expires_at)),
        Date.parse(q.validUntil),
      ),
    ).toISOString();
    const rebook: RebookBinding = {
      attemptRef: request.attemptRef,
      bookingRef,
      identityGrantRef: authorization.grantRef,
      originalVersion: order.aggregateVersion,
      originalStatus: order.status,
      originalHash: originalConditions(order),
      dispatchHash: result.dispatchHash,
      qualificationHash: qualificationHash(result),
      product: q.serviceProductCode,
      lease: leaseEpoch,
      callId,
      expiresAt,
    };
    const refs = rebookRefs(request.attemptRef);
    const driverContact =
      result.bookingRequirements.driverContactRole === "booker"
        ? "代訂人"
        : "乘客";
    const summary = `一般計程車，${trip}。沿用原單乘客及代訂資料，司機聯絡${driverContact}`;
    const readback = `原訂單 ${bookingRef} 的取消與重訂分開處理。請另行確認是否建立新訂單：${summary}。新單與派車都不保證成功。`;
    const sealed = {
      ...payload,
      rebook,
      summary,
      readbackSeal: rebookSeal(readback, locations),
    };
    const intent = await repo.createOrGetTaskIntent({
      voiceSessionId: sid,
      taskRef: request.taskRef,
      operationRef: refs.createOp,
      action: "create_owned_order",
      effect: "create_booking",
    });
    const proposal = await repo.createProposal({
      voiceSessionId: sid,
      intentId: intent.intentId,
      taskRef: request.taskRef,
      operationRef: refs.createOp,
      proposalRef: refs.create,
      proposalVersion: 1,
      effect: "create_booking",
      resourceRefs: [bookingRef],
      resourceVersions: { [bookingRef]: request.resourceVersion! },
      payload: sealed,
      payloadHash: computePayloadHash(sealed),
      identityGrantRef: rebook.identityGrantRef,
      policyVersion: result.bookingRequirements.policyVersion,
      locationEvidenceRefs: locations,
      authoritativeReadback: readback,
      readbackVersion: rebookReadbackVersion,
      confirmationPurpose: "create_booking",
      expiresAt,
    });
    const stored = await verifiedBinding(repo, proposal, request);
    if (
      !stored ||
      proposal.status !== "prepared" ||
      stored.qualificationHash !== rebook.qualificationHash ||
      computePayloadHash({ ...sealed, rebook: stored }) !== proposal.payloadHash
    ) {
      return this.rejected(
        "prepare_booking",
        "ORDER_VERSION_CHANGED",
        "請重新核對換車要求。",
        corr,
      );
    }
    return this.ok(
      "prepare_booking",
      {
        task_ref: request.taskRef,
        operation_ref: refs.createOp,
        proposal_ref: refs.create,
        effect: "create_booking",
        service_product_code: q.serviceProductCode,
        booking_ref: bookingRef,
        expires_at: proposal.expiresAt,
        replacement_summary: summary,
        message:
          "新方案通過資格預查，尚未取消原單，未保留車輛，新單不保證成功。",
      },
      corr,
      ["prepare_booking_cancellation"],
    );
  }

  private async prepareRebookCancellation(
    order: OwnedOrderRecord,
    request: RebookRequest,
    grantRef: string | null,
    reason: string | undefined,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ) {
    const repo = this.booking!.repository;
    const { voiceSessionId: sid, leaseEpoch } = context.claims;
    const corr = context.trustedContext.executionRef;
    if (!request.attemptRef)
      return this.unavailable(
        "prepare_booking_cancellation",
        "請先預查新方案，尚未取消原單。",
        corr,
      );
    const refs = rebookRefs(request.attemptRef);
    const replacement = await repo.findProposalByRef(refs.create);
    const b =
      replacement && (await verifiedBinding(repo, replacement, request));
    if (
      !replacement ||
      !b ||
      replacement.status !== "prepared" ||
      grantRef !== b.identityGrantRef ||
      leaseEpoch !== b.lease ||
      b.originalHash !== originalConditions(order) ||
      b.bookingRef !== order.orderId ||
      b.callId !== (await repo.findSessionById(sid))?.callId
    ) {
      return this.rejected(
        "prepare_booking_cancellation",
        "ORDER_VERSION_CHANGED",
        "新方案或原單條件已失效，請重新核對。",
        corr,
      );
    }
    const result = await this.qualifyReplacement(
      order,
      replacement.payload,
      replacement.locationEvidenceRefs,
      context,
    );
    if (
      !result ||
      result.dispatchHash !== b.dispatchHash ||
      qualificationHash(result) !== b.qualificationHash ||
      !(Date.parse(b.expiresAt) > Date.now())
    ) {
      return this.unavailable(
        "prepare_booking_cancellation",
        "新方案資格已變動，原單保留。",
        corr,
      );
    }
    const terms = isOrderCancelableWindow(order);
    const deadline = order.cancelableUntil
      ? `取消期限為 ${order.cancelableUntil}。`
      : "";
    const release = b.dispatchHash ? "取消會一併解除原派車。" : "";
    const readback = `換車需要兩次確認。這次只取消原訂單 ${order.orderId}。${release}${deadline}${terms.policyNote}取消後原單不會自動恢復。新方案為${replacement.payload.summary}。需另行確認重訂，尚未保留車輛，新單與派車都不保證成功。請確認是否只取消原單？`;
    const payload = {
      bookingRef: order.orderId,
      expectedAggregateVersion: b.originalVersion,
      reason: reason ?? "passenger_requested",
      feeMinor: terms.feeMinor,
      feeKnown: terms.feeKnown,
      rebook: b,
      replacementHash: replacement.payloadHash,
      readbackSeal: rebookSeal(readback, []),
    };
    const intent = await repo.createOrGetTaskIntent({
      voiceSessionId: sid,
      taskRef: replacement.taskRef,
      operationRef: refs.cancelOp,
      action: "cancel_booking",
      effect: "cancel_booking",
      targetResourceType: "order",
      targetResourceRef: order.orderId,
    });
    const proposal = await repo.createProposal({
      voiceSessionId: sid,
      intentId: intent.intentId,
      taskRef: replacement.taskRef,
      operationRef: refs.cancelOp,
      proposalRef: refs.cancel,
      proposalVersion: 1,
      effect: "cancel_booking",
      resourceRefs: [order.orderId],
      resourceVersions: { [order.orderId]: String(b.originalVersion) },
      payload,
      payloadHash: computePayloadHash(payload),
      policyVersion: `cancel-policy-v1:${order.runtimeProfileCode}`,
      identityGrantRef: b.identityGrantRef,
      locationEvidenceRefs: [],
      amountMinor: terms.feeMinor,
      currency: "TWD",
      amountBasis: terms.feeKnown ? "fixed" : "estimate",
      authoritativeReadback: readback,
      readbackVersion: rebookReadbackVersion,
      confirmationPurpose: "cancel_booking",
      expiresAt: b.expiresAt,
    });
    if (
      proposal.status !== "prepared" ||
      proposal.payloadHash !== computePayloadHash(payload) ||
      !(await verifiedBinding(repo, proposal, request))
    ) {
      return this.rejected(
        "prepare_booking_cancellation",
        "ORDER_VERSION_CHANGED",
        "請重新核對取消條件。",
        corr,
      );
    }
    return this.ok(
      "prepare_booking_cancellation",
      {
        task_ref: proposal.taskRef,
        operation_ref: refs.cancelOp,
        proposal_ref: refs.cancel,
        effect: "cancel_booking",
        booking_ref: order.orderId,
        fee_minor: terms.feeMinor,
        fee_known: terms.feeKnown,
        currency: "TWD",
        policy_note: terms.policyNote,
        replacement_proposal_ref: refs.create,
        authoritative_readback: readback,
        expires_at: b.expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async handlePrepareBookingChange(
    args: Extract<
      VoiceAgentToolCall,
      { name: "prepare_booking_change" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo || !this.domain?.ownedMobility) {
      return this.unavailable(
        "prepare_booking_change",
        "Booking change domain service is unavailable.",
        corr,
      );
    }
    if (!context.authorizedOrderIds.includes(args.booking_ref)) {
      return this.rejected(
        "prepare_booking_change",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order is not accessible in this session.",
        corr,
      );
    }
    const authorization = new VoiceBookingAuthorizationService(
      repo,
      this.domain?.ownedMobilityRepository,
    );
    const prepareAuth = await authorization.resolveOrderMutationAuthorization({
      voiceSessionId: context.claims.voiceSessionId,
      resourceScopeId: context.claims.resourceScopeId,
      orderId: args.booking_ref,
    });
    if (
      !prepareAuth.authorized &&
      typeof repo.isEnabled === "function" &&
      repo.isEnabled()
    ) {
      return this.rejected(
        "prepare_booking_change",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order is not accessible in this session.",
        corr,
      );
    }
    const order = await this.domain.ownedMobility
      .getOrderForRead(args.booking_ref)
      .catch(() => null);
    if (!order) {
      return this.rejected(
        "prepare_booking_change",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order not found.",
        corr,
      );
    }
    const unchangeable = rejectUnchangeableOrder(order);
    if (unchangeable) {
      return this.rejected(
        "prepare_booking_change",
        unchangeable.errorCode,
        unchangeable.message,
        corr,
        {},
        unchangeable.suggestedNextActions,
      );
    }
    const badTime = this.rejectUnusablePickupTime(
      "prepare_booking_change",
      args.changes.timing,
      corr,
    );
    if (badTime) return badTime;

    const scope = await repo.findResourceScopeById(
      context.claims.resourceScopeId,
    );
    if (!scope)
      return this.unavailable(
        "prepare_booking_change",
        "Resource scope unavailable.",
        corr,
      );

    let updatedPickup: Record<string, unknown> | null = null;
    let updatedDropoff: Record<string, unknown> | null = null;
    if (args.changes.pickup_location_ref || args.changes.dropoff_location_ref) {
      [updatedPickup, updatedDropoff] = await Promise.all([
        args.changes.pickup_location_ref
          ? this.findLocationByLocationRef(
              context.claims.voiceSessionId,
              args.changes.pickup_location_ref,
            )
          : Promise.resolve(null),
        args.changes.dropoff_location_ref
          ? this.findLocationByLocationRef(
              context.claims.voiceSessionId,
              args.changes.dropoff_location_ref,
            )
          : Promise.resolve(null),
      ]);
      if (
        (args.changes.pickup_location_ref && !updatedPickup) ||
        (args.changes.dropoff_location_ref && !updatedDropoff)
      ) {
        // Only prepare_booking completes a missed select. Return the exact
        // call here.
        const locations: Partial<Record<StopField, Record<string, unknown>>> =
          {};
        for (const [field, ref, found] of [
          ["pickup", args.changes.pickup_location_ref, updatedPickup],
          ["dropoff", args.changes.dropoff_location_ref, updatedDropoff],
        ] as const)
          if (ref && !found)
            locations[field] = this.nextLocationStep(
              field,
              await this.currentLocationTask(
                context.claims.voiceSessionId,
                field,
              ),
              ref,
            );
        return this.unusableLocation("prepare_booking_change", locations, corr);
      }
    }

    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_chg",
        context.claims.voiceSessionId,
        "prepare_booking_change",
        newTaskSeed(context.trustedContext),
      );
    // A correction to this order supersedes its pending replacement even
    // if the model drops task_ref or changes only an ordinary field.
    const sid = context.claims.voiceSessionId;
    const replacing =
      isReplacementTask(args.task_ref) ||
      (typeof repo.listApplicationEvents === "function" &&
        (await latestRequest(repo, sid, { bookingRef: args.booking_ref })));
    const assessment = replacing
      ? { kind: "replace" as const }
      : await assessChange(order, args.changes, this.domain, repo);
    if (assessment.kind === "handoff") {
      return this.unavailable(
        "prepare_booking_change",
        "無法確認原派車能承接變更，原單保留，請轉人工協助。",
        corr,
      );
    }
    // Commit resolves a new pickup point without a location_ref the same way.
    if (args.changes.pickup_point_ref && !updatedPickup)
      updatedPickup =
        (await repo.findResolvedPickupByPointRef?.(
          sid,
          args.changes.pickup_point_ref,
        )) ?? null;
    const qualificationScope = {
      resourceScopeId: scope.scopeId,
      scopeVersion: scope.version,
    };
    const drafts = this.booking?.drafts;
    const previous = order.bookingQualification;
    // Authorization-only adapters can preview a passenger edit without
    // persistence or a draft service. A persisted change must always
    // recheck expired evidence, even for an edit that leaves the route alone.
    const canSubmit =
      repo.isEnabled?.() !== false ||
      typeof drafts?.qualifyResolved === "function";
    const routeNeedsCheck =
      previous &&
      (updatedPickup ||
        updatedDropoff ||
        args.changes.pickup_point_ref ||
        (canSubmit &&
          ![previous, previous.pickup, previous.dropoff].every(
            (stop) => Date.parse(stop?.validUntil) > Date.now(),
          )));
    // An inactive product can also look like zero capacity. Check a
    // time-only edit before recording a replacement request in that case.
    const checkTime =
      args.changes.timing && !replacing && !changesVehicleNeeds(args.changes);
    const editNeedsCheck =
      assessment.kind === "edit" && (args.changes.timing || routeNeedsCheck);
    // Legacy orders can preview an edit, but changeQualification still
    // requires the snapshot at confirmation before any order mutation.
    if (previous && (checkTime || editNeedsCheck)) {
      if (typeof drafts?.previewChange !== "function")
        return this.unavailable(
          "prepare_booking_change",
          "Booking qualification service unavailable.",
          corr,
        );
      if (
        args.changes.pickup_point_ref &&
        !this.isPickupPointRefConsistent(
          updatedPickup,
          args.changes.pickup_point_ref,
        )
      )
        return this.rejected(
          "prepare_booking_change",
          "LOCATION_AMBIGUOUS",
          "請重新選擇有效的上車點。",
          corr,
        );
      const input = changeQualification(
        order,
        args.changes,
        updatedPickup,
        updatedDropoff,
        qualificationScope,
      );
      if (!input.ok)
        return this.rejected(
          "prepare_booking_change",
          input.errorCode,
          input.message,
          corr,
        );
      try {
        await drafts.previewChange(sid, input.command);
      } catch (err) {
        const mapped = this.mapChangeQualificationError(err);
        if (!mapped) throw err;
        return this.rejected(
          "prepare_booking_change",
          mapped.errorCode,
          mapped.message,
          corr,
          {},
          mapped.suggestedNextActions,
        );
      }
    }
    if (assessment.kind === "replace") {
      const session = await repo.findSessionById(sid);
      if (
        !session ||
        session.leaseEpoch !== context.claims.leaseEpoch ||
        order.orderId !== args.booking_ref
      ) {
        return this.rejected(
          "prepare_booking_change",
          "OWNER_CHANGED",
          "Session or order changed.",
          corr,
        );
      }
      const replacementTask = replacementTaskRef(sid, order);
      if (
        isReplacementTask(args.task_ref) &&
        args.task_ref !== replacementTask
      ) {
        return this.rejected(
          "prepare_booking_change",
          "ORDER_VERSION_CHANGED",
          "原單已變更，請重新查詢。",
          corr,
        );
      }
      const projection = requestProjection(
        order,
        args.changes,
        session.callId,
        session.leaseEpoch,
        scope.scopeId,
        scope.version,
      );
      let request;
      try {
        request = await repo.appendApplicationEvent(
          {
            eventRef: this.deterministicRef(
              "rebook",
              sid,
              "prepare_booking_change",
              corr,
            ),
            voiceSessionId: sid,
            taskRef: replacementTask,
            eventType: rebookEvent,
            resourceVersion: String(order.aggregateVersion),
            publicProjection: projection,
            occurredAt: new Date().toISOString(),
          },
          undefined,
          async (tx) => {
            const current = await repo.findSessionById(sid, tx);
            // A grant can expire while another writer owns this order.
            // Check its lifetime and the request only after the lock wait.
            const locked =
              await this.domain?.ownedMobilityRepository?.findOrderForUpdate(
                tx,
                args.booking_ref,
              );
            const liveScope = await repo.findResourceScopeById(
              scope.scopeId,
              tx,
            );
            if (
              !current ||
              current.callId !== session.callId ||
              current.leaseEpoch !== context.claims.leaseEpoch ||
              current.resourceScopeId !== scope.scopeId ||
              current.controlOwner !== "ai" ||
              current.dialogState === "closed" ||
              resolveSessionConversationMode(current) !== "active" ||
              liveScope?.status !== "active" ||
              liveScope.version !== scope.version
            )
              throw new ApiRequestError(
                409,
                "OWNER_CHANGED",
                "通話或服務範圍已變更。",
              );
            const latest = await latestRequest(
              repo,
              sid,
              { bookingRef: args.booking_ref },
              tx,
            );
            if (await cancellationCommitted(repo, sid, latest, tx))
              throw new ApiRequestError(
                409,
                "ORDER_VERSION_CHANGED",
                "原取消操作已受理，請查詢兩筆操作。",
              );
            const access =
              await authorization.resolveOrderMutationAuthorization({
                voiceSessionId: sid,
                resourceScopeId: scope.scopeId,
                orderId: args.booking_ref,
                expectedGrantRef: prepareAuth.authorized
                  ? prepareAuth.grantRef
                  : null,
                executor: tx,
              });
            if (!access.authorized)
              throw new ApiRequestError(
                403,
                "RESOURCE_NOT_ACCESSIBLE",
                "無法核對原單授權。",
              );
            if (
              !locked ||
              originalConditions(locked.order) !== projection.original_hash ||
              !(Date.parse(projection.expires_at) > Date.now())
            )
              throw new ApiRequestError(
                409,
                "ORDER_VERSION_CHANGED",
                "原單已變更或要求已過期，請重新查詢。",
              );
          },
        );
      } catch (err) {
        if (!(err instanceof ApiRequestError)) throw err;
        return this.rejected(
          "prepare_booking_change",
          err.code === "OWNER_CHANGED" || err.code === "RESOURCE_NOT_ACCESSIBLE"
            ? err.code
            : "ORDER_VERSION_CHANGED",
          err.message,
          corr,
        );
      }
      return this.ok(
        "prepare_booking_change",
        {
          task_ref: request.taskRef,
          booking_ref: order.orderId,
          requires_rebooking: true,
          order_version: order.aggregateVersion,
          message:
            "跨產品換車須另訂新單。請以此 task_ref 及指定產品預查新方案，未核對前保留原單。",
        },
        corr,
        ["prepare_booking"],
      );
    }
    const operationRef = this.deterministicRef(
      "op_chg",
      context.claims.voiceSessionId,
      "prepare_booking_change",
      taskRef,
    );
    const diffDescriptions: string[] = [];
    if (args.changes.timing) {
      diffDescriptions.push(
        args.changes.timing.mode === "scheduled"
          ? `乘車時間改為 ${args.changes.timing.pickup_at}`
          : "改為即時乘車",
      );
    }
    if (args.changes.passenger_count !== undefined) {
      diffDescriptions.push(`乘客人數改為 ${args.changes.passenger_count} 位`);
    }
    if (args.changes.luggage_count !== undefined) {
      diffDescriptions.push(`行李數改為 ${args.changes.luggage_count} 件`);
    }
    if (args.changes.luggage_size !== undefined) {
      diffDescriptions.push(`行李尺寸改為 ${args.changes.luggage_size}`);
    }
    if (args.changes.required_capabilities !== undefined) {
      diffDescriptions.push(
        `特殊需求改為 ${args.changes.required_capabilities.join("、") || "無"}`,
      );
    }
    if (args.changes.pickup_location_ref) {
      diffDescriptions.push("更新上車地點");
    }
    if (args.changes.pickup_point_ref) {
      diffDescriptions.push(`更新上車點 ${args.changes.pickup_point_ref}`);
    }
    if (args.changes.dropoff_location_ref) {
      diffDescriptions.push("更新下車地點");
    }
    if (args.changes.passenger_instructions !== undefined) {
      diffDescriptions.push("更新接送指示");
    }
    const {
      timing,
      passenger_count,
      luggage_count,
      luggage_size,
      required_capabilities,
      passenger_instructions,
    } = args.changes;
    const pickup = updatedPickup && spokenStop(updatedPickup, "新的上車點");
    const dropoff = updatedDropoff && spokenStop(updatedDropoff, "新的下車點");
    const code = spokenOrder(args.booking_ref);
    const authoritativeReadback = fitReadback(
      (say, brief) => {
        const label = (full: string, short: string) =>
          `${brief ? short : full}改為 `;
        const changes = [
          timing &&
            (timing.mode === "scheduled"
              ? label("乘車時間", "時間") + spokenTime(timing.pickup_at)
              : "改為即時乘車"),
          passenger_count !== undefined &&
            `${label("乘客人數", "人數")}${passenger_count} 位`,
          luggage_count !== undefined &&
            `${label("行李數", "行李")}${luggage_count} 件`,
          luggage_size &&
            label("行李尺寸", "行李尺寸") + LUGGAGE_SIZES[luggage_size],
          required_capabilities &&
            label("特殊需求", "需求") +
              (sayNeeds(required_capabilities, brief) || "無"),
          pickup
            ? label("上車地點", "上車") + say(pickup)
            : args.changes.pickup_point_ref && "更新上車點",
          dropoff && label("下車地點", "下車") + say(dropoff),
          passenger_instructions !== undefined &&
            label("接送指示", "接送指示") +
              (sayInstructions(passenger_instructions) || "無"),
        ];
        return `${brief ? "" : "請確認"}修改訂單 ${code}：${changes.filter(Boolean).join("、")}。`;
      },
      { full: "確認後才會送出變更。", brief: "請問正確嗎？" },
    );
    const payload = {
      bookingRef: args.booking_ref,
      changes: args.changes,
      ...(assessment.dispatchHash
        ? { dispatchHash: assessment.dispatchHash }
        : {}),
      qualificationScope,
      expectedAggregateVersion: order.aggregateVersion ?? 1,
    };
    const expiresAt = new Date(Date.now() + 180_000).toISOString();

    const proposal = await this.savePreparedProposal(
      "prepare_booking_change",
      context,
      {
        operationRef,
        taskRef,
        action: "change_booking",
        effect: "change_booking",
        targetResourceType: "order",
        targetResourceRef: args.booking_ref,
        resourceRefs: [args.booking_ref],
        payload,
        payloadHash: computePayloadHash(payload),
        resourceVersions: {
          [args.booking_ref]: String(order.aggregateVersion ?? 1),
        },
        policyVersion: `order-v${order.aggregateVersion ?? 1}`,
        identityGrantRef: prepareAuth.authorized ? prepareAuth.grantRef : null,
        locationEvidenceRefs: [
          ...(args.changes.pickup_location_ref
            ? [args.changes.pickup_location_ref]
            : []),
          ...(args.changes.dropoff_location_ref
            ? [args.changes.dropoff_location_ref]
            : []),
        ],
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: "change_booking",
        expiresAt,
      },
      args.changes.pickup_location_ref ||
        args.changes.dropoff_location_ref ||
        args.task_ref
        ? { task_ref: args.task_ref, ...args.changes }
        : undefined,
    );
    if ("outcome" in proposal) return proposal;

    return this.ok(
      "prepare_booking_change",
      {
        task_ref: taskRef,
        operation_ref: proposal.operationRef,
        proposal_ref: proposal.proposalRef,
        effect: "change_booking",
        booking_ref: args.booking_ref,
        diff_summary: diffDescriptions.join("、"),
        authoritative_readback: authoritativeReadback,
        expires_at: proposal.expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async handlePrepareBookingCancellation(
    args: Extract<
      VoiceAgentToolCall,
      { name: "prepare_booking_cancellation" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo || !this.domain?.ownedMobility) {
      return this.unavailable(
        "prepare_booking_cancellation",
        "Cancellation domain service is unavailable.",
        corr,
      );
    }
    if (!context.authorizedOrderIds.includes(args.booking_ref)) {
      return this.rejected(
        "prepare_booking_cancellation",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order is not accessible in this session.",
        corr,
      );
    }
    const prepareAuth = await new VoiceBookingAuthorizationService(
      repo,
      this.domain?.ownedMobilityRepository,
    ).resolveOrderMutationAuthorization({
      voiceSessionId: context.claims.voiceSessionId,
      resourceScopeId: context.claims.resourceScopeId,
      orderId: args.booking_ref,
    });
    if (
      !prepareAuth.authorized &&
      typeof repo.isEnabled === "function" &&
      repo.isEnabled()
    ) {
      return this.rejected(
        "prepare_booking_cancellation",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order is not accessible in this session.",
        corr,
      );
    }
    const order = await this.domain.ownedMobility
      .getOrderForRead(args.booking_ref)
      .catch(() => null);
    if (!order) {
      return this.rejected(
        "prepare_booking_cancellation",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order not found.",
        corr,
      );
    }

    const evaluation = isOrderCancelableWindow(order);
    if (!evaluation.cancelable) {
      return this.rejected(
        "prepare_booking_cancellation",
        "ORDER_VERSION_CHANGED",
        evaluation.policyNote,
        corr,
        { booking_ref: args.booking_ref, status: order.status },
      );
    }

    const sid = context.claims.voiceSessionId;
    const request =
      typeof repo.listApplicationEvents === "function" &&
      (await latestRequest(repo, sid, {
        bookingRef: args.booking_ref,
        ...(args.task_ref ? { taskRef: args.task_ref } : {}),
      }));
    if (request || isReplacementTask(args.task_ref)) {
      if (
        !request ||
        request.publicProjection.booking_ref !== args.booking_ref ||
        request.taskRef !== args.task_ref
      ) {
        return this.unavailable(
          "prepare_booking_cancellation",
          "請先核對這張原單的新方案，尚未取消。",
          corr,
        );
      }
      return this.prepareRebookCancellation(
        order,
        request,
        prepareAuth.authorized ? prepareAuth.grantRef : null,
        args.reason,
        context,
      );
    }

    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_cancel",
        context.claims.voiceSessionId,
        "prepare_booking_cancellation",
        newTaskSeed(context.trustedContext),
      );
    const operationRef = this.deterministicRef(
      "op_cancel",
      context.claims.voiceSessionId,
      "prepare_booking_cancellation",
      taskRef,
    );
    const authoritativeReadback = `請確認是否取消訂單 ${spokenOrder(args.booking_ref)}：${evaluation.policyNote}`;
    const payload = {
      bookingRef: args.booking_ref,
      reason: args.reason ?? "passenger_requested",
      feeMinor: evaluation.feeMinor,
      feeKnown: evaluation.feeKnown,
      expectedAggregateVersion: order.aggregateVersion ?? 1,
      journeyUnderway: isJourneyUnderway(order),
    };
    const expiresAt = new Date(Date.now() + 180_000).toISOString();

    const proposal = await this.savePreparedProposal(
      "prepare_booking_cancellation",
      context,
      {
        operationRef,
        taskRef,
        action: "cancel_booking",
        effect: "cancel_booking",
        targetResourceType: "order",
        targetResourceRef: args.booking_ref,
        resourceRefs: [args.booking_ref],
        payload,
        payloadHash: computePayloadHash(payload),
        resourceVersions: {
          [args.booking_ref]: String(order.aggregateVersion ?? 1),
        },
        policyVersion: `cancel-policy-v1:${order.runtimeProfileCode}`,
        identityGrantRef: prepareAuth.authorized ? prepareAuth.grantRef : null,
        locationEvidenceRefs: [],
        amountMinor: evaluation.feeMinor,
        currency: "TWD",
        amountBasis: evaluation.feeKnown ? "fixed" : "estimate",
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: "cancel_booking",
        expiresAt,
      },
    );
    if ("outcome" in proposal) return proposal;

    return this.ok(
      "prepare_booking_cancellation",
      {
        task_ref: taskRef,
        operation_ref: proposal.operationRef,
        proposal_ref: proposal.proposalRef,
        effect: "cancel_booking",
        booking_ref: args.booking_ref,
        fee_minor: evaluation.feeMinor,
        fee_known: evaluation.feeKnown,
        currency: "TWD",
        policy_note: evaluation.policyNote,
        authoritative_readback: authoritativeReadback,
        expires_at: proposal.expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async handlePrepareCustomerCase(
    args: Extract<
      VoiceAgentToolCall,
      { name: "prepare_customer_case" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "prepare_customer_case",
        "Customer case repository unavailable.",
        corr,
      );
    }
    if (
      args.booking_ref &&
      !context.authorizedOrderIds.includes(args.booking_ref)
    ) {
      return this.rejected(
        "prepare_customer_case",
        "RESOURCE_NOT_ACCESSIBLE",
        "Referenced booking is not accessible under this session.",
        corr,
      );
    }
    if (args.mode === "append") {
      if (
        !args.case_ref ||
        !(await this.isCaseAuthorizedForSession(
          repo,
          context.claims.voiceSessionId,
          args.case_ref,
          context.authorizedOrderIds,
        ))
      ) {
        return this.rejected(
          "prepare_customer_case",
          "RESOURCE_NOT_ACCESSIBLE",
          "Customer case is not accessible under this session.",
          corr,
        );
      }
    }
    const effect: VoiceProposalEffect =
      args.mode === "append" ? "append_customer_case" : "create_customer_case";
    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_case",
        context.claims.voiceSessionId,
        "prepare_customer_case",
        newTaskSeed(context.trustedContext),
      );
    const operationRef = this.deterministicRef(
      "op_case",
      context.claims.voiceSessionId,
      "prepare_customer_case",
      taskRef,
    );
    const categoryLabel =
      args.category === "lost_property"
        ? "遺失物協尋"
        : args.category === "complaint"
          ? "客服反映"
          : "一般諮詢";
    const authoritativeReadback =
      args.mode === "append"
        ? `我將為您補充案件 ${args.case_ref} 的說明內容，請確認是否送出。`
        : fitFreeText(
            args.description,
            (text) =>
              `我為您建立${categoryLabel}案件：${text}，確認後會立即立案。`,
          );
    const payload = {
      mode: args.mode,
      category: args.category,
      bookingRef: args.booking_ref ?? null,
      caseRef: args.case_ref ?? null,
      description: args.description,
      contactRef: args.contact_ref ?? null,
    };
    const expiresAt = new Date(Date.now() + 180_000).toISOString();
    const proposal = await this.savePreparedProposal(
      "prepare_customer_case",
      context,
      {
        operationRef,
        taskRef,
        action: effect,
        effect,
        targetResourceType: "customer_case",
        targetResourceRef: args.case_ref ?? null,
        resourceRefs: [
          ...(args.booking_ref ? [args.booking_ref] : []),
          ...(args.case_ref ? [args.case_ref] : []),
        ],
        payload,
        payloadHash: computePayloadHash(payload),
        resourceVersions: {},
        policyVersion: "case-intake-v1",
        locationEvidenceRefs: [],
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: effect,
        expiresAt,
      },
    );
    if ("outcome" in proposal) return proposal;

    return this.ok(
      "prepare_customer_case",
      {
        task_ref: taskRef,
        operation_ref: proposal.operationRef,
        proposal_ref: proposal.proposalRef,
        effect,
        category: args.category,
        authoritative_readback: authoritativeReadback,
        expires_at: proposal.expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async handleGetCustomerCase(
    args: Extract<VoiceAgentToolCall, { name: "get_customer_case" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo || !this.domain?.complaints) {
      return this.unavailable(
        "get_customer_case",
        "Customer case service unavailable.",
        corr,
      );
    }
    const links = await repo.listCallResourceLinks(
      context.claims.voiceSessionId,
      "customer_case",
    );
    const grants = await repo.listActiveIdentityGrants(
      context.claims.voiceSessionId,
      "case_access",
    );
    const accessibleRefs = new Set([
      ...links.map((l) => l.resourceRef),
      ...grants.flatMap((g) => g.allowedResourceRefs),
    ]);
    const targetCaseNo = args.case_ref ?? [...accessibleRefs][0];
    if (!targetCaseNo || !accessibleRefs.has(targetCaseNo)) {
      return this.rejected(
        "get_customer_case",
        "RESOURCE_NOT_ACCESSIBLE",
        "Customer case is not accessible in this session.",
        corr,
      );
    }
    const c = await this.domain.complaints.getComplaintCaseForOps(targetCaseNo);
    if (!c) {
      return this.rejected(
        "get_customer_case",
        "RESOURCE_NOT_ACCESSIBLE",
        "Customer case not found.",
        corr,
      );
    }
    // Passenger-safe projection only: never return raw internal ops investigation notes
    return this.ok(
      "get_customer_case",
      {
        case_ref: c.caseNo,
        category: c.category,
        status: c.status,
        created_at: c.createdAt,
        updated_at: c.updatedAt,
      },
      corr,
    );
  }

  private async handlePrepareRefund(
    args: Extract<VoiceAgentToolCall, { name: "prepare_refund" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo || !this.domain?.paymentRefund) {
      return this.unavailable(
        "prepare_refund",
        "Payment refund domain service is unavailable.",
        corr,
      );
    }
    if (!context.authorizedOrderIds.includes(args.booking_ref)) {
      return this.rejected(
        "prepare_refund",
        "RESOURCE_NOT_ACCESSIBLE",
        "Order is not accessible for refund.",
        corr,
      );
    }
    const grants = await repo.listActiveIdentityGrants(
      context.claims.voiceSessionId,
      "refund_access",
    );
    const activeGrant = grants.find((g) =>
      this.isRefundGrantAuthorizedForOrder(g, args.booking_ref),
    );
    if (!activeGrant) {
      const available = availableVoiceIdentityMethods(this.domain?.otp);
      return this.rejected(
        "prepare_refund",
        "IDENTITY_REQUIRED",
        "An active refund_access identity grant covering this booking is required.",
        corr,
        { available_methods: available },
        this.identityVerificationNextActions(available),
      );
    }

    const runtimeMapping =
      context.verifiedCallScope?.resourceScope.runtimeMapping;
    const policyAutoMaxMinor =
      typeof runtimeMapping?.voiceAutoRefundMaxMinor === "number"
        ? runtimeMapping.voiceAutoRefundMaxMinor
        : 0;
    const eligibility =
      await this.domain.paymentRefund.evaluateVoiceRefundEligibility({
        orderId: args.booking_ref,
        ...(args.requested_amount_minor !== undefined
          ? { requestedAmountMinor: args.requested_amount_minor }
          : {}),
        policyAutoMaxMinor,
      });

    if (eligibility.eligibility === "ineligible") {
      return this.rejected(
        "prepare_refund",
        "REFUND_NOT_ELIGIBLE",
        eligibility.reason,
        corr,
        {
          booking_ref: args.booking_ref,
          eligibility: "ineligible",
          payment_status: eligibility.paymentStatus,
        },
      );
    }

    const effect: VoiceProposalEffect =
      eligibility.eligibility === "eligible_auto"
        ? "execute_policy_refund"
        : "submit_refund_review";
    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_refund",
        context.claims.voiceSessionId,
        "prepare_refund",
        newTaskSeed(context.trustedContext),
      );
    const operationRef = this.deterministicRef(
      "op_refund",
      context.claims.voiceSessionId,
      "prepare_refund",
      taskRef,
    );
    const authoritativeReadback =
      effect === "execute_policy_refund"
        ? `此筆訂單符合自動退款條件，金額 ${eligibility.refundableAmountMinor} 元將退回原付款方式，請問確認執行嗎？`
        : `此筆退款申請需要提交人工審核（${eligibility.reason}），確認後我會為您送出審核申請。`;

    const activeGrantRef = activeGrant.grantRef;
    const payload = {
      bookingRef: args.booking_ref,
      reason: args.reason,
      requestedAmountMinor: args.requested_amount_minor ?? null,
      refundableAmountMinor: eligibility.refundableAmountMinor,
      policyAutoMaxMinor,
      grantRef: activeGrantRef,
    };
    const expiresAt = new Date(Date.now() + 180_000).toISOString();
    const proposal = await this.savePreparedProposal(
      "prepare_refund",
      context,
      {
        operationRef,
        taskRef,
        action: effect,
        effect,
        targetResourceType: "refund",
        targetResourceRef: args.booking_ref,
        resourceRefs: [args.booking_ref],
        payload,
        payloadHash: computePayloadHash(payload),
        resourceVersions: {},
        policyVersion: `refund-policy-v1:auto-${policyAutoMaxMinor}`,
        identityGrantRef: activeGrantRef,
        locationEvidenceRefs: [],
        amountMinor: eligibility.refundableAmountMinor,
        currency: eligibility.currency,
        amountBasis: effect === "execute_policy_refund" ? "fixed" : "estimate",
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: effect,
        expiresAt,
      },
    );
    if ("outcome" in proposal) return proposal;

    return this.ok(
      "prepare_refund",
      {
        task_ref: taskRef,
        operation_ref: proposal.operationRef,
        proposal_ref: proposal.proposalRef,
        eligibility: eligibility.eligibility,
        effect,
        amount_minor: eligibility.refundableAmountMinor,
        currency: eligibility.currency,
        authoritative_readback: authoritativeReadback,
        expires_at: proposal.expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async verifiedCallbackDestination(
    repo: VoiceBookingRepository,
    sid: string,
    contactRef: string,
    tx?: VoiceQueryExecutor,
  ) {
    const grants = await repo.listActiveIdentityGrants(
      sid,
      "callback_contact",
      tx,
    );
    const grant = grants.find(
      (g) =>
        g.voiceSessionId === sid &&
        g.purpose === "callback_contact" &&
        g.actorRole === "callback_recipient" &&
        g.contactRef === contactRef &&
        !g.revokedAt &&
        Date.parse(g.expiresAt) > Date.now(),
    );
    if (!grant?.maskedDestination) return null;
    const destination = await this.resolveVerifiedContactDestination(
      repo,
      sid,
      contactRef,
      tx,
    );
    if (!destination?.eventRef) return null;
    const { phone, eventRef } = destination;
    if (
      !verificationTargetSchema.safeParse({ kind: "claimed_contact", phone })
        .success ||
      maskPhone(phone) !== grant.maskedDestination
    )
      return null;
    return {
      phone,
      eventRef,
      grantRef: grant.grantRef,
      maskedDestination: grant.maskedDestination,
    };
  }

  private async handlePrepareCallback(
    args: Extract<VoiceAgentToolCall, { name: "prepare_callback" }>["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "prepare_callback",
        "Callback storage unavailable.",
        corr,
      );
    }
    const sid = context.claims.voiceSessionId;
    const destination = await this.verifiedCallbackDestination(
      repo,
      sid,
      args.contact_ref,
    );
    const contactVersion = destination
      ? await this.booking!.contacts.getCallbackContactVersion(sid)
      : null;
    if (!destination || contactVersion === null) {
      const available = availableVoiceIdentityMethods(this.domain?.otp);
      return this.rejected(
        "prepare_callback",
        "IDENTITY_REQUIRED",
        "A verified callback contact_ref is required before scheduling a callback.",
        corr,
        { available_methods: available },
        this.identityVerificationNextActions(available),
      );
    }
    // The queue is a binding for edits, never an instruction to cancel.
    // Only replaceHandoffRef authorizes replacement at confirmation time.
    let waitingHandoffRef: string | undefined;
    if (!args.replace_handoff_ref) {
      const session = await repo.findSessionById(sid);
      if (
        session &&
        resolveSessionConversationMode(session) === "handoff_wait"
      ) {
        const queue = await repo.findActiveHandoffForSession(sid);
        if (!queue?.handoffId || queue.voiceSessionId !== sid)
          return this.rejected(
            "prepare_callback",
            "RESOURCE_NOT_ACCESSIBLE",
            "The waiting queue is no longer available.",
            corr,
          );
        waitingHandoffRef = queue.handoffId;
      }
    }
    const taskRef =
      args.task_ref ??
      this.deterministicRef(
        "task_cb",
        context.claims.voiceSessionId,
        "prepare_callback",
        newTaskSeed(context.trustedContext),
      );
    const operationRef = this.deterministicRef(
      "op_cb",
      context.claims.voiceSessionId,
      "prepare_callback",
      taskRef,
    );
    const replaceNote = args.replace_handoff_ref
      ? "並取消目前專員排隊等候"
      : "";
    const spokenWindow = args.callback_window
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/g, (iso) =>
        spokenTime(iso),
      )
      .replace(/\s*(?:\.\.|\/)\s*/, "到");
    const readbackWith = (window: string) =>
      `請確認回撥至 ${destination.maskedDestination}，時段 ${window}${replaceNote ? `，${replaceNote}` : ""}，確認後才會建立。`;
    let authoritativeReadback = readbackWith(args.callback_window);
    if (estimateReadbackMs(authoritativeReadback) > MAX_READBACK_MS)
      authoritativeReadback = readbackWith(spokenWindow);
    const payload = {
      contactRef: args.contact_ref,
      // Pin the append-only verification event, even for numbers sharing a mask.
      verificationEventRef: destination.eventRef,
      contactVersion,
      maskedDestination: destination.maskedDestination,
      callbackWindow: args.callback_window,
      pendingGoal: args.pending_goal,
      replaceHandoffRef: args.replace_handoff_ref ?? null,
      ...(waitingHandoffRef ? { waitingHandoffRef } : {}),
      ...(waitingHandoffRef || args.replace_handoff_ref
        ? { waitingLeaseEpoch: context.claims.leaseEpoch }
        : {}),
    };
    const expiresAt = new Date(Date.now() + 180_000).toISOString();
    const proposal = await this.savePreparedProposal(
      "prepare_callback",
      context,
      {
        operationRef,
        taskRef,
        action: "schedule_callback",
        effect: "schedule_callback",
        targetResourceType: "callback",
        resourceRefs: args.replace_handoff_ref
          ? [args.replace_handoff_ref]
          : [],
        payload,
        payloadHash: computePayloadHash(payload),
        resourceVersions: {},
        policyVersion: "callback-v1",
        identityGrantRef: destination.grantRef,
        locationEvidenceRefs: [],
        authoritativeReadback,
        readbackVersion: "v1",
        confirmationPurpose: "schedule_callback",
        expiresAt,
      },
    );
    if ("outcome" in proposal) return proposal;

    return this.ok(
      "prepare_callback",
      {
        task_ref: taskRef,
        operation_ref: proposal.operationRef,
        proposal_ref: proposal.proposalRef,
        effect: "schedule_callback",
        authoritative_readback: authoritativeReadback,
        expires_at: proposal.expiresAt,
      },
      corr,
      ["present_confirmation"],
    );
  }

  private async handlePresentConfirmation(
    proposalRef: string,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    if (!this.booking) {
      return this.unavailable(
        "present_confirmation",
        "Confirmation service unavailable.",
        corr,
      );
    }
    // The media worker retires a proposal once a stop it saw selected is
    // replaced. It cannot see a selection prepare_booking made, so never read
    // back a stop the caller has replaced. Commit still checks expiry.
    const sid = context.claims.voiceSessionId;
    const booking =
      await this.booking.repository.findProposalByRef?.(proposalRef);
    if (
      booking?.voiceSessionId === sid &&
      booking.effect === "create_booking" &&
      !isRebook(booking)
    ) {
      for (const ref of booking.locationEvidenceRefs)
        if (await this.isReplacedStop(sid, ref))
          return this.rejected(
            "present_confirmation",
            "PROPOSAL_EXPIRED",
            "The pickup or dropoff of this proposal has changed. Call prepare_booking again with this task_ref and the current locations.",
            corr,
            { revalidation_required: true, task_ref: booking.taskRef },
            ["prepare_booking"],
          );
      const refused = await this.refuseStaleFare(booking, context);
      if (refused) return refused;
    }
    const res = await this.booking.confirmation.presentProposalConfirmation({
      voiceSessionId: context.claims.voiceSessionId,
      proposalRef,
      trustedContext: context.trustedContext,
      authorizedOrderIds: context.authorizedOrderIds,
    });
    if (!res.ok) {
      const rejected = this.rejected(
        "present_confirmation",
        res.errorCode,
        res.message,
        corr,
        res.expiry,
        res.unplayable && ["request_handoff"],
      );
      if (res.expiry)
        rejected.suggested_next_actions = [
          "get_operation_status",
          "request_handoff",
        ];
      return rejected;
    }
    return this.ok(
      "present_confirmation",
      {
        confirmation_id: res.confirmationId,
        readback_playback_id: res.readbackPlaybackId,
        proposal_ref: res.proposal.proposalRef,
        proposal_version: res.proposal.proposalVersion,
        effect: res.proposal.effect,
        authoritative_readback: res.proposal.authoritativeReadback,
        expires_at: res.proposal.expiresAt,
      },
      corr,
      ["respond_to_confirmation"],
    );
  }

  /**
   * The summary of an immediate ride is only played while the ride is offered on
   * the basis it was prepared on, see fareRefusal. Otherwise the proposal and its
   * open confirmation are retired together. A catalog that cannot be read
   * changes nothing: the summary is neither played nor retired. A change after
   * this check is found when the caller answers.
   */
  private async refuseStaleFare(
    proposal: VoiceProposalRecord,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult | undefined> {
    const repo = this.booking!.repository;
    const { voiceSessionId: sid, resourceScopeId } = context.claims;
    const { executionRef: corr, leaseEpoch } = context.trustedContext;
    const { timing, productPreference } = proposal.payload as {
      timing?: { mode?: unknown };
      productPreference?: string;
    };
    if (timing?.mode !== "on_demand") return;
    // Without a catalog no summary has a basis, and no order can be priced.
    if (!this.domain?.products && !proposal.payload.fareBasis) return;
    let basis: FareBasis;
    try {
      basis = await this.currentFareBasis(
        timing?.mode,
        productPreference,
        await repo.findResourceScopeById(resourceScopeId),
      );
    } catch {
      return this.unavailable(
        "present_confirmation",
        "目前無法核對計費方式，摘要尚未播放。請再試一次，仍無法核對時請轉人工協助。",
        corr,
        {},
        ["present_confirmation", "request_handoff"],
      );
    }
    const refusal = fareRefusal(proposal.payload, basis);
    if (!refusal) return;
    const retired = await repo.withTransaction(async (tx) => {
      const session = await repo.findSessionById(sid, tx, true);
      const current = await repo.findProposalByRef(proposal.proposalRef, tx);
      // presentProposalConfirmation refuses these itself, for its own reason.
      if (
        session?.controlOwner !== "ai" ||
        session.dialogState === "closed" ||
        session.leaseEpoch !== leaseEpoch ||
        session.conversationMode === "handoff_wait" ||
        !current ||
        ["invalidated", "expired", "consumed"].includes(current.status)
      )
        return false;
      await repo.updateProposalStatus(current.proposalId, "invalidated", tx);
      await tx.query(
        `UPDATE voice.confirmation SET state = 'invalidated'
         WHERE voice_session_id = $1 AND proposal_id = $2
           AND state IN ('readback_playing', 'awaiting_answer')`,
        [sid, current.proposalId],
      );
      // Another request of this call may be waiting for its own answer.
      await tx.query(
        `UPDATE voice.session SET confirmation_state = 'invalidated',
           active_confirmation_id = NULL, session_version = session_version + 1
         WHERE voice_session_id = $1 AND active_confirmation_id IN
           (SELECT confirmation_id FROM voice.confirmation WHERE proposal_id = $2)`,
        [sid, current.proposalId],
      );
      return true;
    });
    if (!retired) return;
    const { errorCode, message, suggestedNextActions } = refusal;
    return this.rejected(
      "present_confirmation",
      errorCode,
      message,
      corr,
      { revalidation_required: true, task_ref: proposal.taskRef },
      suggestedNextActions,
    );
  }

  private async handleRespondToConfirmation(
    args: Extract<
      VoiceAgentToolCall,
      { name: "respond_to_confirmation" }
    >["args"],
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!this.booking || !repo) {
      return this.unavailable(
        "respond_to_confirmation",
        "Confirmation service unavailable.",
        corr,
      );
    }
    const session = await repo.findSessionById(context.claims.voiceSessionId);
    const brandId =
      context.verifiedCallScope?.resourceScope.brandId ?? "default";
    const callId = session?.callId ?? context.claims.voiceSessionId;

    // Only an independently confirmed create can open tracking. A rejection
    // before the callback (including reused speech) is not a failed order.
    let replacement: VoiceProposalRecord | undefined;
    const syncReplacement = async (
      proposal: VoiceProposalRecord,
      replay = false,
    ) =>
      rebookFollowup(
        repo,
        context,
        proposal.taskRef,
        proposal.operationRef,
        replay ? "replay" : "confirmed",
      ).catch(() => null);
    let uncertainFailure: Record<string, unknown> | undefined;
    let onConfirmedInvoked = false;
    let onConfirmedResult:
      | Awaited<
          ReturnType<VoiceDomainToolPorts["executeConfirmedProposalEffect"]>
        >
      | undefined;

    let res: Awaited<
      ReturnType<VoiceConfirmationService["respondToProposalConfirmation"]>
    >;
    try {
      res = await this.booking.confirmation.respondToProposalConfirmation({
        voiceSessionId: context.claims.voiceSessionId,
        proposalRef: args.proposal_ref,
        decision: args.decision,
        trustedContext: context.trustedContext,
        authorizedOrderIds: context.authorizedOrderIds,
        signal: context.signal,
        onConfirmed: async (tx, proposal, confirmationId) => {
          onConfirmedInvoked = true;
          // Only a classified rejection keeps the answer consumed. Thrown
          // errors (including a create receipt write failure) still roll
          // back the whole confirmation and allow the original retry.
          const binding = isRebook(proposal)
            ? (proposal.payload.rebook as RebookBinding)
            : null;
          if (binding && proposal.effect === "create_booking")
            replacement = proposal;
          if (binding) await tx.query("SAVEPOINT voice_rebook_effect");
          const effectOutcome = await this.executeConfirmedProposalEffect(
            proposal,
            confirmationId,
            context,
            brandId,
            callId,
            tx,
          );
          if (!effectOutcome.ok) {
            // Nothing was written for the order in either case below, so commit
            // instead of rolling back. A thrown persistence error still rolls
            // back the entire confirmation.
            if (
              effectOutcome.qualificationRejected ||
              effectOutcome.revalidate
            ) {
              let data: Record<string, unknown> = {
                revalidation_required: true,
                task_ref: proposal.taskRef,
              };
              if (effectOutcome.qualificationRejected) {
                // Record the failure together with the consumed answer.
                await repo.bindIntentResource(
                  { intentId: proposal.intentId, status: "failed" },
                  tx,
                );
                data = {
                  effect: proposal.effect,
                  operation_ref: proposal.operationRef,
                  error_code: effectOutcome.errorCode,
                  receipt_status: "failed",
                };
                await repo.appendApplicationEvent(
                  {
                    eventRef: `evt_${randomUUID().slice(0, 12)}`,
                    voiceSessionId: proposal.voiceSessionId,
                    taskRef: proposal.taskRef,
                    operationRef: proposal.operationRef,
                    resourceVersion: "1",
                    causationRef: corr,
                    eventType: `${proposal.effect}_failed`,
                    publicProjection: data,
                    occurredAt: new Date().toISOString(),
                  },
                  tx,
                );
              }
              // The summary of a new booking is no longer true. Retire exactly
              // this proposal and the answer it just consumed, which already
              // left the active slot. Only `revalidate` keeps the task open for
              // a corrected summary in the same call.
              if (proposal.effect === "create_booking") {
                await repo.updateProposalStatus(
                  proposal.proposalId,
                  "invalidated",
                  tx,
                );
                await tx.query(
                  "UPDATE voice.confirmation SET state = 'invalidated' WHERE confirmation_id = $1",
                  [confirmationId],
                );
                await tx.query(
                  `UPDATE voice.session SET confirmation_state = 'invalidated'
                   WHERE voice_session_id = $1 AND active_confirmation_id IS NULL`,
                  [proposal.voiceSessionId],
                );
              }
              onConfirmedResult = { ...effectOutcome, data };
              return onConfirmedResult;
            }
            if (!binding) throw new ConfirmedEffectRejectedError(effectOutcome);
            const refs = rebookRefs(binding.attemptRef);
            uncertainFailure = {
              original_booking_ref: binding.bookingRef,
              operation_ref: proposal.operationRef,
              ...(proposal.effect === "create_booking"
                ? {
                    original_status: "cancelled",
                    cancellation_operation_ref: refs.cancelOp,
                  }
                : { replacement_operation_ref: refs.createOp }),
            };
            // Undo any staged domain changes without releasing the session
            // lock or committing an unverified failure.
            await tx.query("ROLLBACK TO SAVEPOINT voice_rebook_effect");
            const data = await recordRebookFailure(
              repo,
              tx,
              proposal,
              corr,
              effectOutcome.errorCode,
              uncertainFailure,
            );
            onConfirmedResult = { ...effectOutcome, data };
            return onConfirmedResult;
          }
          await repo.appendApplicationEvent(
            {
              eventRef: `evt_${randomUUID().slice(0, 12)}`,
              voiceSessionId: context.claims.voiceSessionId,
              taskRef: proposal.taskRef,
              operationRef: proposal.operationRef,
              resourceVersion: effectOutcome.resourceVersion ?? "1",
              causationRef: corr,
              eventType: `${proposal.effect}_completed`,
              publicProjection: effectOutcome.data,
              occurredAt: new Date().toISOString(),
            },
            tx,
          );
          onConfirmedResult = effectOutcome;
          return effectOutcome;
        },
      });
    } catch (err) {
      // The repository has finished rollback (or lost the COMMIT reply).
      // Preserve thrown transport errors for the caller's existing recovery
      // contract. The tracking receipt is available through either operation.
      const tracking = replacement && (await syncReplacement(replacement));
      if (uncertainFailure) {
        return {
          tool: "respond_to_confirmation",
          outcome: "pending",
          error_code: "OPERATION_PENDING",
          error_message:
            tracking?.response.message ??
            (replacement
              ? "原單已取消，新單結果與後續追蹤待確認，請分別查詢兩筆操作。"
              : "換車結果尚未確認，請分別查詢取消及重訂進度。"),
          suggested_next_actions: ["get_operation_status"],
          correlation_ref: corr,
          data: {
            ...uncertainFailure,
            ...tracking?.data,
            receipt_status: tracking?.receipt?.state ?? "unknown",
          },
        };
      }
      if (err instanceof ConfirmedEffectRejectedError) {
        const failedProposal = await repo
          .findProposalByRef?.(args.proposal_ref)
          .catch(() => null);
        if (failedProposal) {
          await repo
            .bindIntentResource({
              intentId: failedProposal.intentId,
              status: "failed",
            })
            .catch(() => undefined);
          await repo
            .appendApplicationEvent({
              eventRef: `evt_${randomUUID().slice(0, 12)}`,
              voiceSessionId: context.claims.voiceSessionId,
              taskRef: failedProposal.taskRef,
              operationRef: failedProposal.operationRef,
              resourceVersion: "1",
              causationRef: corr,
              eventType: `${failedProposal.effect}_failed`,
              publicProjection: {
                effect: failedProposal.effect,
                operation_ref: failedProposal.operationRef,
                error_code: err.errorCode,
                receipt_status: "failed",
                ...(err.data ?? {}),
              },
              occurredAt: new Date().toISOString(),
            })
            .catch(() => undefined);
        }
        return this.rejected(
          "respond_to_confirmation",
          err.errorCode,
          err.message,
          corr,
          err.data,
          err.suggestedNextActions,
        );
      }
      throw err;
    }

    if (!res.ok) {
      if (res.failedReplacement) {
        const tracking = await syncReplacement(res.failedReplacement, true);
        if (tracking?.receipt?.state === "failed")
          return this.rejected(
            "respond_to_confirmation",
            res.errorCode,
            tracking.response.message,
            corr,
            {
              ...buildRecoveredReceiptProjection(
                res.failedReplacement,
                tracking.receipt,
              ),
              ...tracking.data,
            },
            ["get_operation_status", "request_handoff"],
          );
      }
      const rejected = this.rejected(
        "respond_to_confirmation",
        res.errorCode,
        res.message,
        corr,
        res.expiry,
      );
      if (res.expiry)
        rejected.suggested_next_actions = [
          "get_operation_status",
          "request_handoff",
        ];
      return rejected;
    }
    if (res.status !== "accepted") {
      return this.ok(
        "respond_to_confirmation",
        {
          decision_status: res.status,
          proposal_ref: res.proposal.proposalRef,
          confirmation_id: res.confirmationId,
          ...res.unsubmitted,
        },
        corr,
        res.unsubmitted
          ? ["get_operation_status", "request_handoff"]
          : undefined,
      );
    }

    if (res.idempotentReplay && res.recoveredReceipt) {
      if (
        res.proposal.effect === "change_booking" &&
        res.recoveredReceipt.state === "failed"
      )
        return this.rejected(
          "respond_to_confirmation",
          "PROPOSAL_EXPIRED",
          "這次改單未成功，原單保留，請重新核對。",
          corr,
          buildRecoveredReceiptProjection(res.proposal, res.recoveredReceipt),
          ["prepare_booking_change"],
        );
      const tracking =
        isRebook(res.proposal) && res.proposal.effect === "create_booking"
          ? await syncReplacement(res.proposal, true)
          : null;
      return this.ok(
        "respond_to_confirmation",
        {
          ...buildRecoveredReceiptProjection(
            res.proposal,
            res.recoveredReceipt,
          ),
          ...tracking?.data,
        },
        corr,
      );
    }

    if (!onConfirmedInvoked || !onConfirmedResult) {
      return this.rejected(
        "respond_to_confirmation",
        "OPERATION_PENDING",
        "Confirmation accepted without bound domain execution; reconcile via get_operation_status.",
        corr,
      );
    }

    const executed = onConfirmedResult;
    const tracking = replacement && (await syncReplacement(replacement));
    if (!executed.ok) {
      return this.rejected(
        "respond_to_confirmation",
        executed.errorCode,
        replacement
          ? executed.message +
              (tracking?.response.followup ?? "後續追蹤狀態待確認。")
          : executed.message,
        corr,
        { ...executed.data, ...tracking?.data },
        replacement
          ? ["get_operation_status", "request_handoff"]
          : executed.suggestedNextActions,
      );
    }
    // `respondToProposalConfirmation` above has already returned, which
    // means the transaction wrapping `onConfirmed` (including this effect
    // and its `<effect>_completed` application event) has durably committed
    // -- only now is it safe to run work that must never apply on a
    // rolled-back attempt (in-memory projection, quota release; see
    // `cancelOwnedOrder`'s `finalize`).
    if (typeof executed.finalize === "function") {
      await executed.finalize();
    }
    const data = { ...executed.data, ...tracking?.data };
    return this.ok("respond_to_confirmation", data, corr);
  }

  private async executeConfirmedProposalEffect(
    proposal: VoiceProposalRecord,
    confirmationId: string,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    brandId: string,
    callId: string,
    tx?: VoiceQueryExecutor,
  ): Promise<
    | {
        ok: true;
        data: Record<string, unknown>;
        resourceVersion?: string;
        /**
         * Work that must not run until the transaction this effect ran in
         * (the `voice.session FOR UPDATE` lock in `onConfirmed`) has
         * actually committed -- e.g. `cancelOwnedOrder`'s in-memory
         * projection and quota release. The caller runs this only after
         * `respondToProposalConfirmation` has returned successfully.
         */
        finalize?: () => Promise<void>;
      }
    | {
        ok: false;
        errorCode: VoiceToolErrorCode;
        message: string;
        data?: Record<string, unknown>;
        qualificationRejected?: true;
        /** Nothing failed and nothing was written: the same task needs a new
         * summary. */
        revalidate?: true;
        suggestedNextActions?: VoiceAgentToolCall["name"][];
      }
  > {
    // Unified re-check across every supported proposal action: the
    // canonical hash of the payload read back from storage must still
    // match the hash sealed at prepare time before any effect-specific
    // logic runs. Catches tampering or any payload/hash divergence with a
    // single fail-closed gate instead of relying on each effect branch to
    // remember its own check.
    if (computePayloadHash(proposal.payload) !== proposal.payloadHash) {
      return {
        ok: false,
        errorCode: "CAPABILITY_UNAVAILABLE",
        message: "提案內容與記錄雜湊不一致，請重新準備提案。",
      };
    }
    const rebook = isRebook(proposal)
      ? (proposal.payload.rebook as RebookBinding)
      : null;
    if (
      rebook &&
      (!tx ||
        rebook.callId !== callId ||
        rebook.lease !== context.claims.leaseEpoch ||
        !context.authorizedOrderIds.includes(rebook.bookingRef))
    ) {
      return {
        ok: false,
        errorCode: "RESOURCE_NOT_ACCESSIBLE",
        message: "換車授權已失效。",
      };
    }
    const repo = this.booking!.repository;
    const sid = context.claims.voiceSessionId;
    if (proposal.effect === "create_booking") {
      if (!this.domain?.ownedMobility) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "OwnedMobilityService unavailable.",
        };
      }
      if (typeof this.booking?.drafts?.qualifyResolved !== "function") {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "Booking qualification service unavailable.",
        };
      }
      const assertedCallerPhone =
        (await this.booking?.sessionRepository
          ?.findAssertedCallerPhone(sid)
          .catch(() => null)) ?? null;
      if (!assertedCallerPhone?.trim()) {
        return {
          ok: false,
          errorCode: "IDENTITY_REQUIRED",
          message: rebook
            ? "原單已取消。因無法核實您的電話號碼，未建立新單。請分別查詢取消與重訂結果。"
            : "Verified or asserted caller phone number is required to create a booking.",
        };
      }
      let originalContacts;
      let originalPassenger;
      if (rebook) {
        const original = await this.domain.ownedMobility
          .getOrderForRead(rebook.bookingRef)
          .catch(() => null);
        originalContacts = original && rebookContacts(original);
        if (
          !original ||
          !originalContacts ||
          original.orderId !== rebook.bookingRef ||
          original.status !== "cancelled" ||
          original.aggregateVersion !== rebook.originalVersion + 1 ||
          // Cancellation changes status and version. The trip that was
          // authorized must still match the preview on the second step.
          originalConditions({
            ...original,
            status: rebook.originalStatus,
            aggregateVersion: rebook.originalVersion,
          }) !== rebook.originalHash
        ) {
          return {
            ok: false,
            errorCode: "ORDER_VERSION_CHANGED",
            message: "請查詢原單的取消收據與最新狀態，未建立新單。",
          };
        }
        const { passengerId, roles } = original.passenger;
        originalPassenger = {
          ...originalContacts.passengerContact,
          ...(passengerId != null ? { passengerId } : {}),
          ...(roles?.length ? { roles: [...roles] } : {}),
        };
      }
      // Capture the authorized profile before handing the mutable order to
      // the writer. The returned order must match this same snapshot.
      const originalPassengerHash = originalPassenger
        ? computePayloadHash(originalPassenger)
        : undefined;
      const orderId = `ord_v_${randomUUID().slice(0, 12)}`;
      const payload = proposal.payload;
      const [pickupRef, dropoffRef] = proposal.locationEvidenceRefs;
      if (!pickupRef || !dropoffRef)
        return {
          ok: false,
          errorCode: "LOCATION_AMBIGUOUS",
          message: "Pickup and dropoff location evidence is required.",
        };
      const [pickupLoc, dropoffLoc] = await Promise.all([
        repo.findResolvedLocationByRef(sid, pickupRef, tx),
        repo.findResolvedLocationByRef(sid, dropoffRef, tx),
      ]);
      if (!pickupLoc || !dropoffLoc)
        return {
          ok: false,
          errorCode: "LOCATION_AMBIGUOUS",
          message:
            "Resolve eligible pickup and dropoff locations again before confirmation.",
        };
      const timing = payload.timing as
        | { mode: "on_demand" }
        | { mode: "scheduled"; pickup_at: string; time_zone: string };
      const isScheduled = timing.mode === "scheduled";
      const rebookCapacity = rebook
        ? await readCapacity(this.domain, tx)
        : null;
      // Only a new immediate ride is prepared on a basis that is checked here.
      const checksFare =
        !!payload.fareBasis ||
        (!rebook && !isScheduled && !!this.domain.products);
      // Another instance can change the price while this one confirms. A change
      // that commits first is read below. A later one waits for this order.
      if ((rebook || checksFare) && tx) await lockRebookProducts(tx);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      let requestedAtIso = nowIso;
      let reservationWindowStart: string | null = null;
      let reservationWindowEnd: string | null = null;
      if (isScheduled) {
        const scheduledWindow = assertValidScheduledWindowIso(
          timing.pickup_at,
          nowMs,
        );
        if (!scheduledWindow.ok) {
          return {
            ok: false,
            errorCode: "PICKUP_NOT_SERVICEABLE",
            message: scheduledWindow.message,
          };
        }
        requestedAtIso = scheduledWindow.requestedAtIso;
        reservationWindowStart = scheduledWindow.requestedAtIso;
        reservationWindowEnd = scheduledWindow.windowEndIso;
      }
      let qualifyResult: {
        bookingRequirements: BookingRequirements;
        bookingQualification: BookingQualification;
      };
      try {
        qualifyResult = await this.booking!.drafts.qualifyResolved(
          sid,
          bookingCommand(
            payload,
            pickupLoc,
            dropoffLoc,
            originalContacts ?? assertedCallerPhone,
            requestedAtIso,
          ),
          tx,
        );
      } catch (err) {
        if (rebook && err instanceof ApiRequestError) {
          return {
            ok: false,
            errorCode: "CAPABILITY_UNAVAILABLE",
            message: "原單已取消，新方案資格已變動，未建立新單。請協助追蹤。",
          };
        }
        // The immediate ride is no longer sold, whatever its summary says about
        // the fare. Only the catalog and the scope say so, never a failed read,
        // which is thrown.
        if (
          checksFare &&
          err instanceof ApiRequestError &&
          (err.code === "VOICE_PRODUCT_HANDOFF_REQUIRED" ||
            err.code === "MULTI_TAXI_SERVICE_PRODUCT_NOT_ALLOWED")
        )
          return { ok: false, ...FARE_REFUSAL.withdrawn };
        const mapped = this.mapQualificationError(err);
        if (mapped) return mapped;
        throw err;
      }
      if (
        rebook &&
        (!hasBookingCapacity(rebookCapacity, qualifyResult) ||
          qualificationHash({
            ...qualifyResult,
            callerPhone: assertedCallerPhone,
          }) !== rebook.qualificationHash ||
          !(Date.parse(rebook.expiresAt) > Date.now()))
      ) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "原單已取消，新方案已變更或過期，未建立新單。",
        };
      }
      const requirements = qualifyResult.bookingRequirements;
      const qualification = qualifyResult.bookingQualification;
      // VOICE-R03-QUALIFICATION-REQUALIFY-20261210 user decision
      // (2026-12-11): the follow-up enqueue below (command receipt, booking
      // audit, dispatch) must never be silently skipped once the order is
      // written -- a confirmation that cannot enqueue dispatch is a hard
      // failure, not a quiet no-op that still reports `succeeded`. Checked
      // before `createVoiceOrder` so a missing `tx`/`commands` never leaves
      // behind an order with no dispatch follow-up.
      if (!tx || typeof this.booking?.commands?.enqueue !== "function") {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message:
            "Booking confirmation transaction or command service is unavailable; cannot durably enqueue dispatch follow-up.",
        };
      }
      const finalizedRecording =
        tx && typeof tx.query === "function"
          ? await readFinalizedCallRecording(tx, callId)
          : null;
      const verifiedCheckpoint =
        !finalizedRecording && tx && typeof tx.query === "function"
          ? await readVerifiedConfirmationCheckpoint(tx, {
              callId,
              brandId,
              voiceSessionId: sid,
              confirmationId,
            })
          : null;
      const recordingEvidence = finalizedRecording ?? verifiedCheckpoint;
      const boundRecording =
        recordingEvidence &&
        recordingEvidence.recordingId.trim().length > 0 &&
        recordingEvidence.recordingEvidenceRef.trim().length > 0
          ? {
              recordingId: recordingEvidence.recordingId.trim(),
              recordingEvidenceRef:
                recordingEvidence.recordingEvidenceRef.trim(),
            }
          : null;
      // `qualifyResolved` locked this scope. It still has to belong to those the
      // caller agreed to book with, and a proposal that does not name them
      // proves nothing. The order keeps its brand and operating unit, because
      // the scope row can be given to others later.
      const orderScope = await repo.findResourceScopeById(
        context.claims.resourceScopeId,
        tx,
      );
      const owner = orderScope && scopeOwnerOf(orderScope);
      if (!owner || !isDeepStrictEqual(owner, payload.scopeOwner)) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message: rebook
            ? "原單已取消，服務範圍已變動，未建立新單。請協助追蹤。"
            : "服務範圍已變動，未建立訂單。請重新確認。",
        };
      }
      const confirmationMetadata = {
        ...owner,
        resourceScopeId: context.claims.resourceScopeId,
        customerConfirmationId: confirmationId,
        bookingActor: {
          type: "voice_agent" as const,
          voiceSessionId: sid,
          principalId: context.claims.servicePrincipalId,
        },
      };
      const reservationHold = resolveVoiceReservationHold({
        timingMode: qualification.timingMode,
        reservationWindowStart,
        reservationWindowEnd,
      });
      const order: OwnedOrderRecord &
        typeof confirmationMetadata & { recordingEvidenceRef?: string } = {
        ...newVoiceOrderDefaults(),
        ...reservationHold,
        ...confirmationMetadata,
        orderId,
        orderNo: `VOICE-${orderId}`,
        orderDomain: "owned",
        orderSource: "phone",
        serviceBucket: "standard_taxi",
        dispatchSemantics: isScheduled ? "reservation" : "realtime",
        businessDispatchSubtype: null,
        runtimeProfileCode: qualification.runtimeProfileCode,
        serviceProductCode: qualification.serviceProductCode,
        timingMode: qualification.timingMode,
        reservationWindowStart,
        reservationWindowEnd,
        operatingAuthorizationId: null,
        callId,
        voiceIntentId: proposal.intentId,
        aggregateVersion: 1,
        recordingId: boundRecording?.recordingId ?? null,
        ...(boundRecording
          ? { recordingEvidenceRef: boundRecording.recordingEvidenceRef }
          : {}),
        pickup: qualification.pickup.address,
        dropoff: qualification.dropoff.address,
        passenger: originalPassenger ?? requirements.passengerContact,
        ...(originalPassengerHash
          ? { [verifiedRebookPassengerHash]: originalPassengerHash }
          : {}),
        luggageCount: requirements.luggageCount,
        notes:
          typeof payload.passengerInstructions === "string"
            ? payload.passengerInstructions
            : typeof payload.pickupNotes === "string"
              ? payload.pickupNotes
              : null,
        bookingQualification: qualification,
        bookingRequirements: requirements,
        complianceFlags: [
          boundRecording ? "recording_bound" : "recording_pending",
        ],
        status: "created",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      // The caller agreed to the ride as it was offered then, so an order on
      // another basis needs a new summary, also when neither is by the meter.
      // The locked catalog is read again and checked before anything else can
      // run: the service keeps one copy for all calls, and a slower read that
      // began before the lock can put an old record back.
      if (checksFare) {
        await this.domain.products?.prepareRuntimeProfileServiceProduct(
          qualification.runtimeProfileCode,
          qualification.serviceProductCode,
        );
        const refusal = fareRefusal(
          payload,
          this.fareBasisOf(
            order,
            qualification.runtimeProfileCode,
            qualification.serviceProductCode,
          ),
        );
        if (refusal) return { ok: false, ...refusal };
      }
      if (
        rebook &&
        (!this.stillQualified(qualifyResult) ||
          !hasBookingCapacity(rebookCapacity, qualifyResult) ||
          !(Date.parse(rebook.expiresAt) > Date.now()))
      ) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "原單已取消，新方案已過期，未建立新單。請協助追蹤。",
        };
      }
      let created: OwnedOrderRecord;
      let finalizeCreation: (() => Promise<void>) | undefined;
      try {
        const result = await this.domain.ownedMobility.createVoiceOrder(
          order,
          "voice-domain-tool-ports:create_booking",
          tx,
        );
        // As with cancellation, an outer transaction returns staged work;
        // standalone calls and existing test doubles return the order itself.
        if ("order" in result) {
          created = result.order;
          finalizeCreation = result.finalize;
        } else {
          created = result;
        }
      } catch (err) {
        // Another writer already committed an order for this exact
        // voiceIntentId/callId (SD §7.2/§7.5 unique constraints) -- most
        // often this same confirmation retried after an earlier attempt's
        // order commit outraced a later step in the same transaction.
        // Recover that order instead of failing the retry permanently.
        if (
          err instanceof ApiRequestError &&
          err.code === "VOICE_ORDER_DUPLICATE_LINK"
        ) {
          const existing =
            await this.domain.ownedMobility.findOrderByVoiceIntentOrCallId(
              proposal.intentId,
              rebook ? null : callId,
              tx,
            );
          if (!existing) throw err;
          created = existing;
        } else {
          throw err;
        }
      }
      if (
        rebook &&
        (created.orderId === rebook.bookingRef ||
          created.voiceIntentId !== proposal.intentId ||
          created.callId !== callId ||
          created.serviceProductCode !== rebook.product ||
          computePayloadHash(created.passenger) !== originalPassengerHash)
      ) {
        return {
          ok: false,
          errorCode: "ORDER_VERSION_CHANGED",
          message: "新單與本次換車意圖不符，請查詢兩筆操作結果。",
        };
      }
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          boundOrderId: created.orderId,
          targetResourceRef: created.orderId,
          status: "committed",
        },
        tx,
      );
      await repo.upsertCallResourceLink(
        {
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "order",
          resourceRef: created.orderId,
        },
        tx,
      );
      // Record the succeeded command receipt and booking audit intent, and
      // enqueue dispatch/notify/audit follow-up work in the same
      // transaction as the order commit above (SD §7.2;
      // VOICE-R03-CONFIRM-TX-DISPATCH-20261210) -- without this, a
      // voice-confirmed order was never picked up for dispatch. `tx`/
      // `this.booking.commands` are already asserted present above (fail
      // closed, VOICE-R03-QUALIFICATION-REQUALIFY-20261210); this never
      // runs on a confirmation that could not durably enqueue it.
      {
        const commandId = randomUUID();
        const payloadHash = createHash("sha256")
          .update(
            JSON.stringify({
              proposalRef: proposal.proposalRef,
              operationRef: proposal.operationRef,
              intentId: proposal.intentId,
            }),
          )
          .digest("hex");
        const inserted = await tx.query<{ command_id: string }>(
          `INSERT INTO voice.command_receipt
             (command_id, intent_id, brand_id, call_id, action, payload_hash, status, order_id)
           VALUES ($1,$2,$3,$4,'create_owned_order',$5,'succeeded',$6)
           ON CONFLICT (brand_id, call_id, intent_id, action) DO NOTHING
           RETURNING command_id`,
          [
            commandId,
            proposal.intentId,
            brandId,
            callId,
            payloadHash,
            created.orderId,
          ],
        );
        let resolvedCommandId = inserted.rows[0]?.command_id;
        if (!resolvedCommandId) {
          const existingReceipt = await tx.query<{ command_id: string }>(
            `SELECT command_id FROM voice.command_receipt
             WHERE brand_id = $1 AND call_id = $2 AND intent_id = $3 AND action = 'create_owned_order'`,
            [brandId, callId, proposal.intentId],
          );
          resolvedCommandId = existingReceipt.rows[0]?.command_id ?? commandId;
        }
        await recordBookingAuditAndEnqueueFollowUp(
          this.booking.commands,
          tx,
          resolvedCommandId,
          created.orderId,
          sid,
          {
            action: "voice.booking.created",
            actorType: "voice_agent",
            actorId: context.claims.servicePrincipalId,
            brandId,
            resourceScopeId: context.claims.resourceScopeId,
            callId,
            intentId: proposal.intentId,
            confirmationId,
            operationRef: proposal.operationRef,
          },
        );
      }
      return {
        ok: true,
        resourceVersion: String(created.aggregateVersion ?? 1),
        ...(finalizeCreation ? { finalize: finalizeCreation } : {}),
        data: {
          effect: "create_booking",
          booking_ref: created.orderId,
          operation_ref: proposal.operationRef,
          task_ref: proposal.taskRef,
          status: created.status,
          receipt_status: "succeeded",
        },
      };
    }

    if (proposal.effect === "change_booking") {
      if (!this.domain?.ownedMobility) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "OwnedMobilityService unavailable.",
        };
      }
      if (typeof this.booking?.drafts?.qualifyResolved !== "function") {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "Booking qualification service unavailable.",
        };
      }
      const bookingRef = String(proposal.payload.bookingRef);
      const commitAuth = await new VoiceBookingAuthorizationService(
        repo,
        this.domain?.ownedMobilityRepository,
      ).resolveOrderMutationAuthorization({
        voiceSessionId: sid,
        resourceScopeId: context.claims.resourceScopeId,
        orderId: bookingRef,
        expectedGrantRef: proposal.identityGrantRef ?? null,
        ...(tx ? { executor: tx } : {}),
      });
      if (!commitAuth.authorized) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message:
            "Order authorization is missing, revoked, or expired at confirmation commit time.",
        };
      }
      const expectedVersion = Number(
        proposal.payload.expectedAggregateVersion ?? 1,
      );
      const changes = (proposal.payload.changes ?? {}) as Record<
        string,
        unknown
      >;
      const updatedPickup =
        typeof changes.pickup_location_ref === "string"
          ? await this.findLocationByLocationRef(
              sid,
              changes.pickup_location_ref,
              tx,
            )
          : typeof changes.pickup_point_ref === "string"
            ? await repo.findResolvedPickupByPointRef(
                sid,
                changes.pickup_point_ref,
                tx,
              )
            : null;
      const updatedDropoff =
        typeof changes.dropoff_location_ref === "string"
          ? await this.findLocationByLocationRef(
              sid,
              changes.dropoff_location_ref,
              tx,
            )
          : null;
      if (
        ((typeof changes.pickup_location_ref === "string" ||
          typeof changes.pickup_point_ref === "string") &&
          !updatedPickup) ||
        (typeof changes.dropoff_location_ref === "string" && !updatedDropoff)
      ) {
        return {
          ok: false,
          qualificationRejected: true,
          errorCode: "LOCATION_AMBIGUOUS",
          message:
            "Updated pickup or dropoff location still needs input or is ineligible.",
        };
      }
      if (
        typeof changes.pickup_point_ref === "string" &&
        !this.isPickupPointRefConsistent(
          updatedPickup,
          changes.pickup_point_ref,
        )
      ) {
        return {
          ok: false,
          qualificationRejected: true,
          errorCode: "LOCATION_AMBIGUOUS",
          message:
            "pickup_point_ref is not part of the resolved pickup location's pickup plan.",
        };
      }
      // VOICE-R03-QUALIFICATION-REQUALIFY-20261210 finding 1+2: a change
      // must re-run the same formal qualification core as create_booking
      // and overwrite `bookingQualification`/`bookingRequirements` with its
      // result, not merely patch the changed fields onto the old snapshot.
      // `commitVoiceOrderMutation`'s `prepare` callback is synchronous, so
      // the (async) requalification runs on a pre-read here; the in-tx
      // version check below (against the proposal's locked-in
      // `expectedVersion`) still guards the authoritative commit against a
      // concurrent change in that narrow window, same as the pre-existing
      // CAS contract.
      const currentOrder = await this.domain.ownedMobility
        .getOrderForRead(bookingRef)
        .catch(() => null);
      if (!currentOrder) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message: "Order not found at change commit time.",
        };
      }
      const unchangeable = rejectUnchangeableOrder(currentOrder);
      if (unchangeable) return unchangeable;
      if ((currentOrder.aggregateVersion ?? 1) !== expectedVersion) {
        return {
          ok: false,
          errorCode: "ORDER_VERSION_CHANGED",
          message: "Order changed concurrently before confirmation commit.",
        };
      }
      const input = changeQualification(
        currentOrder,
        changes,
        updatedPickup,
        updatedDropoff,
        proposal.payload.qualificationScope as NonNullable<
          QualifyResolvedVoiceBookingCommand["expectedScope"]
        >,
      );
      if (!input.ok) return { ...input, qualificationRejected: true };
      const { command, scheduledTimingWindow } = input;
      const dispatched = isDispatched(currentOrder);
      const dispatchHash = proposal.payload.dispatchHash;
      // The driver may also depart between the read above and the dispatch
      // lock below, which then finds no matching assignment.
      const invalidVehicle: OrderRejection & { qualificationRejected: true } = {
        qualificationRejected: true,
        ok: false,
        errorCode: "CAPABILITY_UNAVAILABLE",
        message: "原派車或資格已變更，原單保留，請重新核對或轉人工。",
        suggestedNextActions: ["request_handoff"],
      };
      if (dispatched !== (typeof dispatchHash === "string"))
        return invalidVehicle;
      const assigned =
        dispatched && tx
          ? await lockAssignedChange(
              currentOrder,
              command.timingMode === "scheduled"
                ? "taxi_reservation"
                : "taxi_realtime",
              this.domain,
              tx,
            )
          : null;
      if (dispatched && !assigned) return invalidVehicle;
      let qualifyResult;
      try {
        qualifyResult = await this.booking.drafts.qualifyResolved(
          sid,
          command,
          tx,
        );
      } catch (err) {
        const mapped = this.mapChangeQualificationError(err);
        if (mapped) return { ...mapped, qualificationRejected: true };
        throw err;
      }
      if (assigned) {
        if (
          !this.stillQualified(qualifyResult) ||
          assignedChangeHash(currentOrder, assigned, qualifyResult) !==
            dispatchHash
        )
          return invalidVehicle;
      } else if (changesVehicleNeeds(changes) || changes.timing) {
        if (
          !hasBookingCapacity(await readCapacity(this.domain), qualifyResult)
        ) {
          return {
            ok: false,
            errorCode: "CAPABILITY_UNAVAILABLE",
            qualificationRejected: true,
            message: "沒有符合修改需求的車型，原單保留，請重新核對。",
          };
        }
      }
      const nextQualification = qualifyResult.bookingQualification;
      const nextRequirements = qualifyResult.bookingRequirements;
      const nextPickupAddress: VoiceResolvedLocation["address"] =
        typeof changes.pickup_point_ref === "string"
          ? {
              ...nextQualification.pickup.address,
              addressId: changes.pickup_point_ref,
            }
          : nextQualification.pickup.address;
      nextQualification.pickup = {
        ...nextQualification.pickup,
        address: nextPickupAddress,
      };

      let updated: OwnedOrderRecord;
      let finalizeChange: (() => Promise<void>) | undefined;
      const locked: { rejection?: OrderRejection | null } = {};
      try {
        const result = await this.domain.ownedMobility.commitVoiceOrderMutation(
          bookingRef,
          "voice-domain-tool-ports:change_booking",
          (current, currentVersion) => {
            locked.rejection = rejectUnchangeableOrder(current);
            if (
              locked.rejection ||
              currentVersion !== expectedVersion ||
              isDispatched(current) !== dispatched ||
              (assigned &&
                (!(Date.parse(proposal.expiresAt) > Date.now()) ||
                  !this.stillQualified(qualifyResult) ||
                  assignedChangeHash(current, assigned, qualifyResult) !==
                    dispatchHash))
            ) {
              throw new ApiRequestError(
                409,
                "ORDER_VERSION_CHANGED",
                "Order changed concurrently before confirmation commit.",
              );
            }
            const nextReservationWindowStart = scheduledTimingWindow
              ? scheduledTimingWindow.requestedAtIso
              : nextQualification.timingMode === "on_demand"
                ? null
                : current.reservationWindowStart;
            const nextReservationWindowEnd = scheduledTimingWindow
              ? scheduledTimingWindow.windowEndIso
              : nextQualification.timingMode === "on_demand"
                ? null
                : current.reservationWindowEnd;
            const reservationHold = resolveVoiceReservationHold({
              timingMode: nextQualification.timingMode,
              reservationWindowStart: nextReservationWindowStart,
              reservationWindowEnd: nextReservationWindowEnd,
              existing: {
                reservationHoldStatus: current.reservationHoldStatus,
                reservationHoldId: current.reservationHoldId,
                reservationHoldExpiresAt: current.reservationHoldExpiresAt,
              },
              dispatched: isDispatched(current),
              timingChanged: Boolean(changes.timing),
            });
            const nextOrder: OwnedOrderRecord = {
              ...current,
              bookingQualification: nextQualification,
              bookingRequirements: nextRequirements,
              luggageCount: nextRequirements.luggageCount,
              pickup: nextPickupAddress,
              dropoff: nextQualification.dropoff.address,
              timingMode: nextQualification.timingMode,
              dispatchSemantics:
                nextQualification.timingMode === "scheduled"
                  ? "reservation"
                  : "realtime",
              serviceProductCode: nextQualification.serviceProductCode,
              reservationWindowStart: nextReservationWindowStart,
              reservationWindowEnd: nextReservationWindowEnd,
              ...reservationHold,
              ...(typeof changes.passenger_instructions === "string"
                ? { notes: changes.passenger_instructions }
                : {}),
            };
            return { order: nextOrder, result: nextOrder };
          },
          tx,
        );
        if ("order" in result) {
          updated = result.order;
          finalizeChange = result.finalize;
        } else {
          updated = result;
        }
        // The driver works from the assignment and task. Both rows are still
        // locked from the checks above, and a failure here rolls the order
        // back with them.
        if (assigned && tx)
          await this.domain.ownedMobilityRepository!.updateActiveDispatchBooking(
            tx,
            assigned.locked.assignment!,
            updated,
          );
      } catch (err) {
        if (err instanceof ApiRequestError) {
          if (locked.rejection) return locked.rejection;
          return {
            ok: false,
            errorCode:
              err.code === "LOCATION_AMBIGUOUS"
                ? "LOCATION_AMBIGUOUS"
                : "ORDER_VERSION_CHANGED",
            message: err.message,
          };
        }
        throw err;
      }
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          boundOrderId: bookingRef,
          targetResourceRef: bookingRef,
          status: "committed",
        },
        tx,
      );
      await repo.upsertCallResourceLink(
        {
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "order",
          resourceRef: bookingRef,
          ownershipSource:
            commitAuth.source === "same_call_bound"
              ? "receipt_bound"
              : CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION,
        },
        tx,
      );
      return {
        ok: true,
        resourceVersion: String(
          updated.aggregateVersion ?? expectedVersion + 1,
        ),
        ...(finalizeChange ? { finalize: finalizeChange } : {}),
        data: {
          effect: "change_booking",
          booking_ref: bookingRef,
          operation_ref: proposal.operationRef,
          status: updated.status,
          receipt_status: "succeeded",
        },
      };
    }

    if (proposal.effect === "cancel_booking") {
      if (!this.domain?.ownedMobility) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "OwnedMobilityService unavailable.",
        };
      }
      const bookingRef = proposal.payload.bookingRef;
      if (typeof bookingRef !== "string" || !bookingRef) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message: "取消提案缺少原訂單參照。",
        };
      }
      const commitAuth = await new VoiceBookingAuthorizationService(
        repo,
        this.domain?.ownedMobilityRepository,
      ).resolveOrderMutationAuthorization({
        voiceSessionId: sid,
        resourceScopeId: context.claims.resourceScopeId,
        orderId: bookingRef,
        expectedGrantRef: proposal.identityGrantRef ?? null,
        ...(tx ? { executor: tx } : {}),
      });
      if (!commitAuth.authorized) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message:
            "Order authorization is missing, revoked, or expired at confirmation commit time.",
        };
      }
      const reason = String(proposal.payload.reason ?? "passenger_requested");
      const mobilityRead = this.domain.ownedMobility as unknown as {
        getOrderForRead?: (
          id: string,
        ) => Promise<OwnedOrderRecord | null> | OwnedOrderRecord | null;
        getOrder?: (
          id: string,
        ) => Promise<OwnedOrderRecord | null> | OwnedOrderRecord | null;
      };
      const orderReader =
        typeof mobilityRead.getOrderForRead === "function"
          ? mobilityRead.getOrderForRead.bind(mobilityRead)
          : typeof mobilityRead.getOrder === "function"
            ? mobilityRead.getOrder.bind(mobilityRead)
            : null;
      if (!orderReader) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message:
            "Order reader unavailable; cannot verify current order state before cancellation.",
        };
      }
      let currentOrder: OwnedOrderRecord | null;
      try {
        currentOrder = await Promise.resolve(orderReader(bookingRef));
      } catch {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message:
            "Unable to verify current order state before cancellation; please retry.",
        };
      }
      if (!currentOrder) {
        return {
          ok: false,
          errorCode: "RESOURCE_NOT_ACCESSIBLE",
          message: "Order not found at cancellation commit time.",
        };
      }
      // The caller agreed to cancel a trip the driver had not started. A
      // replacement already pins the exact status in its original hash.
      const departedSincePreview = (
        order: OwnedOrderRecord,
      ): OrderRejection | null =>
        !rebook &&
        proposal.payload.journeyUnderway !== true &&
        isJourneyUnderway(order)
          ? {
              ok: false,
              errorCode: "ORDER_VERSION_CHANGED",
              message:
                "司機已出發或行程進行中，與確認內容不同，原單未取消，請重新核對或轉人工協助。",
              suggestedNextActions: ["request_handoff"],
            }
          : null;
      const departed = departedSincePreview(currentOrder);
      if (departed) return departed;
      // Same default as change_booking: a proposal without a sealed version
      // never matches an order that has moved on.
      const expectedVersion = Number(
        proposal.payload.expectedAggregateVersion ?? 1,
      );
      if ((currentOrder.aggregateVersion ?? 1) !== expectedVersion) {
        return {
          ok: false,
          errorCode: "ORDER_VERSION_CHANGED",
          message:
            "Order version changed after cancellation preview; please re-confirm.",
        };
      }
      const reEvaluated = isOrderCancelableWindow(currentOrder);
      if (!reEvaluated.cancelable) {
        return {
          ok: false,
          errorCode: "ORDER_VERSION_CHANGED",
          message: reEvaluated.policyNote,
        };
      }
      const expectedFeeKnown = Boolean(
        proposal.payload.feeKnown ?? typeof proposal.amountMinor === "number",
      );
      const expectedFeeMinor =
        proposal.payload.feeMinor !== undefined
          ? (proposal.payload.feeMinor as number | null)
          : (proposal.amountMinor ?? null);
      if (
        reEvaluated.feeKnown !== expectedFeeKnown ||
        reEvaluated.feeMinor !== expectedFeeMinor
      ) {
        return {
          ok: false,
          errorCode: "ORDER_VERSION_CHANGED",
          message:
            "Cancellation fee or policy changed after preview; please re-confirm.",
        };
      }
      let replacementQualification: Awaited<
        ReturnType<VoiceDomainToolPorts["qualifyReplacement"]>
      > = null;
      if (rebook) {
        const replacement = await repo.findProposalByRef(
          rebookRefs(rebook.attemptRef).create,
          tx,
        );
        const qualified =
          replacement &&
          replacement.status === "prepared" &&
          replacement.payloadHash === proposal.payload.replacementHash &&
          (await this.qualifyReplacement(
            currentOrder,
            replacement.payload,
            replacement.locationEvidenceRefs,
            context,
            tx,
          ));
        if (
          !qualified ||
          qualified.dispatchHash !== rebook.dispatchHash ||
          qualificationHash(qualified) !== rebook.qualificationHash ||
          rebook.product === currentOrder.serviceProductCode
        ) {
          return {
            ok: false,
            errorCode: "CAPABILITY_UNAVAILABLE",
            message: "新方案已失效，未取消原訂單。",
          };
        }
        replacementQualification = qualified;
      }
      // The checks above ran against `currentOrder`, read before this call
      // took the `FOR UPDATE` lock -- a stale-read race, not a guarantee.
      // `verifyAggregatePrecondition` re-runs the same comparison against
      // the row `cancelOwnedOrder` just locked, inside the same transaction
      // as the voice.session lock, so a real concurrent change is always
      // caught even when the fast check above happened to pass.
      const locked: { rejection?: OrderRejection | null } = {};
      const verifyAggregatePrecondition = (lockedOrder: OwnedOrderRecord) => {
        locked.rejection = departedSincePreview(lockedOrder);
        if (locked.rejection) {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            locked.rejection.message,
          );
        }
        if (
          rebook &&
          (!replacementQualification ||
            !this.stillQualified(replacementQualification) ||
            !hasBookingCapacity(
              replacementQualification.capacity,
              replacementQualification,
            ) ||
            (rebook.dispatchHash !== null &&
              (!replacementQualification.locked ||
                replacementDispatchHash(
                  lockedOrder,
                  replacementQualification.locked,
                  replacementQualification.bookingRequirements,
                  replacementQualification.capacity,
                ) !== rebook.dispatchHash)) ||
            originalConditions(lockedOrder) !== rebook.originalHash ||
            !(Date.parse(rebook.expiresAt) > Date.now()))
        ) {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            "原單條件已變更或預查已過期。",
          );
        }
        if ((lockedOrder.aggregateVersion ?? 1) !== expectedVersion) {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            "Order version changed after cancellation preview; please re-confirm.",
          );
        }
        const lockedReEvaluated = isOrderCancelableWindow(lockedOrder);
        if (!lockedReEvaluated.cancelable) {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            lockedReEvaluated.policyNote,
          );
        }
        if (
          lockedReEvaluated.feeKnown !== expectedFeeKnown ||
          lockedReEvaluated.feeMinor !== expectedFeeMinor
        ) {
          throw new ApiRequestError(
            409,
            "ORDER_VERSION_CHANGED",
            "Cancellation fee or policy changed after preview; please re-confirm.",
          );
        }
      };
      let cancelled: OwnedOrderRecord;
      let finalizeCancellation: (() => Promise<void>) | undefined;
      try {
        if (tx) {
          const result = await this.domain.ownedMobility.cancelOwnedOrder(
            bookingRef,
            { reason },
            undefined,
            { executor: tx, verifyAggregatePrecondition },
          );
          // Mocked `OwnedMobilityService` test doubles that predate this
          // overload (and ignore the extra `executor` argument) resolve
          // with a bare `OwnedOrderRecord` rather than `{ order, finalize }`.
          // Tolerate both shapes instead of assuming the new one just
          // because `tx` was truthy.
          if (result && typeof result === "object" && "order" in result) {
            cancelled = (result as { order: OwnedOrderRecord }).order;
            finalizeCancellation = (
              result as { finalize?: () => Promise<void> }
            ).finalize;
          } else {
            cancelled = result as unknown as OwnedOrderRecord;
          }
        } else {
          cancelled = await this.domain.ownedMobility.cancelOwnedOrder(
            bookingRef,
            { reason },
          );
        }
      } catch (err) {
        if (err instanceof ApiRequestError) {
          if (locked.rejection) return locked.rejection;
          return {
            ok: false,
            errorCode:
              err.code === "OWNED_ORDER_NOT_FOUND"
                ? "RESOURCE_NOT_ACCESSIBLE"
                : "ORDER_VERSION_CHANGED",
            message: err.message,
          };
        }
        throw err;
      }
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          boundOrderId: bookingRef,
          targetResourceRef: bookingRef,
          status: "committed",
        },
        tx,
      );
      // The upsert fills a null intent on conflict. Keep a historical link
      // independent of this cancellation so the next step can still use it.
      const alreadyLinked =
        rebook &&
        (await repo.listCallResourceLinks(sid, "order", tx)).some(
          (link) => link.resourceRef === bookingRef && link.callId === callId,
        );
      if (!alreadyLinked) {
        await repo.upsertCallResourceLink(
          {
            voiceSessionId: sid,
            callId,
            intentId: proposal.intentId,
            resourceType: "order",
            resourceRef: bookingRef,
            ownershipSource:
              commitAuth.source === "same_call_bound"
                ? "receipt_bound"
                : CALL_RESOURCE_LINK_OWNERSHIP_GRANT_BOUND_OPERATION,
          },
          tx,
        );
      }
      return {
        ok: true,
        resourceVersion: String(
          cancelled.aggregateVersion ?? currentOrder.aggregateVersion ?? 1,
        ),
        data: {
          effect: "cancel_booking",
          booking_ref: bookingRef,
          operation_ref: proposal.operationRef,
          ...(rebook
            ? {
                replacement_proposal_ref: rebookRefs(rebook.attemptRef).create,
                replacement_operation_ref: rebookRefs(rebook.attemptRef)
                  .createOp,
                replacement_status: "awaiting_separate_confirmation",
              }
            : {}),
          status: cancelled.status ?? "cancelled",
          fee_minor: proposal.amountMinor ?? null,
          fee_known: Boolean(
            proposal.payload.feeKnown ??
            typeof proposal.amountMinor === "number",
          ),
          receipt_status: "succeeded",
        },
        ...(finalizeCancellation ? { finalize: finalizeCancellation } : {}),
      };
    }

    if (
      proposal.effect === "create_customer_case" ||
      proposal.effect === "append_customer_case"
    ) {
      if (!this.domain?.complaints) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "ComplaintService unavailable.",
        };
      }
      if (
        proposal.effect === "append_customer_case" &&
        proposal.payload.caseRef
      ) {
        const targetCaseRef = String(proposal.payload.caseRef);
        const authorizedCase = await this.isCaseAuthorizedForSession(
          repo,
          sid,
          targetCaseRef,
          context.authorizedOrderIds,
        );
        if (!authorizedCase) {
          return {
            ok: false,
            errorCode: "RESOURCE_NOT_ACCESSIBLE",
            message: "Customer case is not accessible under this session.",
          };
        }
        const updatedCaseRaw = await Promise.resolve(
          this.domain.complaints.addComplaintCaseNote(
            targetCaseRef,
            { note: String(proposal.payload.description) },
            proposal.operationRef,
            {
              captureAudit: true,
              commandIdentity: {
                scope: "voice_booking_tool",
                key: `${sid}:${proposal.effect}:${proposal.operationRef}`,
              },
            },
          ),
        );
        const updatedCase = unwrapComplaintCaseResult(updatedCaseRaw);
        await repo.bindIntentResource(
          {
            intentId: proposal.intentId,
            targetResourceRef: updatedCase.caseNo,
            status: "committed",
          },
          tx,
        );
        await repo.upsertCallResourceLink(
          {
            voiceSessionId: sid,
            callId,
            intentId: proposal.intentId,
            resourceType: "customer_case",
            resourceRef: updatedCase.caseNo,
          },
          tx,
        );
        return {
          ok: true,
          data: {
            effect: proposal.effect,
            case_ref: updatedCase.caseNo,
            operation_ref: proposal.operationRef,
            receipt_status: "succeeded",
          },
        };
      }
      const categoryMap = {
        complaint: "driver_service",
        lost_property: "lost_and_found",
        general_inquiry: "other",
      } as const;
      const categoryKey = String(
        proposal.payload.category ?? "general_inquiry",
      ) as "complaint" | "lost_property" | "general_inquiry";
      const createdRaw = await Promise.resolve(
        this.domain.complaints.createComplaintCase(
          {
            caseSource: "phone",
            relatedOrderId: proposal.payload.bookingRef
              ? String(proposal.payload.bookingRef)
              : null,
            relatedCallId: callId,
            category: categoryMap[categoryKey],
            severity: "normal",
            description: String(proposal.payload.description),
          },
          proposal.operationRef,
          {
            captureAudit: true,
            commandIdentity: {
              scope: "voice_booking_tool",
              key: `${sid}:${proposal.effect}:${proposal.operationRef}`,
            },
          },
        ),
      );
      const created = unwrapComplaintCaseResult(createdRaw);
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          targetResourceRef: created.caseNo,
          status: "committed",
        },
        tx,
      );
      await repo.upsertCallResourceLink(
        {
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "customer_case",
          resourceRef: created.caseNo,
        },
        tx,
      );
      return {
        ok: true,
        data: {
          effect: proposal.effect,
          case_ref: created.caseNo,
          operation_ref: proposal.operationRef,
          receipt_status: "succeeded",
        },
      };
    }

    if (proposal.effect === "execute_policy_refund") {
      if (!this.domain?.paymentRefund) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "PaymentRefundService unavailable.",
        };
      }
      const bookingRef = String(proposal.payload.bookingRef);
      const expectedGrantRef = String(proposal.payload.grantRef ?? "");
      const activeGrants = await repo.listActiveIdentityGrants(
        sid,
        "refund_access",
      );
      const currentGrant = activeGrants.find(
        (g) =>
          g.grantRef === expectedGrantRef &&
          this.isRefundGrantAuthorizedForOrder(g, bookingRef),
      );
      if (!currentGrant) {
        return {
          ok: false,
          errorCode: "IDENTITY_REQUIRED",
          message:
            "Refund identity grant is missing, revoked, expired, or not authorized for this booking.",
        };
      }
      const runtimeMapping =
        context.verifiedCallScope?.resourceScope.runtimeMapping;
      const authoritativePolicyMax =
        typeof runtimeMapping?.voiceAutoRefundMaxMinor === "number" &&
        Number.isFinite(runtimeMapping.voiceAutoRefundMaxMinor)
          ? runtimeMapping.voiceAutoRefundMaxMinor
          : 0;
      const requestedRefundMinor = Number(
        proposal.payload.refundableAmountMinor ?? proposal.amountMinor ?? 0,
      );
      if (
        authoritativePolicyMax <= 0 ||
        requestedRefundMinor <= 0 ||
        requestedRefundMinor > authoritativePolicyMax
      ) {
        return {
          ok: false,
          errorCode: "REFUND_NOT_ELIGIBLE",
          message:
            "Refund exceeds authoritative auto-refund policy maximum at commit time.",
        };
      }
      const refunded = await this.domain.paymentRefund.executeVoicePolicyRefund(
        {
          voiceSessionId: sid,
          grantRef: currentGrant.grantRef,
          orderId: bookingRef,
          reason: String(proposal.payload.reason),
          policyAutoMaxMinor: authoritativePolicyMax,
        },
      );
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          targetResourceRef: refunded.refundId,
          status: "committed",
        },
        tx,
      );
      await repo.upsertCallResourceLink(
        {
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "refund",
          resourceRef: refunded.refundId,
        },
        tx,
      );
      return {
        ok: true,
        data: {
          effect: "execute_policy_refund",
          refund_ref: refunded.refundId,
          amount_minor: refunded.amountMinor,
          operation_ref: proposal.operationRef,
          receipt_status: "succeeded",
        },
      };
    }

    if (proposal.effect === "submit_refund_review") {
      if (!this.domain?.complaints) {
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "ComplaintService unavailable for refund review.",
        };
      }
      const reviewCaseRaw = await Promise.resolve(
        this.domain.complaints.createComplaintCase(
          {
            caseSource: "phone",
            relatedOrderId: String(proposal.payload.bookingRef),
            relatedCallId: callId,
            category: "fare_dispute",
            severity: "normal",
            description: `退款審核申請：${String(proposal.payload.reason)}`,
          },
          proposal.operationRef,
          {
            captureAudit: true,
            commandIdentity: {
              scope: "voice_booking_tool",
              key: `${sid}:${proposal.effect}:${proposal.operationRef}`,
            },
          },
        ),
      );
      const reviewCase = unwrapComplaintCaseResult(reviewCaseRaw);
      await repo.bindIntentResource(
        {
          intentId: proposal.intentId,
          targetResourceRef: reviewCase.caseNo,
          status: "committed",
        },
        tx,
      );
      await repo.upsertCallResourceLink(
        {
          voiceSessionId: sid,
          callId,
          intentId: proposal.intentId,
          resourceType: "customer_case",
          resourceRef: reviewCase.caseNo,
        },
        tx,
      );
      return {
        ok: true,
        data: {
          effect: "submit_refund_review",
          case_ref: reviewCase.caseNo,
          operation_ref: proposal.operationRef,
          status: "review_submitted",
          receipt_status: "succeeded",
        },
      };
    }

    // schedule_callback runs under the confirmation's voice.session lock.
    const callbacks = this.domain?.callbacks;
    if (!callbacks || !tx || proposal.effect !== "schedule_callback") {
      return {
        ok: false,
        errorCode: "CAPABILITY_UNAVAILABLE",
        message: "Transactional callback creation unavailable.",
      };
    }
    const {
      contactRef,
      contactVersion,
      maskedDestination,
      verificationEventRef,
    } = proposal.payload;
    const destination =
      typeof contactRef === "string"
        ? await this.verifiedCallbackDestination(repo, sid, contactRef, tx)
        : null;
    if (
      !destination ||
      proposal.confirmationPurpose !== "schedule_callback" ||
      destination.grantRef !== proposal.identityGrantRef ||
      destination.eventRef !== verificationEventRef ||
      maskPhone(destination.phone) !== maskedDestination ||
      typeof contactVersion !== "number" ||
      computePayloadHash(proposal.payload) !== proposal.payloadHash
    ) {
      return {
        ok: false,
        errorCode: "IDENTITY_REQUIRED",
        message:
          "Verify the callback destination and prepare a new confirmation.",
      };
    }
    const replaceHandoffRef = proposal.payload.replaceHandoffRef
      ? String(proposal.payload.replaceHandoffRef)
      : null;
    const parsedSchedule = parseCallbackWindowSchedule(
      proposal.payload.callbackWindow,
    );
    const callbackReason = proposal.payload.callbackWindow
      ? `${String(proposal.payload.pendingGoal ?? "voice_callback")} (${String(proposal.payload.callbackWindow)})`
      : String(proposal.payload.pendingGoal ?? "voice_callback");
    let createdCallback: {
      task: { taskId: string };
    };
    try {
      const binding =
        await this.booking!.contacts.bindConfirmedCallbackRecipient(
          sid,
          contactVersion,
          destination.phone,
          confirmationId,
          tx,
        );
      if (replaceHandoffRef) {
        if (!this.domain?.handoffService) {
          return {
            ok: false,
            errorCode: "CAPABILITY_UNAVAILABLE",
            message: "Handoff replacement unavailable.",
          };
        }
        const cancelled = await this.domain.handoffService.cancelHandoff({
          voiceSessionId: sid,
          handoffRef: replaceHandoffRef,
          expectedLeaseEpoch: context.claims.leaseEpoch,
          executor: tx,
        });
        if (!cancelled.ok) {
          return {
            ok: false,
            errorCode: cancelled.errorCode,
            message: cancelled.message,
          };
        }
      }
      createdCallback = await callbacks.createCallbackDurable(
        {
          voiceSessionId: sid,
          resourceScopeId: context.claims.resourceScopeId,
          actionKey: `${sid}:create_callback:${proposal.operationRef}`,
          ...binding,
          verifiedContactPhone: destination.phone,
          consentSnapshotHash: proposal.payloadHash,
          reason: callbackReason,
          scheduledAt: parsedSchedule.scheduledAt,
          dueAt: parsedSchedule.dueAt,
        },
        tx,
      );
    } catch (err) {
      if (err instanceof ApiRequestError) {
        return {
          ok: false,
          errorCode:
            err.code === "CALLBACK_CONTACT_CONSENT_REQUIRED" ||
            err.code === "CALLBACK_CONTACT_REVISION_CHANGED"
              ? "IDENTITY_REQUIRED"
              : "CAPABILITY_UNAVAILABLE",
          message: err.message,
        };
      }
      throw err;
    }
    await repo.bindIntentResource(
      {
        intentId: proposal.intentId,
        targetResourceRef: createdCallback.task.taskId,
        status: "committed",
      },
      tx,
    );
    await repo.upsertCallResourceLink(
      {
        voiceSessionId: sid,
        callId,
        intentId: proposal.intentId,
        resourceType: "callback",
        resourceRef: createdCallback.task.taskId,
      },
      tx,
    );
    return {
      ok: true,
      data: {
        effect: "schedule_callback",
        callback_ref: createdCallback.task.taskId,
        operation_ref: proposal.operationRef,
        replaced_handoff_ref: replaceHandoffRef,
        receipt_status: "succeeded",
      },
    };
  }

  // The proposal may be expired. Only its public prepare inputs can be
  // recovered. Re-run the normal domain checks before any new readback.
  private async readPreparation(
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    intent: VoiceIntentRecord,
    live: VoiceSessionRecord,
    interruptedRef?: string,
    receipt?: VoiceOperationReceiptView | null,
  ) {
    const { claims, trustedContext: trusted } = context;
    if (
      trusted.providerConnectionGeneration <= 1 ||
      !claims.scopes?.includes("session_execute") ||
      !claims.scopes.includes("order_read_bound") ||
      !intent.taskRef ||
      !intent.operationRef ||
      (!receipt && intent.boundOrderId) ||
      intent.voiceSessionId !== claims.voiceSessionId ||
      live.voiceSessionId !== claims.voiceSessionId ||
      live.sessionVersion !== trusted.sessionVersion ||
      live.controlOwner !== "ai" ||
      resolveSessionConversationMode(live) !== "active" ||
      live.leaseEpoch !== claims.leaseEpoch ||
      live.resourceScopeId !== claims.resourceScopeId ||
      live.routeProfileVersion !== claims.routeProfileVersion ||
      live.commitStatus === "pending" ||
      live.confirmationState === "accepted"
    )
      return;
    const restored = await this.readSessionTasks(context);
    if (
      !restored ||
      restored.session.callId !== live.callId ||
      resolveSessionConversationMode(restored.session) !== "active" ||
      restored.snapshot.content.handoff ||
      (restored.snapshot.content.conversationMode &&
        restored.snapshot.content.conversationMode !== "active")
    )
      return;
    const matches = restored.tasks.filter(
      (t) =>
        t.taskRef === intent.taskRef || t.operationRef === intent.operationRef,
    );
    const [task] = matches;
    // An interrupted prepare may have committed after the last native
    // snapshot. Only that exact proposal can complete the missing binding.
    // Normal provider reads still require the persisted task and proposal.
    const firstBinding =
      interruptedRef &&
      !receipt &&
      isDraftIntent(intent) &&
      task?.status === "collecting" &&
      !task.operationRef &&
      !task.activeProposalRef;
    const proposalRef = interruptedRef ?? task?.activeProposalRef;
    if (
      !proposalRef ||
      matches.length > 1 ||
      (!task && !interruptedRef) ||
      (task &&
        (task.taskRef !== intent.taskRef ||
          (!firstBinding &&
            (task.operationRef !== intent.operationRef ||
              !["prepared", "awaiting_confirmation"].includes(task.status)))))
    )
      return;
    if (!interruptedRef && !receipt && intent.effect === "schedule_callback") {
      if (task?.kind !== "callback") return;
      return this.readCallbackPreparation(context, intent, live, proposalRef);
    }
    const repo = this.booking!.repository;
    if (interruptedRef) {
      if (
        !receipt &&
        (await repo.findActiveSessionConfirmation(intent.voiceSessionId))
          ?.state === "accepted"
      )
        return;
      const bindings = (
        await repo.listSessionIntents(intent.voiceSessionId)
      ).filter(
        (row) =>
          row.taskRef === intent.taskRef ||
          row.operationRef === intent.operationRef,
      );
      if (bindings.length !== 1 || bindings[0]?.intentId !== intent.intentId)
        return;
      if (firstBinding) {
        // A collecting task has no earlier proposal to compare against.
        // Only its sole, first preparation can fill the gap in the snapshot.
        const versions = await repo.withTransaction((tx) =>
          this.proposalVersions(tx, intent),
        );
        if (
          versions.length !== 1 ||
          versions[0]?.proposal_version !== 1 ||
          versions[0].proposal_ref !== interruptedRef
        )
          return;
      }
    }
    const proposal = await repo.findProposalByRef(proposalRef);
    if (
      !proposal ||
      proposal.voiceSessionId !== intent.voiceSessionId ||
      proposal.proposalRef !== proposalRef ||
      proposal.intentId !== intent.intentId ||
      proposal.taskRef !== intent.taskRef ||
      proposal.operationRef !== intent.operationRef ||
      proposal.effect !== intent.effect ||
      intent.action !==
        (proposal.effect === "create_booking"
          ? "create_owned_order"
          : proposal.effect) ||
      proposal.payload.rebook ||
      (receipt
        ? !["confirmed", "consumed"].includes(proposal.status) ||
          receipt.taskRef !== intent.taskRef ||
          receipt.operationRef !== intent.operationRef ||
          receipt.effect !== intent.effect
        : ![
            "prepared",
            "presenting",
            "awaiting_confirmation",
            "expired",
            "invalidated",
          ].includes(proposal.status) ||
          (interruptedRef && proposal.status === "invalidated"))
    )
      return;

    const call = await this.authorizedPreparation(
      context,
      intent,
      proposal,
      receipt,
    );
    if (call && (!task || prepareTaskKinds[call.name] === task.kind))
      return call;
    // A first change may have committed just before transport loss.
    // Prove the transition again against the original collecting snapshot.
    if (
      firstBinding &&
      task?.kind === "booking" &&
      !task.resourceRefs?.length &&
      call?.name === "prepare_booking_change"
    ) {
      const owners = await repo.withTransaction((tx) =>
        this.selectedStopOwners(tx, claims.voiceSessionId, call.args.changes),
      );
      if (
        owners?.length &&
        owners.length === proposal.locationEvidenceRefs.length &&
        owners.every(
          (row, i) =>
            row.taskRef === task.taskRef &&
            row.locationRef === proposal.locationEvidenceRefs[i] &&
            restored.snapshot.content.locationTaskRefs?.includes(
              row.locationTaskRef,
            ),
        )
      )
        return call;
    }
  }

  // Recheck the original target and grant under the same session lock as
  // proposal replacement. Recovery reads use the same authorization rules.
  private async authorizedPreparation(
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    intent: VoiceIntentRecord,
    proposal: VoiceProposalRecord,
    receipt?: VoiceOperationReceiptView | null,
    executor?: VoiceQueryExecutor,
  ) {
    const { claims } = context;
    const repo = this.booking!.repository;
    const call = publicPreparation(proposal);
    if (!call) return;
    const args = call.args;
    if (
      "booking_ref" in args &&
      args.booking_ref &&
      !context.authorizedOrderIds.includes(args.booking_ref)
    )
      return;
    switch (call.name) {
      case "prepare_booking":
        if (!receipt && !isUnboundBooking(intent)) return;
        break;
      case "prepare_booking_change":
      case "prepare_booking_cancellation": {
        if (call.args.booking_ref !== intent.targetResourceRef) return;
        const auth = await new VoiceBookingAuthorizationService(
          repo,
          this.domain?.ownedMobilityRepository,
        ).resolveOrderMutationAuthorization({
          voiceSessionId: intent.voiceSessionId,
          resourceScopeId: claims.resourceScopeId,
          orderId: call.args.booking_ref,
          expectedGrantRef: proposal.identityGrantRef,
          ...(executor ? { executor } : {}),
        });
        if (!auth.authorized) return;
        break;
      }
      case "prepare_refund": {
        const grants = await repo.listActiveIdentityGrants(
          intent.voiceSessionId,
          "refund_access",
          executor,
        );
        if (
          call.args.booking_ref !==
            (receipt
              ? await this.refundOrder(intent, receipt)
              : intent.targetResourceRef) ||
          !grants.some(
            (g) =>
              g.grantRef === proposal.identityGrantRef &&
              this.isRefundGrantAuthorizedForOrder(g, call.args.booking_ref),
          )
        )
          return;
        break;
      }
      case "prepare_customer_case":
        if (
          call.args.case_ref &&
          (call.args.case_ref !== intent.targetResourceRef ||
            !(await this.isCaseAuthorizedForSession(
              repo,
              intent.voiceSessionId,
              call.args.case_ref,
              context.authorizedOrderIds,
              executor,
            )))
        )
          return;
        break;
      case "prepare_callback": {
        const contact = await this.verifiedCallbackDestination(
          repo,
          intent.voiceSessionId,
          call.args.contact_ref,
          executor,
        );
        if (
          !contact ||
          contact.grantRef !== proposal.identityGrantRef ||
          contact.eventRef !== proposal.payload.verificationEventRef
        )
          return;
        break;
      }
    }
    context.signal.throwIfAborted();
    return call;
  }

  private async refundOrder(
    intent: VoiceIntentRecord,
    receipt: VoiceOperationReceiptView | null,
    executor?: VoiceQueryExecutor,
  ) {
    const { operationRef, taskRef, effect } = intent;
    if (
      !operationRef ||
      !taskRef ||
      intent.action !== effect ||
      intent.targetResourceType !== "refund"
    )
      return;
    if (isDraftIntent(intent)) return intent.targetResourceRef;

    // Both refund effects replace target_resource_ref with the result
    // (refund or case). The consumed proposal retains the original order.
    const proposal = await this.consumedProposal(intent, receipt, executor);
    if (
      !proposal ||
      proposal.resourceRefs.length !== 1 ||
      proposal.resourceRefs[0] !== proposal.payload.bookingRef
    )
      return;
    return proposal.resourceRefs[0];
  }

  // A committed intent holds the result id. Its consumed proposal retains
  // the original business target after activeProposalRef is cleared.
  private async consumedProposal(
    intent: VoiceIntentRecord,
    receipt: VoiceOperationReceiptView | null,
    executor?: VoiceQueryExecutor,
  ) {
    const { voiceSessionId, intentId, operationRef, taskRef, effect } = intent;
    const repo = this.booking!.repository;
    if (
      intent.status !== "committed" ||
      receipt?.state !== "succeeded" ||
      receipt.operationRef !== operationRef ||
      receipt.taskRef !== taskRef ||
      receipt.effect !== effect ||
      receipt.resourceRef !== intent.targetResourceRef
    )
      return;
    const consumed = async (tx: VoiceQueryExecutor) => {
      const { rows } = await tx.query<{ proposal_ref: string }>(
        `SELECT proposal_ref FROM voice.proposal
           WHERE voice_session_id = $1 AND intent_id = $2 AND operation_ref = $3
             AND status = 'consumed'
           LIMIT 2`,
        [voiceSessionId, intentId, operationRef],
      );
      if (rows.length !== 1) return;
      return repo.findProposalByRef(rows[0]!.proposal_ref, tx);
    };
    const proposal = executor
      ? await consumed(executor)
      : await repo.withTransaction(consumed);
    if (
      !proposal ||
      proposal.voiceSessionId !== voiceSessionId ||
      proposal.intentId !== intentId ||
      proposal.operationRef !== operationRef ||
      proposal.taskRef !== taskRef ||
      proposal.effect !== effect ||
      proposal.status !== "consumed"
    )
      return;
    return proposal;
  }

  private async refundTarget(
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
    intent: VoiceIntentRecord,
    receipt: VoiceOperationReceiptView | null,
  ) {
    if (!context.claims.scopes?.includes("order_read_bound")) return;
    const order = await this.refundOrder(intent, receipt);
    if (!order || !context.authorizedOrderIds.includes(order)) return;
    const { voiceSessionId } = intent;
    const repo = this.booking!.repository;
    const grants = await repo.listActiveIdentityGrants(
      voiceSessionId,
      "refund_access",
    );
    if (grants.some((g) => this.isRefundGrantAuthorizedForOrder(g, order)))
      return order;
  }

  // A location can outlive a draft proposal. Read only the current
  // selection or candidates for an unfinished task during recovery.
  private async readCollectingLocation(
    ref: string,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ) {
    const { claims, trustedContext: trusted } = context;
    const denied = () =>
      this.rejected(
        "get_operation_status",
        "RESOURCE_NOT_ACCESSIBLE",
        "Location requires a new search.",
        trusted.executionRef,
      );
    if (
      trusted.providerConnectionGeneration <= 1 ||
      !claims.scopes?.includes("session_execute") ||
      !claims.scopes.includes("address_resolve") ||
      !claims.scopes.includes("order_read_bound")
    )
      return denied();
    const restored = await this.readSessionTasks(context);
    if (
      !restored ||
      !restored.snapshot.content.locationTaskRefs?.includes(ref) ||
      (restored.snapshot.content.conversationMode &&
        restored.snapshot.content.conversationMode !== "active") ||
      resolveSessionConversationMode(restored.session) !== "active" ||
      restored.snapshot.content.handoff
    )
      return denied();
    const row = await this.booking!.repository.findLocationTaskByRef(ref);
    if (
      !row ||
      row.voiceSessionId !== claims.voiceSessionId ||
      row.locationTaskRef !== ref ||
      !row.expiresAt ||
      !(Date.parse(row.expiresAt) > Date.now()) ||
      !restored.tasks.some(
        (t) =>
          t.taskRef === row.taskRef &&
          ((t.kind === "booking" &&
            t.status === "collecting" &&
            !t.operationRef &&
            !t.activeProposalRef) ||
            ((t.kind === "booking" || t.kind === "booking_change") &&
              t.operationRef &&
              t.activeProposalRef &&
              (t.status === "prepared" ||
                t.status === "awaiting_confirmation"))),
      ) ||
      !["eligible", "needs_input", "not_checked"].includes(
        row.operationalStatus,
      ) ||
      (row.operationalStatus === "eligible" && !validSelection(row))
    )
      return denied();
    return this.ok(
      "get_operation_status",
      {
        task_ref: row.taskRef,
        location_task_ref: ref,
        field: row.field,
        resolution_version: row.resolutionVersion,
        expires_at: row.expiresAt,
        operational_status: row.operationalStatus,
        location_ref: row.locationRef,
        current_clues: row.currentClues.map(({ clue_ref, field }) => ({
          clue_ref,
          field,
        })),
        candidates: row.candidates
          .filter(
            (c) => !row.rejectedCandidateRefs.includes(String(c.candidate_ref)),
          )
          .map((c) => ({
            candidate_ref: c.candidate_ref,
            label: c.label,
            pickup_point_options: Array.isArray(c.pickup_point_options)
              ? c.pickup_point_options.map((p) => ({
                  pickup_point_ref: p.pickup_point_ref,
                  label: p.label,
                }))
              : [],
          })),
      },
      trusted.executionRef,
    );
  }

  private async handleGetOperationStatus(
    operationRef: string,
    context: Parameters<VoiceToolDomainPorts["executeToolCall"]>[1],
  ): Promise<VoiceToolExecutionResult> {
    const corr = context.trustedContext.executionRef;
    const repo = this.booking?.repository;
    if (!repo) {
      return this.unavailable(
        "get_operation_status",
        "Operation status repository unavailable.",
        corr,
      );
    }
    if (/^reconcile_location_[a-f0-9-]{36}$/.test(corr))
      return this.readCollectingLocation(operationRef, context);
    const sid = context.claims.voiceSessionId;
    // Resolve only within this session, then require the verified pair to
    // reproduce the exact opening receipt before exposing any data.
    const byTracking = operationRef.startsWith("rebook_followup_");
    const lookup = byTracking
      ? (await repo.listApplicationEvents(sid)).find(
          (event) =>
            event.eventRef === operationRef &&
            event.eventType === "rebook_followup_pending",
        )?.operationRef
      : operationRef;
    const intent = lookup && (await repo.findIntentByOperationRef(sid, lookup));
    // A preview can already have a create operation before cancellation.
    // Preserve the single draft read until the original was actually cancelled.
    const draftAttempt =
      intent &&
      intent.status === "drafting" &&
      isReplacementTask(intent.taskRef ?? undefined) &&
      /^op_new_(rebook_\S+)$/.exec(lookup)?.[1];
    const beforeCancellation =
      draftAttempt &&
      (
        await repo.findIntentByOperationRef(
          sid,
          rebookRefs(draftAttempt).cancelOp,
        )
      )?.status !== "committed";
    if (
      intent &&
      intent.taskRef &&
      isReplacementTask(intent.taskRef) &&
      (byTracking ||
        (context.verifiedCallScope &&
          !beforeCancellation &&
          intent.status !== "abandoned" &&
          (intent.effect === "create_booking" ||
            intent.status === "committed")))
    ) {
      const tracking = await rebookFollowup(
        repo,
        context,
        intent.taskRef,
        lookup,
        "read",
      );
      if (
        tracking &&
        (!byTracking || tracking.data.followup_ref === operationRef)
      ) {
        const { data, receipt } = tracking;
        return this.ok(
          "get_operation_status",
          {
            ...data,
            operation_ref: operationRef,
            task_ref: intent.taskRef,
            ...(byTracking ? {} : { effect: intent.effect }),
            ...(intent.effect === "cancel_booking"
              ? { target_booking_ref: data.original_booking_ref }
              : {}),
            status: byTracking
              ? data.followup_status
              : (receipt?.state ?? intent.status),
            resource_ref: byTracking ? null : (receipt?.resourceRef ?? null),
          },
          corr,
        );
      }
      return this.rejected(
        "get_operation_status",
        "RESOURCE_NOT_ACCESSIBLE",
        "無法核對換車操作授權與收據。",
        corr,
      );
    }
    if (!intent || byTracking) {
      return this.rejected(
        "get_operation_status",
        "RESOURCE_NOT_ACCESSIBLE",
        "Operation reference not found in this session.",
        corr,
      );
    }
    if (
      intent.status === "abandoned" &&
      intent.effect === "create_booking" &&
      intent.taskRef &&
      isReplacementTask(intent.taskRef)
    ) {
      const sid = context.claims.voiceSessionId;
      const unsubmitted = await repo.withTransaction(async (tx) => {
        const session = await repo.findSessionById(sid, tx, true);
        const request = await latestRequest(
          repo,
          sid,
          { taskRef: intent.taskRef! },
          tx,
        );
        if (!session || !request?.attemptRef) return null;
        const proposal = await repo.findProposalByRef(
          rebookRefs(request.attemptRef).create,
          tx,
        );
        if (
          proposal?.operationRef !== operationRef ||
          proposal.intentId !== intent.intentId
        )
          return null;
        return unsubmittedReplacement(
          repo,
          tx,
          session,
          proposal,
          context,
          "read",
        );
      });
      if (!unsubmitted)
        return this.rejected(
          "get_operation_status",
          "RESOURCE_NOT_ACCESSIBLE",
          "無法核對換車操作授權與收據。",
          corr,
        );
      return this.ok(
        "get_operation_status",
        {
          ...unsubmitted,
          task_ref: intent.taskRef,
          status: unsubmitted.receipt_status,
          resource_ref: null,
        },
        corr,
        ["request_handoff"],
      );
    }
    const executionReceipt =
      typeof (
        repo as unknown as { findOperationReceiptByExecutionRef?: unknown }
      ).findOperationReceiptByExecutionRef === "function"
        ? await repo.findOperationReceiptByExecutionRef(
            context.claims.voiceSessionId,
            operationRef,
          )
        : null;
    const session = await repo.findSessionById(context.claims.voiceSessionId);
    const brandId =
      context.verifiedCallScope?.resourceScope.brandId ?? "default";
    const receipt = session
      ? await repo.findReceiptByActionKey(
          brandId,
          session.callId,
          intent.intentId,
          intent.action,
        )
      : null;

    // Only a worker reconciliation read uses this execution namespace.
    // Model tool calls are correlated as exec_<callId>. The lookup hint
    // grants no authority and is never accepted in the public tool args.
    const interruptedRef = /^reconcile_(prop_[a-f0-9]{12})_[a-f0-9-]{36}$/.exec(
      corr,
    )?.[1];
    const draft = !executionReceipt && !receipt && isDraftIntent(intent);
    const preparation =
      session &&
      intent.operationRef === operationRef &&
      (draft || (interruptedRef && executionReceipt))
        ? await this.readPreparation(
            context,
            intent,
            session,
            interruptedRef,
            executionReceipt,
          )
        : undefined;
    if (interruptedRef && !preparation)
      return this.rejected(
        "get_operation_status",
        "RESOURCE_NOT_ACCESSIBLE",
        "Cannot reconcile the interrupted preparation in this session.",
        corr,
      );
    const revalidation = draft ? preparation : undefined;

    let targetBooking: string | undefined;
    if (
      intent.voiceSessionId === context.claims.voiceSessionId &&
      intent.operationRef === operationRef
    ) {
      if (
        intent.effect === "execute_policy_refund" ||
        intent.effect === "submit_refund_review"
      ) {
        targetBooking = await this.refundTarget(
          context,
          intent,
          executionReceipt,
        );
      } else if (
        (intent.effect === "change_booking" ||
          intent.effect === "cancel_booking") &&
        intent.targetResourceRef &&
        context.authorizedOrderIds.includes(intent.targetResourceRef)
      ) {
        targetBooking = intent.targetResourceRef;
      }
    }
    return this.ok(
      "get_operation_status",
      {
        operation_ref: operationRef,
        task_ref: intent.taskRef ?? intent.intentId,
        effect: intent.effect ?? intent.action,
        status: executionReceipt?.state ?? receipt?.status ?? intent.status,
        ...(interruptedRef ? { reconciled_proposal_ref: interruptedRef } : {}),
        ...(revalidation ? { revalidation } : {}),
        ...(targetBooking ? { target_booking_ref: targetBooking } : {}),
        resource_ref:
          executionReceipt?.resourceRef ??
          intent.targetResourceRef ??
          intent.boundOrderId ??
          null,
      },
      corr,
    );
  }

  private deterministicRef(
    prefix: string,
    voiceSessionId: string,
    toolName: string,
    seed: string | undefined,
  ): string {
    const trimmed = seed?.trim();
    if (!trimmed) {
      return `${prefix}_${randomUUID().slice(0, 12)}`;
    }
    const digest = createHash("sha256")
      .update(`${voiceSessionId}:${toolName}:${trimmed}`)
      .digest("hex")
      .slice(0, 12);
    return `${prefix}_${digest}`;
  }

  private async isCaseAuthorizedForSession(
    repo: VoiceBookingRepository,
    voiceSessionId: string,
    caseRef: string,
    authorizedOrderIds: readonly string[],
    executor?: VoiceQueryExecutor,
  ): Promise<boolean> {
    const [links, grants] = await Promise.all([
      repo.listCallResourceLinks(voiceSessionId, "customer_case", executor),
      repo.listActiveIdentityGrants(voiceSessionId, "case_access", executor),
    ]);
    if (
      links.some((l) => l.resourceRef === caseRef) ||
      grants.some(
        (g) =>
          !g.revokedAt &&
          (!g.expiresAt || Date.parse(g.expiresAt) > Date.now()) &&
          Array.isArray(g.allowedResourceRefs) &&
          g.allowedResourceRefs.includes(caseRef),
      )
    ) {
      return true;
    }
    if (this.domain?.complaints) {
      const existingCase = await Promise.resolve(
        this.domain.complaints.getComplaintCaseForOps(caseRef),
      ).catch(() => null);
      if (
        existingCase?.relatedOrderId &&
        authorizedOrderIds.includes(existingCase.relatedOrderId)
      ) {
        return true;
      }
    }
    return false;
  }

  private isRefundGrantAuthorizedForOrder(
    grant: {
      revokedAt?: string | null;
      expiresAt?: string;
      allowedResourceRefs?: string[];
    },
    bookingRef: string,
  ): boolean {
    if (grant.revokedAt) return false;
    if (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now()) {
      return false;
    }
    if (Array.isArray(grant.allowedResourceRefs)) {
      return grant.allowedResourceRefs.includes(bookingRef);
    }
    return true;
  }

  private async findLocationByLocationRef(
    voiceSessionId: string,
    locationRef: string,
    executor?: VoiceQueryExecutor,
  ): Promise<Record<string, unknown> | null> {
    const repo = this.booking?.repository;
    if (!repo) return null;
    return repo.findResolvedLocationByRef(
      voiceSessionId,
      locationRef,
      executor,
    );
  }

  /** The pickup point must be the selection stored in the server's location task. */
  private isPickupPointRefConsistent(
    loc: Record<string, unknown> | null,
    pickupPointRef: string,
  ): boolean {
    if (!loc) return false;
    const pickupPlan = (loc as { pickupPlan?: unknown }).pickupPlan;
    if (!pickupPlan || typeof pickupPlan !== "object") return false;
    const ref = (pickupPlan as { pickupPointRef?: unknown }).pickupPointRef;
    return ref === pickupPointRef;
  }

  private mapChangeQualificationError(err: unknown): OrderRejection | null {
    if (!(err instanceof ApiRequestError)) return null;
    switch (err.code) {
      case "VOICE_QUALIFICATION_STALE":
        return {
          ok: false,
          errorCode: "PROPOSAL_EXPIRED",
          message: "通話或改單資格已變更，原單保留，請重新核對。",
          suggestedNextActions: ["prepare_booking_change"],
        };
      case "VOICE_SESSION_NOT_OWNER":
        return {
          ok: false,
          errorCode: "OWNER_CHANGED",
          message: "通話控制權已變更，原單保留。",
        };
      case "VOICE_SERVICE_AREA_REVIEW_REQUIRED":
        return {
          ok: false,
          errorCode: "PICKUP_NOT_SERVICEABLE",
          message:
            "目前無法在指定地點提供這趟服務，原單保留，請重新確認上下車地點。",
          suggestedNextActions: ["resolve_location"],
        };
      case "VOICE_ABSOLUTE_TIME_REQUIRED":
      case "VOICE_RESERVATION_WINDOW_INVALID":
        return {
          ok: false,
          errorCode: "PICKUP_NOT_SERVICEABLE",
          message: "請重新確認乘車時間，原單保留。",
        };
      case "VOICE_ADDRESS_PROVIDER_UNAVAILABLE":
      case "VOICE_PRODUCT_HANDOFF_REQUIRED":
      case "MULTI_TAXI_SERVICE_PRODUCT_NOT_ALLOWED":
      case "BOOKING_REQUIREMENTS_INVALID":
      case "BOOKING_REQUIREMENTS_UNSUPPORTED":
        return {
          ok: false,
          errorCode: "CAPABILITY_UNAVAILABLE",
          message: "無法核對改單資格，原單保留，請轉人工協助。",
          suggestedNextActions: ["request_handoff"],
        };
    }
    if (err.code.startsWith("GEO_") || err.code === "LOCATION_AMBIGUOUS")
      return {
        ok: false,
        errorCode: "LOCATION_AMBIGUOUS",
        message: "無法核對原地點，原單保留，請重新確認上下車地點。",
        suggestedNextActions: ["resolve_location"],
      };
    return this.mapQualificationError(err);
  }

  /** Maps an `ApiRequestError` thrown by `VoiceBookingDraftService.qualifyResolved`
   * into a `{ok:false}` effect result when (and only when) its code is a
   * valid `VoiceToolErrorCode` the voice tool contract can carry -- e.g.
   * the area-review failure is remapped onto the pre-existing
   * `PICKUP_NOT_SERVICEABLE` code callers already handle, and a product
   * that requires its dedicated operator is remapped onto
   * `CAPABILITY_UNAVAILABLE` with a `request_handoff` suggestion instead of
   * the AI silently forcing a transfer. Anything else
   * (`VOICE_QUALIFICATION_STALE`, `VOICE_SESSION_NOT_OWNER`,
   * `VOICE_ABSOLUTE_TIME_REQUIRED`, `VOICE_RESERVATION_WINDOW_INVALID`,
   * `BOOKING_REQUIREMENTS_UNSUPPORTED`, ...) is not in that contract and is
   * returned as `null` so the caller rethrows it as a genuine failure
   * instead of inventing a tool error code for it. */
  private mapQualificationError(err: unknown): {
    ok: false;
    errorCode: VoiceToolErrorCode;
    message: string;
    suggestedNextActions?: VoiceAgentToolCall["name"][];
  } | null {
    if (!(err instanceof ApiRequestError)) return null;
    if (err.code === "VOICE_SERVICE_AREA_REVIEW_REQUIRED") {
      return {
        ok: false,
        errorCode: "PICKUP_NOT_SERVICEABLE",
        message: err.message,
      };
    }
    if (err.code === "VOICE_PRODUCT_HANDOFF_REQUIRED") {
      return {
        ok: false,
        errorCode: "CAPABILITY_UNAVAILABLE",
        message: err.message,
        suggestedNextActions: ["request_handoff"],
      };
    }
    const parsed = voiceToolErrorCodeSchema.safeParse(err.code);
    if (parsed.success) {
      return { ok: false, errorCode: parsed.data, message: err.message };
    }
    return null;
  }

  private checkSessionAllowsVerificationPurpose(
    session: Pick<
      VoiceSessionRecord,
      "dialogState" | "controlOwner" | "conversationMode"
    > | null,
    purpose: PendingVerificationChallenge["purpose"],
  ):
    | { ok: true }
    | {
        ok: false;
        errorCode: "OWNER_CHANGED" | "HANDOFF_WAIT_ACTIVE";
        message: string;
        data?: Record<string, unknown>;
      } {
    if (
      !session ||
      session.dialogState === "closed" ||
      (session.controlOwner && session.controlOwner !== "ai")
    ) {
      return {
        ok: false,
        errorCode: "OWNER_CHANGED",
        message: "Session is closed or no longer controlled by AI.",
      };
    }
    const mode = resolveSessionConversationMode(session);
    if (mode === "connecting" || mode === "human") {
      return {
        ok: false,
        errorCode: "OWNER_CHANGED",
        message:
          "Session is currently connecting or controlled by a human agent.",
        data: { conversation_mode: mode },
      };
    }
    if (mode === "handoff_wait" && purpose !== "callback_contact") {
      return {
        ok: false,
        errorCode: "HANDOFF_WAIT_ACTIVE",
        message:
          "Only callback_contact verification is permitted while waiting for handoff.",
        data: { conversation_mode: mode, purpose },
      };
    }
    return { ok: true };
  }
}
