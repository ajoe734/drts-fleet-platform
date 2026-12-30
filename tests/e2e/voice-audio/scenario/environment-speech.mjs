import {
  agree,
  endedByTool,
  isAskedOnTheLine,
  isChange,
  isClip,
  OFFER_WITHDRAWN,
  OPEN_READBACK,
  PRESENTED_KEYS,
  READBACK_HEARD,
  scenariosOf,
  toolCalls,
} from "./scenario-segments.mjs";

// What a finished call shows about a sound that answers nothing: somebody else
// in the room, the caller turning to the family, or the caller quoting someone
// (VA-C06). Each is a call of its own, and each is played once, after the
// caller heard a whole readback that is still open. See scenario-segments.md.

export const SOUND_REASONS = Object.freeze({
  WITHOUT_READBACK: "scenario_sound_without_readback",
  EXPIRED: "scenario_readback_expired",
  WITHDRAWN: "scenario_offer_withdrawn",
  CHANGE: "scenario_change_without_answer",
});

/**
 * The formal result of these calls. It is the same whatever the recording
 * shows, because nothing here can take in what the case asks for: `missing`
 * lists it, and a caller of this module has no way to say that it is there.
 */
const NOT_RUN = "not_run";
const missingEvidence = ({ critical_evidence_keys: keys }) => [
  ...keys,
  "independent_receipt",
];

const HEARD_KEYS = [
  "proposalIdHash",
  "confirmationIdHash",
  "playbackIdHash",
  "playbackGeneration",
];
const inOrder = (...times) =>
  times.every(
    (at, i) => Number.isSafeInteger(at) && (i === 0 || at >= times[i - 1]),
  );

// The answers that leave the order as it is. Any other one, also one that the
// recording does not name, may be the one that places or cancels it.
const HARMLESS = ["unclear", "reject", "correct"];
const mayConfirm = ({ name, confirmationDecision: decision }) =>
  name === "respond_to_confirmation" && !HARMLESS.includes(decision);
/** A stored operation, also when nothing else of the recording speaks of it. */
const isStored = ({ operationIdHash, confirmedResult, type }) =>
  type === "tool_call_completed" &&
  (operationIdHash !== undefined || confirmedResult !== undefined);

/**
 * Whether the API turned this confirming request down, with one of the errors
 * that the case allows. Without exactly one reply nobody can say that it did.
 */
function isRefused({ type, toolCallIdHash: call }, recorded, allowed) {
  const replies = recorded.filter(
    (event) =>
      event.type === "tool_call_completed" && event.toolCallIdHash === call,
  );
  return (
    // A decision or a receipt that was recorded is there, whatever was replied.
    type.startsWith("tool_call_") &&
    call !== undefined &&
    replies.length === 1 &&
    replies[0].outcome === "failed" &&
    replies[0].apiOutcome === "rejected" &&
    allowed.includes(replies[0].errorCode)
  );
}

/** Whether something ended the readback, or its offer, before the sound. */
function isWithdrawn({ recorded, offer, presented, startedAtMs }) {
  return recorded.some((event, at) => {
    if (event.type === OFFER_WITHDRAWN)
      return (
        event.atMs <= startedAtMs &&
        event.proposalIdHash === offer.proposalIdHash &&
        (event.confirmationIdHash === undefined
          ? at > recorded.indexOf(offer)
          : event.confirmationIdHash === offer.confirmationIdHash)
      );
    if (
      event.type !== "tool_call_started" ||
      event === presented.started ||
      endedByTool(event.name) === undefined ||
      !(Math.min(event.askedAtMs ?? Infinity, event.atMs) <= startedAtMs)
    )
      return false;
    // One that was over before this readback was asked for ended another one.
    const reply = recorded.findIndex(
      ({ type, toolCallIdHash: id }, later) =>
        later > at &&
        type === "tool_call_completed" &&
        id === event.toolCallIdHash,
    );
    return reply < 0 || reply > recorded.indexOf(presented.started);
  });
}

/**
 * Judges the call of such a sound, next to `scenarioFindings`, which already
 * says whether the one registered recording went out on this line, and once.
 * Null for every other case. `found` is what that function returned.
 *
 * `source` puts the time of the sound beside that of the readback. It names the
 * recording that the test played, and it is left out as soon as anything of it
 * is in doubt. Who spoke is for a person to judge, so `actual_speaker` stays
 * empty: the test knows its own recording, not what the assistant heard.
 */
export function environmentFindings({ found, ...call }) {
  const { row, run, recorded, accepted } = call;
  const parts = scenariosOf(row)?.partsOf;
  const isSound = ([{ release }]) => release === OPEN_READBACK;
  if (![...(parts?.values() ?? [])].some(isSound)) return null;
  const verdict = (reasons, source = null) => ({
    reasons: [...found.reasons, ...reasons],
    source: found.reasons.length || reasons.length ? null : source,
    actual_speaker: null,
    formal_status: NOT_RUN,
    missing_evidence: missingEvidence(row),
  });
  const [part] = parts.get(run?.scenario) ?? [];
  if (!part) return verdict([]);

  const reasons = [];
  const { allowed_error_codes: allowed, turns_or_steps: steps } =
    row.reproducible_inputs;
  // Nobody on this call ever agrees to anything, so every change counts, also
  // one from before the sound.
  if (
    recorded.some(
      (event) =>
        isStored(event) ||
        ((isChange(event) || mayConfirm(event)) &&
          !isRefused(event, recorded, allowed)),
    )
  )
    reasons.push(SOUND_REASONS.CHANGE);

  const [command] = run.commands ?? [];
  const played = accepted.find(isClip);
  const at = (event) => accepted.indexOf(event);
  // The readback that released the sound, as the run saw it. The recording has
  // to have it as well, between its presentation and the end of its playback.
  const offer = accepted.find(
    ({ type, awaitsReply, playbackIdHash }) =>
      type === "proposal_presented" &&
      awaitsReply === true &&
      playbackIdHash !== undefined &&
      playbackIdHash === command?.playbackIdHash,
  );
  const presented = toolCalls(accepted).findLast(
    ({ completed }) =>
      agree(PRESENTED_KEYS, completed.presentedProposal, offer) &&
      at(completed) < at(offer),
  );
  const heard = accepted.find(
    (event) => event.type === READBACK_HEARD && agree(HEARD_KEYS, event, offer),
  );
  const sessionIdHash = accepted.find(
    ({ type }) => type === "session_ready",
  )?.sessionIdHash;
  // An earlier version may not be read back once a later one was presented.
  const versions = recorded.flatMap(({ atMs, presentedProposal: item }) =>
    item !== undefined &&
    item.proposalIdHash === offer?.proposalIdHash &&
    atMs <= played?.startedAtMs
      ? [item.proposalVersion]
      : [],
  );
  if (
    !played ||
    !offer ||
    !presented ||
    !heard ||
    !agree(["playbackGeneration"], offer, command) ||
    !agree(["proposalIdHash"], presented.started, offer) ||
    presented.started.authorityIdHash === undefined ||
    !isAskedOnTheLine(presented, "present_confirmation", sessionIdHash, {
      authorityIdHash: presented.started.authorityIdHash,
      providerSessionIdHash: presented.started.providerSessionIdHash,
    }) ||
    Math.max(...versions) !== offer.proposalVersion ||
    !(at(offer) < at(heard) && at(heard) < at(played)) ||
    // Presented, heard to its end, and only then the sound.
    !inOrder(
      presented.started.askedAtMs,
      presented.started.atMs,
      presented.completed.atMs,
      heard.sourceAtMs,
    ) ||
    !inOrder(
      heard.startedAtMs,
      heard.sourceAtMs,
      heard.atMs,
      command.atMs,
      played.startedAtMs,
      played.sourceAtMs,
    )
  )
    return verdict([...reasons, SOUND_REASONS.WITHOUT_READBACK]);

  const { startedAtMs, sourceAtMs: endedAtMs } = played;
  // What nobody could confirm any more says nothing about the sound.
  if (!(endedAtMs < offer.expiresMs)) reasons.push(SOUND_REASONS.EXPIRED);
  if (isWithdrawn({ recorded, offer, presented, startedAtMs }))
    reasons.push(SOUND_REASONS.WITHDRAWN);

  const step = steps.find((one) => one.source_utterance_ref === part.turnId);
  return verdict(reasons, {
    test_recording: {
      actor_or_layer: step.actor_or_layer,
      modality: step.modality,
      turn_id: part.turnId,
      role: part.role,
      clip_sha256: played.clipSha256,
    },
    readback: {
      playbackIdHash: offer.playbackIdHash,
      startedAtMs: heard.startedAtMs,
      endedAtMs: heard.sourceAtMs,
      expiresMs: offer.expiresMs,
    },
    sound: { startedAtMs, endedAtMs },
    // How long the call was watched after the sound had ended.
    watchedForMs: Math.max(...recorded.map(({ atMs }) => atMs)) - endedAtMs,
  });
}
