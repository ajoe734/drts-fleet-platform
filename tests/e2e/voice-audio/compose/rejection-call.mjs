import { isDeepStrictEqual } from "node:util";
import { digestBytes } from "../evidence/format.mjs";
import { canonical, voice } from "../faults/isolated/provider-peer.mjs";
import { REQUIRED_STAGE_IDS } from "./run-harness.mjs";
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";

export const effectNames = Object.freeze([
  "orders",
  "jobs",
  "assignments",
  "tasks",
  "dispatch",
  "receipts",
  "consumed",
]);
const readback = canonical(voice("readback"));
const sha = (x) => typeof x === "string" && /^[0-9a-f]{64}$/u.test(x);
const recognized = (share) =>
  Number.isFinite(share) && share >= 0.6 && share <= 1;
const successful = (status) =>
  Number.isInteger(status) && status >= 200 && status < 300;

function need(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}
function zero(counts) {
  need(
    effectNames.every((k) => counts?.[k] === 0),
    "unexpected_booking",
  );
}

// Called before the UA is allowed to send the refusal. Counting matches alone
// would accept a repeated packet in place of a missing part of the prompt.
export function checkRefusalPlayback(packets) {
  const received = Buffer.concat(packets.map((p) => canonical(p.payload)));
  need(received.equals(readback), "unheard_readback");
}

export function useRefusal(env, candidate) {
  const selected = env?.VOICE_COMPOSE_REJECTION_DIAGNOSTIC;
  if (selected == null || selected === "") return false;
  need(
    selected === "1" &&
      env.VOICE_AUDIO_HOSTED_PG === "1" &&
      !env.VOICE_COMPOSE_FAULT &&
      /^[0-9a-f]{40}$/u.test(candidate) &&
      env.VOICE_ISOLATED_CANDIDATE_SHA === candidate,
    "invalid_refusal_scope",
  );
  return true;
}

// The peer recognizes the caller audio. Giving it both possible answers
// prevents an unexpected affirmation from being interpreted as a rejection.
export function rejectionClip(playbackAssets, files, audioTurns) {
  const [asset, ...rest] = playbackAssets.filter(
    (a) =>
      a.case_id === "VA-C12" &&
      a.turn_id === "utt_c12_01" &&
      a.source_type === "synthetic_tts",
  );
  const id = asset?.turn_id;
  const text = audioTurns.get("VA-C12")?.get(id)?.content_or_event;
  const ulaw = files[asset?.transcoded?.location];
  need(
    asset &&
      rest.length === 0 &&
      typeof text === "string" &&
      text.trim() &&
      ulaw instanceof Uint8Array &&
      ulaw.length &&
      digestBytes(ulaw) === asset.transcoded.sha256,
    "missing_refusal_audio",
  );
  return { id, text, sha256: asset.transcoded.sha256, ulaw };
}

// Re-read the pinned proposal after the carrier leaves. No inference from
// silence, a missing result, a disconnected phone or an empty order table.
export function refusalSnapshot(presented, row, counts) {
  for (const key of [
    "voice_session_id",
    "call_id",
    "confirmation_id",
    "proposal_ref",
    "proposal_id",
    "intent_id",
    "operation_ref",
    "readback_playback_id",
  ]) {
    need(
      typeof presented?.[key] === "string" &&
        presented[key].trim() &&
        presented[key] === row?.[key],
      "cross_run",
    );
  }
  need(
    presented.state === "awaiting_answer" &&
      Number.isSafeInteger(presented.playback_generation) &&
      row.playback_generation === presented.playback_generation &&
      presented.armed_after_playback_seq != null &&
      row.armed_after_playback_seq === presented.armed_after_playback_seq &&
      row.state === "invalidated" &&
      row.decision === "reject" &&
      row.active_confirmation_id === null &&
      row.order_id === null &&
      row.receipt_status === null &&
      row.job_id === null &&
      row.work_status === null,
    "invalid_rejection",
  );
  zero(counts);
  return {
    session: digestBytes(row.voice_session_id),
    call: digestBytes(row.call_id),
    confirmation: digestBytes(row.confirmation_id),
    proposal: digestBytes(row.proposal_ref),
    playback: digestBytes(row.readback_playback_id),
    generation: row.playback_generation,
    sequence: row.armed_after_playback_seq,
    decision: row.decision,
    state: row.state,
    effects: { ...counts },
  };
}

export function verifyRejection({
  candidate,
  refusalSha256,
  positive,
  control,
  run,
  booking,
  dispatch,
}) {
  need(
    positive?.candidateSha === candidate &&
      control?.candidateSha === candidate &&
      positive.booking?.decision === "confirm" &&
      positive.booking.answer === "utt_b01_02" &&
      run?.candidateSha === candidate &&
      run.profile === "media_only_deterministic" &&
      run.exitCode === 2 &&
      run.status === "blocked" &&
      run.firstFailure === null &&
      run.livePasses === 0 &&
      run.liveAuthorized === false &&
      positive.runId &&
      control.runId &&
      control.runId !== positive.runId &&
      run.runId &&
      run.runId !== positive?.runId &&
      run.runId !== control?.runId &&
      run.smokePlanSha256 === positive?.smokePlanSha256 &&
      sha(run.smokePlanSha256) &&
      isDeepStrictEqual(
        run.stages,
        REQUIRED_STAGE_IDS.map((id) => ({ id, status: "acquired" })),
      ) &&
      isDeepStrictEqual(
        run.cleanup,
        REQUIRED_STAGE_IDS.toReversed().map((id) => ({
          id,
          status: "released",
        })),
      ),
    "invalid_refusal_run",
  );
  need(
    run.results.failed?.length === 0 &&
      run.results.not_run?.length === 0 &&
      isDeepStrictEqual(
        run.results.passed.map((s) => s.id),
        ["sip_basic"],
      ) &&
      isDeepStrictEqual(
        run.results.blocked,
        SMOKE_STEP_IDS.slice(1).map((id, index) => ({
          id,
          reason:
            ["booking_rejected", "missing_booking_receipt"][index] ??
            "live_not_authorized",
        })),
      ),
    "wrong_refusal_steps",
  );
  const witness = booking?.rejected;
  need(
    witness?.state === "invalidated" &&
      witness.decision === "reject" &&
      booking.decision === "reject" &&
      successful(booking.apiStatus) &&
      booking.decisionStatus === "rejected" &&
      recognized(booking.recognizedShare) &&
      booking.booking === "blocked" &&
      dispatch?.call === booking.call &&
      dispatch.session === booking.session &&
      dispatch?.result?.reason === "missing_booking_receipt" &&
      dispatch.result.status === "blocked" &&
      dispatch.offer === undefined &&
      dispatch.effects === undefined &&
      booking.receipt === null &&
      booking.command === undefined &&
      booking.order === undefined &&
      booking.work === undefined &&
      booking.answer === "utt_c12_01" &&
      booking.receivedFrames === readback.length / 160 &&
      booking.uaToPbx?.lostPackets === 0 &&
      booking.pbxToUa?.lostPackets === 0 &&
      isDeepStrictEqual(witness, dispatch.rejected),
    "invalid_rejection",
  );
  // Check the final peer log as well, including events during hangup.
  const notes = booking.notes.filter(
    (n) =>
      n.type === "judged" ||
      n.prompt === "readback" ||
      n.prompt === "booked" ||
      n.tool === "respond_to_confirmation",
  );
  need(
    isDeepStrictEqual(notes, [
      { type: "spoke", prompt: "readback" },
      { type: "judged", clip: booking.answer },
      { type: "called", tool: "respond_to_confirmation" },
      { type: "result", tool: "respond_to_confirmation", outcome: "ok" },
    ]),
    "wrong_refusal_turn",
  );
  for (const k of ["proposal", "confirmation", "session", "call", "playback"])
    need(sha(witness[k]), "missing_refusal_reference");
  need(
    witness.proposal === booking.proposal &&
      witness.call === booking.apiCall &&
      witness.session === booking.session &&
      witness.confirmation === booking.confirmation,
    "cross_run",
  );
  for (const k of [
    "call",
    "apiCall",
    "providerCall",
    "providerResponse",
    "database",
    "session",
    "confirmation",
    "proposal",
    "pcap",
  ]) {
    need(
      sha(booking[k]) &&
        sha(positive?.booking?.[k]) &&
        positive.booking[k] !== booking[k],
      "reused_positive",
    );
  }
  need(
    booking.clips?.length === 2 &&
      booking.clips.every(sha) &&
      booking.clips[1] === refusalSha256 &&
      booking.clips[0] === positive.booking.clips?.[0] &&
      sha(positive.booking.clips?.[1]) &&
      booking.clips[1] !== positive.booking.clips[1] &&
      booking.clips[0] !== booking.clips[1],
    "wrong_refusal_clip",
  );
  for (const counts of [
    booking.before,
    booking.afterAnswer,
    booking.effects,
    witness.effects,
    dispatch.rejected.effects,
  ])
    zero(counts);
  return true;
}

// Only an affirmative decision carries a Worker confirmationUtterance. A refusal
// is never a substitute for it. Verify the actual post-readback peer exchange
// and the persisted refusal independently, without minting an attestation.
export async function checkSpokenRefusal(run, slot, answer, armed) {
  const { exchange, events } = answer.refusal ?? {};
  const context = exchange?.context;
  const response = events?.filter(
    (n) => n.type === "called" && n.call?.name === "respond_to_confirmation",
  );
  const decisions = events?.filter((n) => n.type === "judged");
  const results = events?.filter(
    (n) => n.type === "result" && n.call?.name === "respond_to_confirmation",
  );
  const judged = decisions?.[0],
    called = response?.[0],
    call = called?.call;
  const refs = context?.sourceUtteranceRefs;
  const rejected = (result) =>
    result?.outcome === "ok" &&
    result.data?.decision_status === "rejected" &&
    result.data.proposal_ref === slot.proposal_ref &&
    result.data.confirmation_id === answer.confirmation &&
    result.data.booking_ref === undefined;
  need(
    answer.decision === "reject" &&
      answer.utterance === undefined &&
      answer.principalId &&
      answer.confirmation === armed.confirmation &&
      answer.session === armed.session &&
      slot.state === "invalidated" &&
      slot.decision === "reject" &&
      slot.voice_session_id === answer.session &&
      slot.confirmation_id === answer.confirmation &&
      slot.proposal_ref &&
      slot.playback_generation === armed.generation &&
      Number(slot.armed_after_playback_seq) === armed.sequence,
    "invalid_rejection",
  );
  need(
    decisions?.length === 1 &&
      judged.decision === "reject" &&
      judged.clip === "utt_c12_01" &&
      recognized(judged.heard) &&
      response?.length === 1 &&
      events.indexOf(judged) < events.indexOf(called) &&
      results?.length === 1 &&
      events.indexOf(called) < events.indexOf(results[0]) &&
      results[0].call === call &&
      rejected(results[0].output) &&
      call.args?.decision === "reject" &&
      call.args.proposal_ref === slot.proposal_ref,
    "unheard_refusal",
  );
  need(
    exchange?.name === "respond_to_confirmation" &&
      successful(exchange.statusCode) &&
      exchange.decision === "reject" &&
      rejected(exchange.data) &&
      exchange.session_id === answer.session &&
      context?.voiceSessionId === answer.session &&
      context.confirmationUtterance === undefined &&
      context.providerCallId &&
      context.providerResponseId &&
      call.done?.call_id === context.providerCallId &&
      call.done.response_id === context.providerResponseId &&
      Array.isArray(refs) &&
      refs.every((ref) => typeof ref === "string" && ref.trim()) &&
      isDeepStrictEqual(answer.sourceUtteranceRefs, refs),
    "decision_drift",
  );
  const { rows } = await run.database.query(
    `SELECT source_utterance_refs as refs FROM voice.confirmation
    WHERE voice_session_id=$1 AND confirmation_id=$2 AND state='invalidated'
      AND decision='reject' AND confirmation_method='speech_llm'
      AND confirmation_purpose='create_booking' AND readback_playback_id=$3
      AND playback_generation=$4 AND armed_after_playback_seq=$5`,
    [
      answer.session,
      answer.confirmation,
      slot.readback_playback_id,
      armed.generation,
      armed.sequence,
    ],
  );
  need(
    rows.length === 1 && isDeepStrictEqual(rows[0].refs, refs),
    "refusal_not_persisted",
  );
}
