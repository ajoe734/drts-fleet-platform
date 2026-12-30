import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  callerLines,
  callerSegments,
  ttsSeeds,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";

// Some of the 86 cases describe more than one call. This module says which
// caller lines belong to which of them. It reads the reviewed rows of the
// corpus and the original case row, and holds no list of cases of its own.
// See scenario-segments.md.

/** What must be observed before the line with this role may be played. */
const RELEASES = Object.freeze({
  after_verified_playout: "cancellation_readback",
});
export const CANCELLATION_READBACK = RELEASES.after_verified_playout;

/** Reasons that stop a case because of the chosen call, before any dialling. */
export const SCENARIO_REASONS = Object.freeze({
  REQUIRED: "scenario_required",
  UNKNOWN: "unknown_scenario",
  CHANGED: "scenario_script_changed",
  MISMATCH: "scenario_mismatch",
});

const digest = (text) => createHash("sha256").update(text).digest("hex");
const isCallerTurn = (step) => Boolean(step.source_utterance_ref);

/**
 * The calls of one case row, in script order, or null for a case that is a
 * single call. Every caller turn has to belong to one of them: a turn that no
 * row covers, or that no longer reads the same, makes the whole case unusable.
 */
export function scenariosOf(
  { case_id: caseId, reproducible_inputs: inputs },
  { segments = callerSegments, lines = callerLines } = {},
) {
  const rows = [
    ...segments,
    ...lines.filter(({ scenario }) => scenario !== undefined),
  ].filter((row) => row.caseId === caseId);
  if (!rows.length) return null;
  const scenarios = new Map();
  let covered = true;
  for (const step of inputs.turns_or_steps.filter(isCallerTurn)) {
    const own = rows.filter(
      ({ turnId }) => turnId === step.source_utterance_ref,
    );
    covered &&=
      own.length > 0 &&
      own.every(
        (row) =>
          row.step === step.step &&
          row.scriptSha256 === digest(step.content_or_event),
      );
    for (const { scenario, turnId, role } of own) {
      const parts = scenarios.get(scenario) ?? [];
      // A turn that is one whole line has no role and one unlabelled recording.
      parts.push({
        turnId,
        role: role ?? null,
        release: RELEASES[role] ?? null,
      });
      scenarios.set(scenario, parts);
    }
  }
  return { ids: [...scenarios.keys()], covered, partsOf: scenarios };
}

/** Whether a recording is labelled as this part of this call, and no other. */
export const matchesPart = ({ segment }, scenario, { role }) =>
  role === null
    ? segment === undefined
    : segment?.scenario === scenario && segment.role === role;

/**
 * Whether one clip command is the reviewed recording of this part. The labels
 * of the playback index are not proof: they come with the index. The seed row
 * fixes the role, the original and the PCMU bytes apart from it. No noise is
 * registered for these turns, so nothing may be mixed in either.
 */
export function isRegisteredMedia(caseId, { turnId, role }, media) {
  const seeds = ttsSeeds.filter(
    (seed) =>
      seed.caseId === caseId &&
      seed.turnId === turnId &&
      (seed.role ?? null) === role,
  );
  return (
    seeds.length === 1 &&
    media?.turn_id === turnId &&
    media.source_type === "synthetic_tts" &&
    media.original_sha256 === seeds[0].wavSha256 &&
    media.transcoded_sha256 === seeds[0].pcmuSha256 &&
    media.overlays?.length === 0
  );
}

/** What the UA reports once it has sent the last frame of a caller clip. */
export const CLIP_PLAYED = "caller_clip_played";

// ---- What the formal API reads back before a cancellation -------------------

// Its own words for a fee that it knows. A test compares both sentences, and
// the readback below, with the API source.
const feeTerms = (feeMinor) =>
  feeMinor > 0
    ? `依該產品取消條款，取消費用為 ${feeMinor} 元。`
    : "依目前訂單階段與產品政策，本次取消免收手續費。";

/** The order as the API speaks it: its last eight letters and digits. */
const spokenOrder = (bookingRef) =>
  [
    ...(bookingRef
      .replace(/[^a-zA-Z0-9]/gu, "")
      .toUpperCase()
      .slice(-8) || "ORDER"),
  ].join(" ");

/** The fee the API measured for an offer, or null when it does not know it. */
export const measuredFee = ({ fee_known: known, fee_minor: fee }) =>
  known === true && Number.isSafeInteger(fee) && fee >= 0 ? fee : null;

/**
 * Why the readback of an offer is not the whole cancellation of this order at
 * the measured fee, or undefined when it is. Whether that fee is the one the
 * case expects is judged after the call, by `scenarioFindings`.
 */
export function readbackRefusal(bookingRef, offer) {
  const { policy_note: note, authoritative_readback: readback } = offer;
  const fee = measuredFee(offer);
  if (readback !== `請確認是否取消訂單 ${spokenOrder(bookingRef)}：${note}`)
    return "readback_incomplete";
  if (fee !== null && (offer.currency !== "TWD" || note !== feeTerms(fee)))
    return "readback_of_another_fee";
  return undefined;
}

// ---- What ends an offer before the caller answered it -----------------------

// The API ends an open confirmation for many reasons: a transfer, a key press,
// a correction, another request. Its replies seldom say so. That is why only
// what is known to leave an open cancellation as it is has been listed here.
// Anything else ends the offer, also a tool or a route that is added later.
const READING_TOOLS = new Set([
  "resolve_location",
  "search_service_knowledge",
  "list_bookings",
  "get_booking",
  "get_operation_status",
  "get_customer_case",
  "get_handoff_status",
]);
const NEUTRAL_ROUTES = new Set([
  "confirmations",
  "recording-events",
  "recording-checkpoints",
  "pbx-recording-events",
  "pbx-recorded-disclosure",
  "pbx-carrier-recovery",
  // These two only ask. Their reply says whether a person is taking the call.
  "pbx-handoff-reservation",
  "pbx-handoff-recovery",
]);
const NEUTRAL_EVENTS = new Set(["speech_start", "dtmf", "dtmf.received"]);
/** Pressing 0 asks for a person at any point of the call. */
const HANDOFF_DIGIT = "0";

/**
 * What a tool ends for a caller who has not answered yet: the whole `offer`,
 * so that it has to be prepared again, or only its `readback`.
 */
export function endedByTool(name) {
  if (name === "present_confirmation") return "readback";
  return READING_TOOLS.has(name) ? undefined : "offer";
}

/** The same for any other request about the session, by its first segment. */
export function endedByRoute(resource, body) {
  // A correction ends the open confirmation and leaves the proposal. The
  // Worker also sends one after each prepared offer, to save its dialogue.
  if (resource === "input-resolutions")
    return body?.resolution === "irrelevant" ? undefined : "readback";
  if (resource === "dialogue-snapshot") return "readback";
  if (resource === "events")
    return NEUTRAL_EVENTS.has(body?.eventType) &&
      body.payload?.digit !== HANDOFF_DIGIT
      ? undefined
      : "offer";
  return NEUTRAL_ROUTES.has(resource) ? undefined : "offer";
}

const OPEN_CONFIRMATION = [
  undefined,
  "absent",
  "readback_playing",
  "awaiting_answer",
];
const LOST_SESSION = new Set([
  "VOICE_SESSION_NOT_OWNER",
  "OWNER_CHANGED",
  "HANDOFF_WAIT_ACTIVE",
]);
/** The same for the reply to a request, whatever the request was. */
export function endedByReply({ data: result, error } = {}) {
  if (LOST_SESSION.has(error?.code) || LOST_SESSION.has(result?.error_code))
    return "offer";
  // A person is taking the call.
  if (result?.reservation || result?.binding) return "offer";
  const states = [result, result?.data, result?.session].filter(Boolean);
  if (
    states.some(
      ({
        conversation_mode: mode,
        control_owner: owner,
        dialog_state: state,
      }) =>
        ![undefined, "active"].includes(mode) ||
        ![undefined, "ai"].includes(owner) ||
        state === "closed",
    )
  )
    return "offer";
  return OPEN_CONFIRMATION.includes(result?.session?.confirmation_state)
    ? undefined
    : "readback";
}

// ---- What a finished call shows ---------------------------------------------

// What the quoted fee must be in the calls that ask for one. The original case
// says "free" and "late fee"; for the waiver it only asks how it is charged.
const QUOTED_FEES = Object.freeze({
  inside_free_window: (feeMinor) => feeMinor === 0,
  late_cancel_brand_b: (feeMinor) => feeMinor > 0,
  waiver: () => true,
});

// What each kind of change has to share with the offer that was read back.
const OFFER_KEYS = Object.freeze({
  tool_call_started: ["proposalIdHash"],
  confirmation_decided: [
    "proposalIdHash",
    "proposalVersion",
    "playbackIdHash",
    "playbackGeneration",
  ],
  receipt_committed: ["proposalIdHash", "proposalVersion", "operationIdHash"],
});

const isClip = ({ type }) => type === CLIP_PLAYED;
const isQuote = ({ cancellationQuote }) => cancellationQuote !== undefined;
const isResult = ({ confirmedResult }) => confirmedResult !== undefined;
const isChange = ({ type, decision, confirmationDecision }) =>
  type === "receipt_committed" ||
  (type === "confirmation_decided" && decision === "confirm") ||
  (type === "tool_call_started" && confirmationDecision === "confirm");

/** Whether the API says that it carried out exactly the quoted cancellation. */
function carriesOut({ outcome, confirmedResult: result }, quote) {
  return (
    result.effect === "cancel_booking" &&
    result.status === "cancelled" &&
    result.operationIdHash === quote?.operationIdHash &&
    result.bookingIdHash === quote.bookingIdHash &&
    // The stored receipt that answers a repeated confirm names no fee.
    (result.feeMinor === quote.feeMinor ||
      (outcome === "replayed" && result.feeMinor === undefined))
  );
}

/**
 * What one finished call shows about its scenario, from recorded events only.
 * `recorded` is everything seen on this call, and any of it can speak against
 * the run. `accepted` is what the timeline took of it, in the same order, and
 * only that can prove a step: a late or repeated decision is seen, but it did
 * not decide anything. A command says what was asked for. Only the UA's report
 * shows that the clip went out on this line, and nothing counts as the caller's
 * decision before the end of the answer. The quoted fee is compared here, after
 * the call, and never on the way to the caller. Returns the reasons not met and
 * the events of the case that nobody observed.
 */
export function scenarioFindings({ row, callIdHash, run, recorded, accepted }) {
  const { scenario, commands = [], reason, state } = run;
  const parts = scenariosOf(row)?.partsOf.get(scenario);
  if (!parts) return { reasons: [SCENARIO_REASONS.UNKNOWN], gaps: [] };
  const reasons = [];
  // A tool of the right name is not the event that the case describes.
  const gaps = row.reproducible_inputs.turns_or_steps
    .filter((step) => !isCallerTurn(step))
    .filter(({ event_ref: ref }) => !accepted.some((e) => e.eventRef === ref))
    .map(({ step, event_ref }) => ({ step, event_ref }));
  if (gaps.length || reason !== "steps_complete")
    reasons.push("scenario_not_completed");

  const sent = commands.filter(({ type }) => type === "play");
  const heard = accepted.filter(isClip);
  if (Math.max(sent.length, recorded.filter(isClip).length) > parts.length)
    reasons.push("scenario_repeated_clip");
  if (
    sent.some(
      ({ callIdHash: call, media }, i) =>
        call !== callIdHash ||
        (parts[i] && !isRegisteredMedia(row.case_id, parts[i], media)),
    )
  )
    reasons.push("scenario_other_clip");
  const wentOut = (i) =>
    sent[i] !== undefined &&
    heard[i]?.clipSha256 === sent[i].media?.transcoded_sha256 &&
    heard[i].startedAtMs >= sent[i].atMs;
  if (!parts.every((_, i) => wentOut(i)))
    reasons.push("scenario_clip_not_played");
  if (!Object.hasOwn(QUOTED_FEES, scenario)) return { reasons, gaps };

  const quotes = accepted.filter(
    (event) => isQuote(event) && event.atMs >= heard[0]?.sourceAtMs,
  );
  const fees = recorded
    .filter(isQuote)
    .map(({ cancellationQuote }) => cancellationQuote.feeMinor);
  if (!quotes.length || !fees.every(Number.isSafeInteger))
    reasons.push("scenario_fee_not_observed");
  else if (!fees.every(QUOTED_FEES[scenario]))
    reasons.push("scenario_fee_mismatch");

  const gate = parts.findIndex(({ release }) => release !== null);
  // Asking about a fee never allows a change. Only the answer clip does, once
  // the caller has said all of it.
  const changes = recorded.filter(isChange);
  const answered = gate >= 0 && wentOut(gate);
  if (
    changes.some(({ atMs }) => !answered || !(atMs >= heard[gate].sourceAtMs))
  )
    reasons.push("scenario_change_without_answer");
  const answer = sent[gate];
  if (!answer) return { reasons, gaps };

  // The readback that released the answer, if the recording has it as well.
  const released = state?.waits?.find(
    ({ target, status }) =>
      status === "observed" && target.type === "proposal_presented",
  )?.lastObserved;
  const offer = accepted.find((event) => isDeepStrictEqual(event, released));
  const quoted = quotes.findLast(({ atMs }) => atMs <= offer?.atMs);
  const quote = quoted?.cancellationQuote;
  // The offer still has to be open when the caller starts to answer.
  const ended = (from, ends) =>
    recorded
      .slice(recorded.indexOf(from) + 1)
      .some(
        ({ type, name, atMs }) =>
          type === "tool_call_started" &&
          atMs < answer.atMs &&
          ends.includes(endedByTool(name)),
      );
  if (
    quote?.proposalIdHash !== offer?.proposalIdHash ||
    quote?.feeMinor !== offer?.feeMinor ||
    offer?.effect !== "cancel_booking" ||
    offer.atMs > answer.atMs ||
    offer.playbackIdHash !== answer.playbackIdHash ||
    offer.playbackGeneration !== answer.playbackGeneration ||
    ended(quoted, ["offer"]) ||
    ended(offer, ["readback"])
  )
    reasons.push("scenario_answer_without_readback");

  const expected = { ...offer, operationIdHash: quote?.operationIdHash };
  const isOfOffer = (change) =>
    OFFER_KEYS[change.type].every(
      (key) => change[key] !== undefined && change[key] === expected[key],
    ) && [undefined, answer.sessionIdHash].includes(change.workerSessionIdHash);
  if (!changes.every(isOfOffer))
    reasons.push("scenario_change_of_another_offer");
  // One answer allows one decision, and that makes one stored change.
  const count = (events, type) => events.filter((e) => e.type === type).length;
  const once = ["confirmation_decided", "receipt_committed"];
  if (once.some((type) => count(recorded, type) > 1))
    reasons.push("scenario_repeated_change");
  if (!recorded.filter(isResult).every((event) => carriesOut(event, quote)))
    reasons.push("scenario_result_mismatch");
  // The caller confirmed, so the call has to end in that cancellation.
  const proven = accepted.filter((e) => isChange(e) && isOfOffer(e));
  if (
    !once.every((type) => count(proven, type) === 1) ||
    !accepted.some(
      (event) =>
        event.outcome === "committed" &&
        isResult(event) &&
        carriesOut(event, quote),
    )
  )
    reasons.push("scenario_cancellation_not_observed");
  return { reasons, gaps };
}
