import { createHash } from "node:crypto";
import {
  callerLines,
  callerSegments,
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

/** Whether a recording is the one for this part of this call, and no other. */
export const matchesPart = ({ segment }, scenario, { role }) =>
  role === null
    ? segment === undefined
    : segment?.scenario === scenario && segment.role === role;

// What the quoted fee must be in the calls that ask for one. The original case
// says "free" and "late fee"; for the waiver it only asks how it is charged.
const QUOTED_FEES = Object.freeze({
  inside_free_window: (feeMinor) => feeMinor === 0,
  late_cancel_brand_b: (feeMinor) => feeMinor > 0,
  waiver: () => true,
});

/**
 * What one finished call shows about its scenario, from recorded events only.
 * The quoted fee is compared here, after the call, and never on the way to the
 * caller. Returns the reasons that are not met.
 */
export function scenarioReasons({ row, scenario, commands, waits, events }) {
  const parts = scenariosOf(row)?.partsOf.get(scenario);
  if (!parts) return [SCENARIO_REASONS.UNKNOWN];
  const reasons = [];
  const played = commands.filter(({ type }) => type === "play");
  if (played.length > parts.length) reasons.push("scenario_repeated_clip");
  if (!Object.hasOwn(QUOTED_FEES, scenario)) return reasons;

  const fees = events
    .filter(({ cancellationQuote }) => cancellationQuote)
    .map(({ cancellationQuote }) => cancellationQuote.feeMinor);
  if (!fees.length || !fees.every(Number.isSafeInteger))
    reasons.push("scenario_fee_not_observed");
  else if (!fees.every(QUOTED_FEES[scenario]))
    reasons.push("scenario_fee_mismatch");

  const gate = parts.findIndex(({ release }) => release !== null);
  const answer = gate < 0 ? undefined : played[gate];
  // Asking about a fee never allows a change. Only the answer clip does.
  const changes = events.filter(
    ({ type, decision, confirmationDecision }) =>
      type === "receipt_committed" ||
      (type === "confirmation_decided" && decision === "confirm") ||
      (type === "tool_call_started" && confirmationDecision === "confirm"),
  );
  if (changes.some(({ atMs }) => !answer || atMs < answer.atMs))
    reasons.push("scenario_change_without_answer");
  const offer = waits.find(
    ({ target, status }) =>
      status === "observed" && target.type === "proposal_presented",
  )?.lastObserved;
  if (
    answer &&
    (offer?.effect !== "cancel_booking" ||
      !Number.isSafeInteger(offer.feeMinor) ||
      offer.atMs > answer.atMs ||
      offer.playbackIdHash !== answer.playbackIdHash)
  )
    reasons.push("scenario_answer_without_readback");
  return reasons;
}
