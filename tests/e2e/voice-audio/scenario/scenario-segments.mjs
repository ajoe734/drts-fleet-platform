import { createHash } from "node:crypto";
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
 * case expects is judged after the call, by `scenarioReasons`.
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
  receipt_committed: ["proposalIdHash", "proposalVersion"],
});
const isOfOffer = (change, offer) =>
  OFFER_KEYS[change.type].every(
    (key) => change[key] !== undefined && change[key] === offer?.[key],
  );

/**
 * What one finished call shows about its scenario, from recorded events only.
 * A command says what was asked for. Only the UA's report in `events` shows
 * that the clip went out on this line, and nothing counts as the caller's
 * decision before the end of the answer. The quoted fee is compared here, after
 * the call, and never on the way to the caller. Returns the reasons not met.
 */
export function scenarioReasons({
  row,
  scenario,
  callIdHash,
  commands,
  waits,
  events: recorded,
}) {
  const parts = scenariosOf(row)?.partsOf.get(scenario);
  if (!parts) return [SCENARIO_REASONS.UNKNOWN];
  const events = recorded.filter((event) => event?.callIdHash === callIdHash);
  const sent = commands.filter(({ type }) => type === "play");
  const heard = events.filter(({ type }) => type === CLIP_PLAYED);
  const reasons = [];
  if (Math.max(sent.length, heard.length) > parts.length)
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
  if (!Object.hasOwn(QUOTED_FEES, scenario)) return reasons;

  const quotes = events.filter(({ cancellationQuote }) => cancellationQuote);
  const fees = quotes.map(
    ({ cancellationQuote }) => cancellationQuote.feeMinor,
  );
  if (!fees.length || !fees.every(Number.isSafeInteger))
    reasons.push("scenario_fee_not_observed");
  else if (!fees.every(QUOTED_FEES[scenario]))
    reasons.push("scenario_fee_mismatch");

  const gate = parts.findIndex(({ release }) => release !== null);
  // Asking about a fee never allows a change. Only the answer clip does, once
  // the caller has said all of it.
  const changes = events.filter(
    ({ type, decision, confirmationDecision }) =>
      type === "receipt_committed" ||
      (type === "confirmation_decided" && decision === "confirm") ||
      (type === "tool_call_started" && confirmationDecision === "confirm"),
  );
  const answered = gate >= 0 && wentOut(gate);
  if (
    changes.some(({ atMs }) => !answered || !(atMs >= heard[gate].sourceAtMs))
  )
    reasons.push("scenario_change_without_answer");
  const answer = sent[gate];
  if (!answer) return reasons;

  const offer = waits.find(
    ({ target, status }) =>
      status === "observed" && target.type === "proposal_presented",
  )?.lastObserved;
  const quoted = quotes.some(
    ({ atMs, cancellationQuote: { proposalIdHash, feeMinor } }) =>
      atMs >= heard[0]?.sourceAtMs &&
      atMs <= offer?.atMs &&
      proposalIdHash === offer.proposalIdHash &&
      feeMinor === offer.feeMinor,
  );
  if (
    !quoted ||
    offer.callIdHash !== callIdHash ||
    offer.effect !== "cancel_booking" ||
    offer.atMs > answer.atMs ||
    offer.playbackIdHash !== answer.playbackIdHash
  )
    reasons.push("scenario_answer_without_readback");
  if (
    changes.some(
      (change) =>
        !isOfOffer(change, offer) ||
        (change.workerSessionIdHash !== undefined &&
          change.workerSessionIdHash !== answer.sessionIdHash),
    )
  )
    reasons.push("scenario_change_of_another_offer");
  // The caller confirmed, so the call has to end in one stored cancellation.
  if (
    !["confirmation_decided", "receipt_committed"].every((type) =>
      changes.some(
        (change) => change.type === type && isOfOffer(change, offer),
      ),
    )
  )
    reasons.push("scenario_cancellation_not_observed");
  return reasons;
}
