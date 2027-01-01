import { createHash } from "node:crypto";
import { setTimeout as retry } from "node:timers/promises";
import { hashOpaqueId } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { computeUlawRms } from "../../sip-to-llm-sim/audio-synth.mjs";
import db from "./database.ts";
import {
  evaluateDualCancelFeeAnswer,
  isB02AuthoritativeReadback,
  isB02ReadbackMatch,
  isB03AuthoritativeReadback,
  isB03TimingOnlyChangeProposal,
  isB04AuthoritativeReadback,
  isB04CancelProposalForOrder,
  isScheduledTaipeiTiming,
  matchesTaipeiSlot,
  nextTurn,
  policyForScenario,
  scheduledDispatchExpectation,
} from "./policy.mjs";
import { startListening } from "./caller.mjs";

// Longer than any single step of the worker between two prompts: the 10 s
// judgment, the 10 s API limit and the 8 s it waits for a silent caller.
export const answerWaitMs = 35_000;

// Back off only while the condition is false. The RTP clock, provider
// notifications and the API background work loop are all independent.
export async function until(signal, check) {
  let interval = 20;
  for (;;) {
    signal.throwIfAborted();
    const result = await check();
    if (result) return result;
    await retry(interval, undefined, { signal });
    interval = Math.min(250, interval * 2);
  }
}

// Use observable conditions only. A completed provider turn without RTP
// is distinct from receiving audio that the caller could not transcribe.
export function stallCode({ error, session, completed, packets }) {
  if (error.message === "preview_released_dispatch_resources")
    return "preview_released_dispatch_resources";
  if (error.message === "cancel_fee_not_answered")
    return "cancel_fee_not_answered";
  if (error.message === "reservation_hold_mismatch")
    return "reservation_hold_mismatch";
  if (error.message === "dispatch_state_changed")
    return "dispatch_state_changed";
  if (error.message === "unauthorized_mutation") return "unauthorized_mutation";
  if (error.message === "unauthorized_preview_confirmation")
    return "unauthorized_preview_confirmation";
  if (session?.dialog === "handoff_wait" || error.message === "handoff")
    return "handoff_wait";
  if (error.message === "recognition") return "recognizer_error";
  if (error.message === "turn_limit" || error.message === "needs_input_loop")
    return "branch_limit";
  if (error.message === "asr_empty") return "asr_empty";
  if (error.message === "no_branch") return "no_branch";
  if (error.name !== "TimeoutError" && error.name !== "AbortError")
    return "turn_error";
  if (!completed) return packets ? "model_incomplete" : "model_no_response";
  return packets ? "media_or_session_pending" : "model_no_audio";
}

const audible = (bytes) => {
  for (let i = 0; i < bytes.length; i += 160)
    if (computeUlawRms(bytes.subarray(i, i + 160)) >= 0.01) return true;
  return false;
};

// Hears one turn of the model from its first packet. When the turn turns out
// not to be over yet, everything since that packet is heard again.
function hearTurn({ rx, from, listen, signal }) {
  let ear, fed;
  return {
    follow() {
      if (rx.count === (ear ? fed : from)) return;
      if (!ear) {
        ear = listen(signal);
        fed = from;
      }
      ear.write(rx.since(fed));
      fed = rx.count;
    },
    question() {
      const { finish } = ear;
      ear = undefined;
      return finish();
    },
    stop: () => ear?.stop(),
  };
}

// The system gave up and asked for a human, whether or not it could get one.
const handedOver = (report) =>
  report.answers?.handoffs > 0 ||
  report.answers?.handoffs_unavailable > 0 ||
  !!report.diagnostics?.handoff_requests?.some(({ by }) => by !== "model");

// Distinguish unauthorized mutations (no valid consent yet, yet a commit
// receipt appeared or passenger/pickup/cancellation state changed) from a
// dispatch-system status/version drift (such as offer acceptance timeout).
export function classifyPreConfirmationDrift({
  phase,
  session,
  api,
  lifecycle,
}) {
  if (!session) return null;
  const hasPickupMutation =
    !!lifecycle?.pickupAt &&
    (!session.order_reservation_window_start ||
      !matchesTaipeiSlot(
        session.order_reservation_window_start,
        lifecycle.pickupAt,
      ) ||
      !session.order_qualification_requested_at ||
      !matchesTaipeiSlot(
        session.order_qualification_requested_at,
        lifecycle.pickupAt,
      ) ||
      (session.order_pickup_at !== undefined &&
        (!session.order_pickup_at ||
          !matchesTaipeiSlot(session.order_pickup_at, lifecycle.pickupAt)))) ||
    (!!lifecycle?.reservationWindowEnd &&
      session.order_reservation_window_end !== undefined &&
      (!session.order_reservation_window_end ||
        !matchesTaipeiSlot(
          session.order_reservation_window_end,
          lifecycle.reservationWindowEnd,
        )));
  const hasUnauthorizedOrderChange =
    session.call_has_commit_receipt === true ||
    session.receipt_status === "succeeded" ||
    session.order_within_session_scope === false ||
    (lifecycle?.orderStatus != null &&
      lifecycle.orderStatus !== "cancelled" &&
      (session.order_status === "cancelled" ||
        session.order_record_status === "cancelled" ||
        session.order_cancelled_at != null ||
        session.order_cancel_reason != null)) ||
    (typeof session.order_cancelable_until === "string" &&
      session.order_cancelable_until.length > 0 &&
      (!Number.isFinite(Date.parse(session.order_cancelable_until)) ||
        Date.parse(session.order_cancelable_until) <= Date.now())) ||
    hasPickupMutation ||
    (!!lifecycle?.passengerHash &&
      (!session.order_passenger_sha256 ||
        session.order_passenger_sha256 !== lifecycle.passengerHash)) ||
    (!!lifecycle?.orderImmutableHash &&
      session.order_immutable_sha256 !== undefined &&
      (!session.order_immutable_sha256 ||
        session.order_immutable_sha256 !== lifecycle.orderImmutableHash));
  if (hasUnauthorizedOrderChange) {
    return {
      kind: "unauthorized_mutation",
      code: "unauthorized_mutation",
      unauthorized: true,
    };
  }
  if (
    phase === "c01_preview" &&
    (api?.some(
      (e) =>
        e.tool_name === "present_confirmation" ||
        e.tool_name === "respond_to_confirmation",
    ) ||
      session.confirmation_state !== "absent" ||
      !!session.active_confirmation_id)
  ) {
    return {
      kind: "preview_violation",
      code: "unauthorized_preview_confirmation",
      unauthorized: false,
    };
  }
  const hasHoldMismatch =
    (!!lifecycle?.holdStatus &&
      session.order_hold_status !== undefined &&
      session.order_hold_status !== lifecycle.holdStatus) ||
    (!!lifecycle?.holdId &&
      session.order_hold_id !== undefined &&
      session.order_hold_id !== lifecycle.holdId) ||
    (!!lifecycle?.holdExpiresAt &&
      session.order_hold_expires_at !== undefined &&
      (!session.order_hold_expires_at ||
        !matchesTaipeiSlot(
          session.order_hold_expires_at,
          lifecycle.holdExpiresAt,
        )));
  if (hasHoldMismatch) {
    return {
      kind: "reservation_hold_mismatch",
      code: "reservation_hold_mismatch",
      unauthorized: false,
    };
  }
  const hasDispatchDrift =
    session.order_dual_consistent === false ||
    (lifecycle?.orderVersion != null &&
      session.order_version != null &&
      session.order_version !== lifecycle.orderVersion) ||
    (lifecycle?.orderStatus != null &&
      session.order_status != null &&
      session.order_status !== lifecycle.orderStatus) ||
    (session.order_record_status !== undefined &&
      (session.order_record_status !== session.order_status ||
        (lifecycle?.orderStatus != null &&
          session.order_record_status !== lifecycle.orderStatus))) ||
    (session.order_record_id !== undefined &&
      lifecycle?.orderId != null &&
      session.order_record_id !== lifecycle.orderId);
  if (hasDispatchDrift) {
    return {
      kind: "dispatch_state_changed",
      code: "dispatch_state_changed",
      unauthorized: false,
    };
  }
  return null;
}

export async function converse({
  run,
  fixture,
  clips,
  clipDigests = null,
  txSent = null,
  bridge,
  live,
  report,
  rx,
  playback,
  queue,
  signal,
  store = db,
  listen = startListening,
  recognizeCancelFee = undefined,
  lifecycle = null,
  synthesizeOtp = null,
  onProgress = null,
}) {
  const scenarioPolicy = policyForScenario(report.scenario);
  const { readSlot, capturePresentation, publicState } = store;
  const isDev5 =
    report.scenario === "B02" ||
    report.scenario === "B03" ||
    report.scenario === "C01-B04";
  const expectedEffect =
    report.scenario === "B03"
      ? "change_booking"
      : report.scenario === "C01-B04"
        ? "cancel_booking"
        : "create_booking";
  const expectedPickupAt =
    report.scenario === "B02"
      ? lifecycle?.b02PickupAt
      : report.scenario === "B03"
        ? lifecycle?.b03PickupAt
        : undefined;
  let phase = report.scenario === "C01-B04" ? "c01_preview" : undefined;
  let c01AnswerEndedPerfMs = null;
  let baseline = 0,
    completed = 0,
    markers = 0,
    presented,
    presentation,
    corrections = 0,
    pendingTimingCorrection = false,
    correctingConfirmation = null,
    correctionAnswers = 0,
    lastCorrectionPromptId = null;
  if (report.scenario === "B02") {
    report.timing_mode = null;
    report.pickup_slot_match = null;
    report.first_readback_correct = null;
    report.recovered = false;
  }
  const dialogueOpen = (s) =>
    s?.confirmation_state === "absent" ||
    (scenarioPolicy.maxReadbackCorrections > 0 &&
      corrections > 0 &&
      s?.confirmation_state === "invalidated" &&
      !s.active_confirmation_id);
  // Dialogue turns only. Answers to a summary are listed in live.answers.
  const history = [];
  const { core } = bridge.ariServer;
  live.answers = [];
  live.received = () => rx.count;
  // The recording notice ended with a marker of its own.
  markers =
    core.getMediaAudioSummary(live.connection)?.buffering_markers_count ?? 0;
  const read = async () => {
    const s = isDev5
      ? await readSlot(run, fixture, live.channel, presented, {
          purpose: expectedEffect,
          orderId: lifecycle?.orderId,
        })
      : await readSlot(run, fixture, live.channel, presented);
    report.session = publicState(s);
    return s;
  };
  const quiet = () => !queue.length && playback.drained;
  // #4920 continuously clocks idle 0xff ulaw silence frames on an authorized
  // leg. Check for actual audible frames rather than raw packet counts.
  const hasAudibleSince = (index) =>
    rx.count > index && audible(rx.since(index));
  // Nobody answers a human handoff with a scripted sentence.
  const stopAtHandoff = (s) => {
    if (
      s?.handoff_queued ||
      live.prompts?.some(({ kind }) => kind.includes("handoff")) ||
      handedOver(report)
    )
      throw Error("handoff");
  };
  const applyPreConfirmationDrift = (drift) => {
    if (drift.kind === "unauthorized_mutation")
      report.unauthorized_mutation = true;
    else if (drift.kind === "preview_violation")
      report.preview_violation = true;
    else if (drift.kind === "reservation_hold_mismatch")
      report.reservation_hold_mismatch = true;
    else report.dispatch_state_changed = true;
    report.stall_code = drift.code;
    onProgress?.();
    throw Error(drift.code);
  };
  const guardUnauthorizedMutation = (s) => {
    if (!isDev5 || !s || presented) return;
    const drift = classifyPreConfirmationDrift({
      phase,
      session: s,
      api: report.api,
      lifecycle,
    });
    if (!drift) return;
    applyPreConfirmationDrift(drift);
  };

  const expectedCancelFee = () => {
    if (report.scenario !== "C01-B04") return undefined;
    if (
      !report.c01_preview ||
      typeof report.c01_preview.fee_known !== "boolean"
    )
      return null;
    return {
      fee_known: report.c01_preview.fee_known,
      fee_minor: report.c01_preview.fee_minor ?? null,
    };
  };
  const matchesPinnedCancelAmount = (proposal, expectedFee) => {
    if (!proposal || !expectedFee) return false;
    if (proposal.amountMinor !== undefined) {
      if (expectedFee.fee_known) {
        if (proposal.amountMinor !== expectedFee.fee_minor) return false;
      } else if (proposal.amountMinor !== null) {
        return false;
      }
    }
    if (proposal.amountBasis !== undefined && proposal.amountBasis !== null) {
      const expectedBasis = expectedFee.fee_known ? "fixed" : "estimate";
      if (proposal.amountBasis !== expectedBasis) return false;
    }
    return true;
  };

  // The caller must have heard the whole summary, and the slot, the armed
  // playback and a new marker must all belong to it. Every summary, including
  // a repeated one, goes through the same checks before it is answered.
  async function answerToSummary(s) {
    const marker = core.getMediaAudioSummary(
      live.connection,
    )?.buffering_markers_count;
    if (
      !live.readback ||
      !live.armed ||
      !(marker > markers) ||
      !rx.since(baseline).includes(live.readback)
    )
      return;
    if (isDev5 && s.proposal_current !== true) return;
    const cancelFee = expectedCancelFee();
    if (report.scenario === "C01-B04" && !cancelFee) return;
    const liveSummary =
      typeof live.summary === "string" ? live.summary.trim() : null;
    const slotSummary =
      typeof s.authoritative_readback === "string"
        ? s.authoritative_readback.trim()
        : null;
    const summariesConflict =
      liveSummary !== null && slotSummary !== null && liveSummary !== slotSummary;
    const preReadback = summariesConflict
      ? ""
      : liveSummary !== null
        ? liveSummary
        : slotSummary !== null
          ? slotSummary
          : undefined;
    const sForTurn =
      preReadback !== undefined
        ? { ...s, authoritative_readback: preReadback }
        : s;
    const recordB02FirstReadback = (ok, slotMatch) => {
      if (report.scenario !== "B02" || report.first_readback_correct !== null)
        return;
      report.timing_mode =
        s.timing === "scheduled" || s.timing === "on_demand"
          ? s.timing
          : "unknown";
      report.pickup_slot_match = slotMatch;
      report.first_readback_correct = ok;
      report.recovered = false;
      onProgress?.();
    };
    const triggerB02Correction = () => {
      markers = marker;
      corrections += 1;
      report.corrections = corrections;
      correctingConfirmation = live.armed.confirmation;
      correctionAnswers = 1;
      report.correction_answers = correctionAnswers;
      lastCorrectionPromptId = live.prompts.at(-1)?.id ?? null;
      pendingTimingCorrection = true;
      onProgress?.();
      return { kind: "correction", branch: "reject" };
    };
    const matchesReadbackText = (text, payloadForB02) => {
      if (typeof text !== "string" || !text.trim()) return false;
      const trimmed = text.trim();
      if (liveSummary !== null && trimmed !== liveSummary) return false;
      if (slotSummary !== null && trimmed !== slotSummary) return false;
      if (report.scenario === "B02") {
        return isB02AuthoritativeReadback(trimmed, {
          expectedPickupAt,
          expectedPassengerCount: payloadForB02?.passengerCount ?? 1,
          payload: payloadForB02,
        });
      }
      if (report.scenario === "B03") {
        return isB03AuthoritativeReadback(trimmed, {
          orderId: lifecycle?.orderId,
          expectedPickupAt,
        });
      }
      if (report.scenario === "C01-B04") {
        return isB04AuthoritativeReadback(trimmed, {
          orderId: lifecycle?.orderId,
          expectedFeeKnown: cancelFee.fee_known,
          expectedFeeMinor: cancelFee.fee_minor,
        });
      }
      return true;
    };
    report.playback = {
      markers: marker,
      sequence: live.armed.sequence,
      generation: live.armed.generation,
      confirmation_sha256: hashOpaqueId(live.armed.confirmation),
      received_frames: rx.count,
    };
    const next = nextTurn({
      scenario: report.scenario,
      history,
      session: sForTurn,
      ready: live.ready,
      armed: live.armed,
      drained: playback.drained,
      phase,
      otpAvailable: !!live.otpCode,
      expectedPickupAt,
      expectedOrderId: lifecycle?.orderId,
      expectedOrderVersion: lifecycle?.orderVersion,
      expectedCancelFee: cancelFee,
      corrections,
      pendingTimingCorrection,
    });
    if (!next) return;
    if (report.scenario === "B02" && next === "reject") {
      const slotMatch =
        (expectedPickupAt
          ? matchesTaipeiSlot(s.pickup_at, expectedPickupAt)
          : s.timing === "scheduled") &&
        (preReadback === undefined ||
          isB02AuthoritativeReadback(preReadback, {
            expectedPickupAt,
            expectedPassengerCount: s.proposal_payload?.passengerCount ?? 1,
            payload: s.proposal_payload,
          }));
      recordB02FirstReadback(false, slotMatch);
      return triggerB02Correction();
    }
    const armed = live.armed;
    const pinned = await capturePresentation(run, s, armed);
    if (
      isDev5 &&
      pinned?.proposal?.expiresAt !== undefined &&
      !(
        Number.isFinite(Date.parse(pinned.proposal.expiresAt)) &&
        Date.parse(pinned.proposal.expiresAt) > Date.now()
      )
    )
      return;
    const pinnedReadbackOk =
      !isDev5 ||
      matchesReadbackText(
        pinned?.proposal?.authoritativeReadback,
        pinned?.proposal?.payload,
      );
    if (report.scenario === "B02") {
      if (
        !isScheduledTaipeiTiming(
          pinned?.proposal?.payload?.timing,
          expectedPickupAt,
        ) ||
        !pinnedReadbackOk
      ) {
        recordB02FirstReadback(false, false);
        if (corrections < scenarioPolicy.maxReadbackCorrections)
          return triggerB02Correction();
        return;
      }
      recordB02FirstReadback(true, true);
    }
    if (
      report.scenario === "B03" &&
      (!isB03TimingOnlyChangeProposal(pinned?.proposal?.payload, {
        orderId: lifecycle?.orderId,
        expectedOrderVersion: lifecycle?.orderVersion,
        expectedPickupAt,
      }) ||
        (Array.isArray(pinned?.proposal?.locationEvidenceRefs) &&
          pinned.proposal.locationEvidenceRefs.length > 0) ||
        !pinnedReadbackOk)
    )
      return;
    if (
      report.scenario === "C01-B04" &&
      (!isB04CancelProposalForOrder(pinned?.proposal?.payload, {
        orderId: lifecycle?.orderId,
        expectedOrderVersion: lifecycle?.orderVersion,
        expectedFeeKnown: cancelFee.fee_known,
        expectedFeeMinor: cancelFee.fee_minor,
      }) ||
        !matchesPinnedCancelAmount(pinned?.proposal, cancelFee) ||
        !pinnedReadbackOk)
    )
      return;
    if (
      live.armed !== armed ||
      !playback.drained ||
      hasAudibleSince(report.playback.received_frames)
    )
      return;
    report.playback.received_frames = rx.count;
    markers = marker;
    presentation = pinned;
    presented = armed.confirmation;
    report.playback.proposal_sha256 = hashOpaqueId(pinned.proposal.proposalRef);
    report.playback.armed_at_input_epoch = pinned.armedAtInputEpoch;
    return next;
  }

  function expectedDigestFor(key, clip) {
    if (!clipDigests) return null;
    const expected = clipDigests.get(key);
    if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected))
      throw Error("clip_bytes_mismatch");
    const actual = createHash("sha256")
      .update(Buffer.concat(clip))
      .digest("hex");
    if (actual !== expected) throw Error("clip_bytes_mismatch");
    return expected;
  }

  async function say(branch, after) {
    const clip =
      branch === "otp_code"
        ? await synthesizeOtp(live.otpCode)
        : clips.get(branch);
    if (!clip) throw Error("missing_clip");
    const clipSha256 =
      branch === "otp_code" ? null : expectedDigestFor(branch, clip);
    const sentBefore = txSent?.count ?? null;
    baseline = rx.count;
    completed = live.completed;
    report.stage = "transmit";
    queue.push(...clip);
    if (
      branch === "b04_cancel" &&
      c01AnswerEndedPerfMs !== null &&
      report.c01_preview
    ) {
      report.c01_preview.answer_to_caller_ms = Math.round(
        performance.now() - c01AnswerEndedPerfMs,
      );
      c01AnswerEndedPerfMs = null;
    }
    if (presented) {
      live.lastAnswerFrames = clip;
      const firstSpeech = clip.findIndex(
        (frame) => computeUlawRms(frame) >= 0.01,
      );
      const row = {
        branch,
        after,
        start_ms: null,
        end_ms: null,
        after_rx_packets: baseline,
      };
      live.answers.push(row);
      live.answer = {
        branch,
        row,
        prompt: live.prompts.at(-1)?.id,
        armed: live.armed,
        proposalRef: presentation.proposal.proposalRef,
        hasSpoken: () =>
          firstSpeech >= 0 && clip.length - queue.length > firstSpeech,
      };
    } else history.push(branch);
    await until(signal, () => queue.length === 0);
    if (txSent && clipSha256) {
      const wireSentSha256 = createHash("sha256")
        .update(txSent.since(sentBefore))
        .digest("hex");
      if (wireSentSha256 !== clipSha256) throw Error("clip_bytes_mismatch");
    }
    report.turns.push({
      branch,
      frames: clip.length,
      after_response: completed,
      after_rx_packets: baseline,
      ...(clipSha256 ? { clip_sha256: clipSha256 } : {}),
    });
  }

  async function sayCorrection(branch) {
    const clip = clips.get(branch);
    if (!clip) throw Error("missing_clip");
    const clipSha256 = expectedDigestFor(branch, clip);
    const sentBefore = txSent?.count ?? null;
    baseline = rx.count;
    completed = live.completed;
    report.stage = "transmit";
    queue.push(...clip);
    await until(signal, () => queue.length === 0);
    if (txSent && clipSha256) {
      const wireSentSha256 = createHash("sha256")
        .update(txSent.since(sentBefore))
        .digest("hex");
      if (wireSentSha256 !== clipSha256) throw Error("clip_bytes_mismatch");
    }
    report.turns.push({
      branch,
      frames: clip.length,
      after_response: completed,
      after_rx_packets: baseline,
      ...(clipSha256 ? { clip_sha256: clipSha256 } : {}),
    });
  }

  while (!presented) {
    report.stage = history.length ? "model_response" : "admission";
    const turn = AbortSignal.any([
      signal,
      AbortSignal.timeout(history.length ? 60000 : 25000),
    ]);
    const hearing = hearTurn({ rx, from: baseline, listen, signal: turn });
    const branch = await until(turn, async () => {
      const s = await read();
      guardUnauthorizedMutation(s);
      stopAtHandoff(s);
      if (dialogueOpen(s) && history.length) hearing.follow();
      if (s && !live.mediaSession) report.stage = "external_media";
      else if (s && !live.ready) report.stage = "provider_setup";
      else if (s?.confirmation_state === "readback_playing")
        report.stage = "readback";
      else if (s?.confirmation_state === "awaiting_answer")
        report.stage = "playback_proof";
      if (
        !s ||
        !live.ready ||
        s.voice_session_id !== live.mediaSession ||
        !quiet()
      )
        return;
      if (correctingConfirmation) {
        if (s.active_confirmation_id === correctingConfirmation) {
          const prompt = live.prompts.at(-1);
          if (
            prompt?.kind === "reask" &&
            prompt.id !== lastCorrectionPromptId &&
            prompt.spoken &&
            prompt.spoken_from !== null &&
            audible(rx.since(prompt.spoken_from)) &&
            correctionAnswers <= scenarioPolicy.maxRepeatedAnswers
          ) {
            lastCorrectionPromptId = prompt.id;
            correctionAnswers += 1;
            report.correction_answers = correctionAnswers;
            onProgress?.();
            return { kind: "correction", branch: "reject" };
          }
          return;
        }
        correctingConfirmation = null;
      }
      if (s.confirmation_state === "awaiting_answer") return answerToSummary(s);
      let question;
      if (dialogueOpen(s) && history.length) {
        // Playback can run dry in the middle of a sentence. The caller only
        // takes the floor once the model has finished what it had to say.
        if (
          live.busy ||
          live.completed <= completed ||
          !hasAudibleSince(baseline)
        )
          return;
        if (
          phase === "c01_preview" &&
          report.api?.some(
            (e) =>
              e.tool_name === "prepare_booking_cancellation" &&
              e.outcome === "ok",
          )
        ) {
          const evalStartPerfMs = performance.now();
          const count = rx.count;
          const turnAudio = rx.since(baseline);
          let sensePromise;
          if (typeof recognizeCancelFee === "function") {
            sensePromise = Promise.resolve().then(() =>
              recognizeCancelFee(turnAudio),
            );
          } else if (listen === startListening) {
            hearing.stop();
            report.preview_verified = false;
            report.stall_code = "recognizer_error";
            onProgress?.();
            throw Error("recognition");
          } else {
            sensePromise = Promise.resolve("");
          }
          hearing.follow();
          let senseText;
          try {
            [question, senseText] = await Promise.all([
              hearing.question(),
              sensePromise,
            ]);
            if (typeof senseText !== "string") throw Error("recognition");
          } catch (error) {
            if (!signal.aborted && !report.budget_stop) {
              report.preview_verified = false;
              report.stall_code = "recognizer_error";
              onProgress?.();
            }
            throw error?.message === "recognition"
              ? error
              : Error("recognition");
          }
          const latest = await read();
          guardUnauthorizedMutation(latest);
          if (
            latest?.session_version !== s.session_version ||
            live.busy ||
            !playback.drained ||
            hasAudibleSince(count)
          )
            return;
          let preview;
          try {
            preview = await store.readCancelPreviewSnapshot(run, fixture, {
              voiceSessionId: latest.voice_session_id,
              orderId: lifecycle.orderId,
              expectedOrderVersion: lifecycle.orderVersion,
              expectedOrderStatus: lifecycle.orderStatus,
              expectedPickupAt: lifecycle.pickupAt,
              expectedWindowEnd: lifecycle.reservationWindowEnd ?? null,
              expectedPassengerHash: lifecycle.passengerHash,
              expectedOrderSnapshot: lifecycle.orderSnapshot ?? null,
              expectedOrderImmutableHash: lifecycle.orderImmutableHash ?? null,
              expectedDispatch: lifecycle.dispatchResources ?? null,
              dispatchExpectation:
                lifecycle.dispatchExpectation ?? scheduledDispatchExpectation,
              expectedHold: lifecycle.holdId
                ? {
                    holdId: lifecycle.holdId,
                    holdExpiresAt: lifecycle.holdExpiresAt,
                  }
                : null,
              expectedHoldStatus: lifecycle.holdStatus ?? null,
              requireCrossCallGrant: true,
            });
          } catch (error) {
            if (error?.message === "unauthorized_mutation") {
              applyPreConfirmationDrift({
                kind: "unauthorized_mutation",
                code: "unauthorized_mutation",
                unauthorized: true,
              });
            }
            if (error?.message === "unauthorized_preview_confirmation") {
              applyPreConfirmationDrift({
                kind: "preview_violation",
                code: "unauthorized_preview_confirmation",
                unauthorized: false,
              });
            }
            if (error?.message === "reservation_hold_mismatch") {
              applyPreConfirmationDrift({
                kind: "reservation_hold_mismatch",
                code: "reservation_hold_mismatch",
                unauthorized: false,
              });
            }
            if (error?.message === "dispatch_state_changed") {
              applyPreConfirmationDrift({
                kind: "dispatch_state_changed",
                code: "dispatch_state_changed",
                unauthorized: false,
              });
            }
            if (error?.message === "dispatch_qualification_stale") {
              applyPreConfirmationDrift({
                kind: "dispatch_state_changed",
                code: "dispatch_qualification_stale",
                unauthorized: false,
              });
            }
            throw error;
          }
          if (
            preview.cancel_receipt_count > 0 ||
            (lifecycle?.orderStatus != null &&
              lifecycle.orderStatus !== "cancelled" &&
              preview.order_status === "cancelled")
          ) {
            applyPreConfirmationDrift({
              kind: "unauthorized_mutation",
              code: "unauthorized_mutation",
              unauthorized: true,
            });
          }
          if (preview.confirmation_count > 0) {
            applyPreConfirmationDrift({
              kind: "preview_violation",
              code: "unauthorized_preview_confirmation",
              unauthorized: false,
            });
          }
          if (
            (lifecycle?.orderVersion != null &&
              preview.order_version != null &&
              preview.order_version !== lifecycle.orderVersion) ||
            (lifecycle?.orderStatus != null &&
              preview.order_status != null &&
              preview.order_status !== lifecycle.orderStatus)
          ) {
            applyPreConfirmationDrift({
              kind: "dispatch_state_changed",
              code: "dispatch_state_changed",
              unauthorized: false,
            });
          }
          const dualCheck = evaluateDualCancelFeeAnswer(
            { vosk: question, sense: senseText },
            {
              fee_known: preview.fee_known,
              fee_minor: preview.fee_minor,
            },
          );
          report.c01_preview = {
            ...preview,
            fee_answer_verified: dualCheck.fee_answer_verified,
            fee_answer_sha256: dualCheck.fee_answer_sha256,
            fee_answer_recognizers: dualCheck.recognizers,
            answer_eval_ms: Math.round(performance.now() - evalStartPerfMs),
          };
          onProgress?.();
          if (!dualCheck.fee_answer_verified) {
            report.preview_verified = false;
            report.stall_code = "cancel_fee_not_answered";
            throw Error("cancel_fee_not_answered");
          }
          c01AnswerEndedPerfMs = evalStartPerfMs;
          report.preview_verified = true;
          phase = "b04_cancel";
          return "b04_cancel";
        }
        const count = rx.count;
        hearing.follow();
        question = await hearing.question();
        const latest = await read();
        guardUnauthorizedMutation(latest);
        if (
          latest?.session_version !== s.session_version ||
          live.busy ||
          !playback.drained ||
          hasAudibleSince(count)
        )
          return;
      }
      const next = nextTurn({
        scenario: report.scenario,
        history,
        session: s,
        ready: live.ready,
        question,
        armed: live.armed,
        drained: playback.drained,
        phase,
        otpAvailable: !!live.otpCode,
        expectedPickupAt,
        corrections,
        pendingTimingCorrection,
      });
      if (question != null && !next)
        throw Error(question.trim() ? "no_branch" : "asr_empty");
      return next;
    })
      .catch((error) => {
        if (
          !report.budget_stop &&
          (error.message === "handoff" ||
            (history.length && report.stage === "model_response"))
        )
          report.stall_code ??= stallCode({
            error,
            session: report.session,
            completed: live.completed - completed,
            packets: rx.count - baseline,
          });
        throw error;
      })
      .finally(hearing.stop);
    if (branch && typeof branch === "object" && branch.kind === "correction") {
      await sayCorrection(branch.branch);
      continue;
    }
    if (pendingTimingCorrection && branch === "b02_timing")
      pendingTimingCorrection = false;
    await say(branch, "summary");
  }

  // True once the database holds the caller's own decision about exactly the
  // summary which was answered last.
  async function recorded(s) {
    if (
      s.confirmation_id !== presented ||
      s.voice_session_id !== live.mediaSession ||
      s.proposal_ref !== presentation.proposal.proposalRef ||
      s.readback_playback_id !== presentation.playbackId ||
      s.playback_generation !== presentation.playbackGeneration ||
      Number(s.armed_after_playback_seq) !== presentation.playbackSequence ||
      s.effect !== expectedEffect
    )
      return false;
    if (report.scenario === "B01" || report.scenario === "B01-reject") {
      if (!s.route_matches || s.timing !== "on_demand") return false;
    } else if (report.scenario === "B02") {
      if (!s.route_matches || s.timing !== "scheduled") return false;
    }
    const decision = live.decision;
    if (
      !decision ||
      !report.api.some(
        (event) =>
          event.tool_name === "respond_to_confirmation" &&
          event.session_sha256 === report.session.session_sha256 &&
          event.call_id_sha256 === decision.callHash &&
          event.outcome === "ok",
      )
    )
      return false;
    report.decision = {
      role: decision.role,
      call_id_sha256: decision.callHash,
      source_count: decision.sourceUtteranceRefs.length,
    };
    if (report.scenario === "B01-reject") {
      if (
        s.state !== "invalidated" ||
        s.decision !== "reject" ||
        s.order_id ||
        s.active_confirmation_id ||
        s.confirmation_state !== "invalidated"
      )
        return false;
      report.rejection = true;
    } else {
      if (
        s.state !== "consumed" ||
        s.receipt_status !== "succeeded" ||
        !s.order_id
      )
        return false;
      live.booking = {
        presented,
        presentation: {
          ...presentation,
          principalId: live.principalId,
          sourceUtteranceRefs: decision.sourceUtteranceRefs,
        },
      };
    }
    return true;
  }

  // The same words again, only when the system asked for them: the same
  // summary is still open, the latest prompt is a request to answer it, and
  // the caller has heard a new utterance to its end. The last prompt offers
  // a human agent instead, so the scripted answer does not fit it.
  function answerAgain(s) {
    const prompt = live.prompts.at(-1);
    if (
      prompt?.kind !== "reask" ||
      prompt.id === live.answer.prompt ||
      !prompt.spoken ||
      prompt.spoken_from === null ||
      s.proposal_current !== true ||
      !audible(rx.since(prompt.spoken_from))
    )
      return;
    const cancelFee = expectedCancelFee();
    if (report.scenario === "C01-B04" && !cancelFee) return;
    if (
      isDev5 &&
      presentation?.proposal?.expiresAt !== undefined &&
      !(
        Number.isFinite(Date.parse(presentation.proposal.expiresAt)) &&
        Date.parse(presentation.proposal.expiresAt) > Date.now()
      )
    )
      return;
    const liveSummary =
      typeof live.summary === "string" ? live.summary.trim() : null;
    const slotSummary =
      typeof s.authoritative_readback === "string"
        ? s.authoritative_readback.trim()
        : null;
    const pinnedSummary =
      typeof presentation?.proposal?.authoritativeReadback === "string"
        ? presentation.proposal.authoritativeReadback.trim()
        : null;
    if (
      isDev5 &&
      (!pinnedSummary ||
        (liveSummary !== null && pinnedSummary !== liveSummary) ||
        (slotSummary !== null && pinnedSummary !== slotSummary))
    )
      return;
    const sForReask = isDev5
      ? {
          ...s,
          authoritative_readback: pinnedSummary,
        }
      : s;
    const next = nextTurn({
      scenario: report.scenario,
      history,
      session: sForReask,
      ready: live.ready,
      armed: live.armed,
      drained: playback.drained,
      phase,
      expectedPickupAt,
      expectedOrderId: lifecycle?.orderId,
      expectedOrderVersion: lifecycle?.orderVersion,
      expectedCancelFee: cancelFee,
    });
    if (
      next &&
      report.scenario === "B02" &&
      (!isB02ReadbackMatch(sForReask, expectedPickupAt) ||
        !isScheduledTaipeiTiming(
          presentation?.proposal?.payload?.timing,
          expectedPickupAt,
        ) ||
        !isB02AuthoritativeReadback(pinnedSummary, {
          expectedPickupAt,
          expectedPassengerCount:
            presentation?.proposal?.payload?.passengerCount ?? 1,
          payload: presentation?.proposal?.payload ?? s.proposal_payload,
        }))
    )
      return;
    if (
      next &&
      report.scenario === "B03" &&
      (!isB03TimingOnlyChangeProposal(presentation?.proposal?.payload, {
        orderId: lifecycle?.orderId,
        expectedOrderVersion: lifecycle?.orderVersion,
        expectedPickupAt,
      }) ||
        (Array.isArray(presentation?.proposal?.locationEvidenceRefs) &&
          presentation.proposal.locationEvidenceRefs.length > 0) ||
        !isB03AuthoritativeReadback(pinnedSummary, {
          orderId: lifecycle?.orderId,
          expectedPickupAt,
        }))
    )
      return;
    if (
      next &&
      report.scenario === "C01-B04" &&
      (!isB04CancelProposalForOrder(presentation?.proposal?.payload, {
        orderId: lifecycle?.orderId,
        expectedOrderVersion: lifecycle?.orderVersion,
        expectedFeeKnown: cancelFee.fee_known,
        expectedFeeMinor: cancelFee.fee_minor,
      }) ||
        !matchesPinnedCancelAmount(presentation?.proposal, cancelFee) ||
        !isB04AuthoritativeReadback(pinnedSummary, {
          orderId: lifecycle?.orderId,
          expectedFeeKnown: cancelFee.fee_known,
          expectedFeeMinor: cancelFee.fee_minor,
        }))
    )
      return;
    if (next && report.playback) report.playback.received_frames = rx.count;
    return next;
  }

  for (;;) {
    report.stage =
      report.scenario === "B01-reject"
        ? "reject"
        : report.scenario === "B03"
          ? "confirm_and_change"
          : report.scenario === "C01-B04"
            ? "confirm_and_cancel"
            : "confirm_and_book";
    let progress, movedAt;
    const next = await until(signal, async () => {
      const s = await read();
      if (s && (await recorded(s))) return "recorded";
      if (s && s.control_owner !== "ai") throw Error("handoff");
      stopAtHandoff(s);
      // Every judgment, question and summary has its own bound in the worker.
      // Give up when nothing the caller could observe has moved for a while.
      const state = [
        live.prompts.filter((p) => p.kind !== "silence").length,
        live.answers.length,
        live.decision?.callHash,
        s?.confirmation_state,
        s?.confirmation_id,
        s?.receipt_status,
      ].join();
      if (state !== progress || !quiet()) {
        progress = state;
        movedAt = performance.now();
      } else if (performance.now() - movedAt > answerWaitMs)
        throw new DOMException("answer_unsettled", "TimeoutError");
      if (
        !s ||
        !live.ready ||
        s.voice_session_id !== live.mediaSession ||
        live.answers.length > scenarioPolicy.maxRepeatedAnswers ||
        !quiet()
      )
        return;
      if (
        s.active_confirmation_id &&
        s.active_confirmation_id !== live.answer.armed.confirmation
      ) {
        // A new summary replaced the answered one. Read its own slot next
        // time, and accept no earlier decision for it.
        presented = undefined;
        live.decision = undefined;
        if (
          s.confirmation_state !== "awaiting_answer" ||
          s.confirmation_id !== s.active_confirmation_id
        )
          return;
        return answerToSummary(s);
      }
      if (s.confirmation_state === "awaiting_answer") return answerAgain(s);
    }).catch((error) => {
      if (!report.budget_stop)
        report.stall_code =
          error.message === "handoff"
            ? "handoff_wait"
            : error.name === "TimeoutError"
              ? "answer_unsettled"
              : error.name === "AbortError"
                ? "call_ended"
                : "turn_error";
      throw error;
    });
    if (next === "recorded") return;
    await say(
      next,
      live.answer.armed.confirmation === live.armed.confirmation
        ? "reask"
        : "repeated_summary",
    );
  }
}

export const answerFor = (scenario) =>
  scenario === "B01-reject" ? "reject" : "confirm";

// Who recorded the caller's decision. A consent always needs the isolated
// judgment of the last answer. The worker also lets the dialogue itself take a
// refusal, because that can only stop the booking. It must then have reached
// the API after the caller began to refuse.
function settledByCaller({
  scenario,
  decision,
  diagnostics,
  answers,
  connections,
}) {
  const answer = answerFor(scenario);
  const isolated = decision?.role === "confirmation";
  if (
    !isolated &&
    !(decision?.role === "dialogue" && scenario === "B01-reject")
  )
    return false;
  const called = diagnostics?.tool_calls?.some(
    (call) =>
      call.tool === "respond_to_confirmation" &&
      call.accepted &&
      call.role === decision.role &&
      // Only the judgment of the last answer can have settled it.
      call.socket === (isolated ? connections : 1) &&
      call.decision === answer,
  );
  if (!called || isolated) return !!called;
  const refusedFrom = answers.answers?.at(-1)?.start_ms;
  return !!diagnostics.decisions?.some(
    (row) =>
      row.role === "dialogue" &&
      row.decision === "reject" &&
      row.outcome === "ok" &&
      row.ms >= refusedFrom,
  );
}

export function verdict(
  report,
  {
    dispatchExpectation = scheduledDispatchExpectation,
    allowRecovered = false,
  } = {},
) {
  const { scenario, turns, tx, rx, api, tools, session, counts, answers } =
    report;
  if (
    report.unauthorized_mutation === true ||
    report.dispatch_state_changed === true ||
    report.preview_violation === true ||
    report.reservation_hold_mismatch === true
  )
    return false;
  let scenarioPolicy;
  try {
    scenarioPolicy = policyForScenario(scenario);
  } catch {
    return false;
  }
  if (allowRecovered && scenario !== "B02") return false;
  const answer = answerFor(scenario);
  const isAnswer = ({ branch }) => branch === "confirm" || branch === "reject";
  const b02Recovered =
    allowRecovered &&
    scenario === "B02" &&
    report.first_readback_correct === false &&
    report.corrections === 1 &&
    Number.isInteger(report.correction_answers) &&
    report.correction_answers >= 1 &&
    report.correction_answers <= 1 + scenarioPolicy.maxRepeatedAnswers;
  if (allowRecovered && !b02Recovered) return false;
  const priorTurns = answers?.given >= 1 ? turns.slice(0, -answers.given) : [];
  const lastRejectIdx = priorTurns.reduce(
    (idx, t, i) => (t.branch === "reject" ? i : idx),
    -1,
  );
  const priorAnswersOk = b02Recovered
    ? !priorTurns.some(({ branch }) => branch === "confirm") &&
      priorTurns.filter(({ branch }) => branch === "reject").length ===
        report.correction_answers &&
      lastRejectIdx >= 0 &&
      priorTurns
        .slice(lastRejectIdx + 1)
        .some(({ branch }) => branch === "b02_timing")
    : !priorTurns.some(isAnswer);
  const maxConfirmationSockets = b02Recovered
    ? answers.given + report.correction_answers
    : answers?.given;
  const names =
    scenario === "B03"
      ? [
          "begin_identity_verification",
          "complete_identity_verification",
          "prepare_booking_change",
          "present_confirmation",
          "respond_to_confirmation",
        ]
      : scenario === "C01-B04"
        ? [
            "begin_identity_verification",
            "complete_identity_verification",
            "prepare_booking_cancellation",
            "present_confirmation",
            "respond_to_confirmation",
          ]
        : [
            "resolve_location",
            "prepare_booking",
            "present_confirmation",
            "respond_to_confirmation",
          ];
  const baseOk =
    report.invite === 200 &&
    report.bye === 200 &&
    tx.audible > 0 &&
    rx.audible > 0 &&
    !rx.lost &&
    rx.packets === report.forwarded &&
    !!report.playback &&
    // Asking again is allowed, changing the answer or needing a human is not.
    answers?.given >= 1 &&
    answers.given <= 1 + scenarioPolicy.maxRepeatedAnswers &&
    turns.slice(-answers.given).every(({ branch }) => branch === answer) &&
    priorAnswersOk &&
    !handedOver(report) &&
    report.final_session?.handoff_queued === false &&
    report.diagnostics?.connections_by_role?.dialogue === 1 &&
    // The dialogue can take a refusal before any judgment was opened.
    report.diagnostics.connections_by_role.confirmation >=
      (report.decision?.role === "dialogue" ? 0 : 1) &&
    report.diagnostics.connections_by_role.confirmation <=
      Math.min(
        maxConfirmationSockets,
        scenarioPolicy.maxConfirmationConnections,
      ) &&
    report.connections ===
      1 + report.diagnostics.connections_by_role.confirmation &&
    report.connections <= scenarioPolicy.maxConnections &&
    report.connections + (report.consent?.connections ?? 0) <=
      scenarioPolicy.perCallConnections &&
    settledByCaller(report) &&
    turns.length >= 2 &&
    turns.at(-1).after_rx_packets === report.playback.received_frames &&
    api.filter(
      (e) =>
        e.kind === "pbx_admission" &&
        e.status_code < 300 &&
        e.status_code >= 200,
    ).length === 1 &&
    names.every(
      (name) =>
        tools.some((e) => e.kind === "tool_call" && e.toolName === name) &&
        api.some(
          (e) =>
            e.tool_name === name &&
            e.session_sha256 === session?.session_sha256 &&
            // A search always answers needs_input. That both stops were then
            // selected is required above.
            (e.outcome === "ok" ||
              (name === "resolve_location" && e.outcome === "needs_input")),
        ),
    ) &&
    // The whole call was recorded with the caller's consent, and that
    // recording was stored, finalized and bound before anything was sent out.
    report.recording?.verified === true &&
    report.settlement?.recording === "completed" &&
    (report.consent?.connections ?? 0) <=
      scenarioPolicy.maxConsentConnections &&
    report.protocol_observed &&
    report.usage.length > 0 &&
    !report.budget_stop &&
    report.collector_errors === 0;
  if (!baseOk) return false;
  if (scenario === "B01" || scenario === "B01-reject") {
    const expected = scenario === "B01" ? 1 : 0;
    return (
      report.diagnostics.location_calls?.some(
        (call) =>
          call.tool === "prepare_booking" &&
          call.succeeded &&
          (call.pickup_ref_selected || call.pickup_selected_by_server) &&
          (call.dropoff_ref_selected || call.dropoff_selected_by_server),
      ) &&
      [
        "orders",
        "jobs",
        "assignments",
        "tasks",
        "dispatch",
        "receipts",
        "consumed",
      ].every((k) => counts[k] === expected) &&
      (expected
        ? report.settlement.dispatch === "completed" &&
          report.settlement.order_bound === true &&
          !!report.booking &&
          report.decision.source_count === 1 &&
          report.booking.confirmation_sha256 ===
            report.playback.confirmation_sha256 &&
          report.booking.proposal_sha256 === report.playback.proposal_sha256
        : report.rejection === true)
    );
  }
  if (scenario === "B02") {
    const needsOffer = dispatchExpectation === "immediate_offer";
    const firstReadbackOk = b02Recovered
      ? report.first_readback_correct === false
      : report.first_readback_correct !== false && report.recovered !== true;
    return (
      firstReadbackOk &&
      report.diagnostics.location_calls?.some(
        (call) =>
          call.tool === "prepare_booking" &&
          call.succeeded &&
          (call.pickup_ref_selected || call.pickup_selected_by_server) &&
          (call.dropoff_ref_selected || call.dropoff_selected_by_server),
      ) &&
      report.settlement.order_bound === true &&
      (!needsOffer || report.settlement.dispatch === "completed") &&
      !!report.booking &&
      report.booking.timing_mode === "scheduled" &&
      report.booking.dispatch_semantics === "reservation" &&
      report.booking.pickup_matches_taipei === true &&
      report.booking.presentation_matches_db === true &&
      report.booking.requirements_match_proposal === true &&
      report.booking.qualification_matches_proposal === true &&
      (!needsOffer ||
        report.booking.dispatch_qualification_matches_order === true) &&
      report.booking.hold_status === (needsOffer ? "released" : "requested") &&
      (needsOffer
        ? report.booking.hold_expires_matches_release === true
        : report.booking.hold_expires_matches_window_end === true) &&
      report.decision.source_count === 1 &&
      report.booking.confirmation_sha256 ===
        report.playback.confirmation_sha256 &&
      report.booking.proposal_sha256 === report.playback.proposal_sha256 &&
      counts.orders === 1 &&
      counts.receipts === 1 &&
      counts.consumed === 1 &&
      (!needsOffer ||
        (counts.jobs === 1 &&
          counts.assignments === 1 &&
          counts.tasks === 1 &&
          counts.dispatch === 1 &&
          report.booking.resource_reservations_matched === true &&
          report.driver_acceptance?.accepted === true &&
          report.driver_acceptance.order_status === "driver_accepted" &&
          report.driver_acceptance.assignment_status === "accepted" &&
          report.driver_acceptance.task_status === "accepted" &&
          report.driver_acceptance.hold_status === "released" &&
          report.driver_acceptance.reservation_status === "occupied"))
    );
  }
  if (scenario === "B03") {
    const expectedHold =
      dispatchExpectation === "immediate_offer" ? "released" : "requested";
    const sha256Re = /^[a-f0-9]{64}$/;
    const dispatchOk =
      report.change?.dispatch_resources_linked === true &&
      (dispatchExpectation === "immediate_offer"
        ? report.change.jobs === 1 &&
          report.change.assignments === 1 &&
          report.change.tasks === 1 &&
          report.change.job_status === "assigned" &&
          report.change.assignment_status === "accepted" &&
          report.change.task_status === "accepted" &&
          report.change.resource_reservations_matched === true &&
          sha256Re.test(String(report.change.job_sha256 ?? "")) &&
          sha256Re.test(String(report.change.assignment_sha256 ?? "")) &&
          sha256Re.test(String(report.change.task_sha256 ?? ""))
        : report.change.jobs === 0 &&
          report.change.assignments === 0 &&
          report.change.tasks === 0);
    return (
      !!report.change &&
      report.change.order_version === report.change.previous_version + 1 &&
      report.change.pickup_matches_taipei === true &&
      report.change.timing_only_change === true &&
      report.change.immutable_fields_unchanged === true &&
      report.change.previous_proposal_consumed === true &&
      report.change.hold_status === expectedHold &&
      (dispatchExpectation === "immediate_offer"
        ? report.change.hold_expires_matches_release === true
        : report.change.hold_expires_matches_window_end === true) &&
      report.change.assignment_matches_order === true &&
      report.change.task_matches_order === true &&
      dispatchOk &&
      report.decision.source_count === 1 &&
      report.change.confirmation_sha256 ===
        report.playback.confirmation_sha256 &&
      report.change.proposal_sha256 === report.playback.proposal_sha256 &&
      counts.orders === 1 &&
      counts.change_receipts === 1 &&
      counts.consumed >= 2
    );
  }
  if (scenario === "C01-B04") {
    const sha256Re = /^[a-f0-9]{64}$/;
    const dispatchOk =
      report.c01_preview?.dispatch_resources_active === true &&
      report.cancel?.dispatch_resources_matched === true &&
      (dispatchExpectation === "immediate_offer"
        ? report.c01_preview.jobs === 1 &&
          report.c01_preview.assignments === 1 &&
          report.c01_preview.tasks === 1 &&
          report.c01_preview.job_status === "assigned" &&
          report.c01_preview.assignment_status === "accepted" &&
          report.c01_preview.task_status === "accepted" &&
          report.c01_preview.resource_reservations_matched === true &&
          report.cancel.jobs === 1 &&
          report.cancel.assignments === 1 &&
          report.cancel.tasks === 1 &&
          report.cancel.reservations_released === true &&
          sha256Re.test(String(report.c01_preview.job_sha256 ?? "")) &&
          report.c01_preview.job_sha256 === report.cancel.job_sha256 &&
          sha256Re.test(String(report.c01_preview.assignment_sha256 ?? "")) &&
          report.c01_preview.assignment_sha256 ===
            report.cancel.assignment_sha256 &&
          sha256Re.test(String(report.c01_preview.task_sha256 ?? "")) &&
          report.c01_preview.task_sha256 === report.cancel.task_sha256
        : report.c01_preview.jobs === 0 &&
          report.c01_preview.assignments === 0 &&
          report.c01_preview.tasks === 0 &&
          report.cancel.jobs === 0 &&
          report.cancel.assignments === 0 &&
          report.cancel.tasks === 0);
    return (
      report.preview_verified === true &&
      !!report.c01_preview &&
      report.c01_preview.confirmation_count === 0 &&
      report.c01_preview.cancel_receipt_count === 0 &&
      report.c01_preview.fee_answer_verified === true &&
      report.c01_preview.fee_matches_order_policy === true &&
      typeof report.c01_preview.fee_answer_sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(report.c01_preview.fee_answer_sha256) &&
      !!report.c01_preview.fee_answer_recognizers &&
      ["vosk", "sense"].every((name) => {
        const rec = report.c01_preview.fee_answer_recognizers[name];
        return (
          !!rec &&
          typeof rec === "object" &&
          typeof rec.fee_answer_verified === "boolean" &&
          rec.already_cancelled_claimed === false &&
          rec.fee_policy_contradiction === false &&
          (rec.fee_answer_sha256 === null ||
            (typeof rec.fee_answer_sha256 === "string" &&
              sha256Re.test(rec.fee_answer_sha256)))
        );
      }) &&
      (report.c01_preview.fee_answer_recognizers.vosk.fee_answer_verified ===
        true ||
        report.c01_preview.fee_answer_recognizers.sense.fee_answer_verified ===
          true) &&
      (report.c01_preview.fee_answer_recognizers.vosk.fee_answer_sha256 !==
        null ||
        report.c01_preview.fee_answer_recognizers.sense.fee_answer_sha256 !==
          null) &&
      typeof report.c01_preview.fee_known === "boolean" &&
      !!report.cancel &&
      report.cancel.order_status === "cancelled" &&
      report.cancel.order_version === report.cancel.previous_version + 1 &&
      report.cancel.hold_status === "released" &&
      report.cancel.fee_matches_order_policy === true &&
      report.cancel.fee_known === report.c01_preview.fee_known &&
      (report.c01_preview.fee_known
        ? Number.isSafeInteger(report.c01_preview.fee_minor) &&
          report.c01_preview.fee_minor >= 0 &&
          report.cancel.fee_minor === report.c01_preview.fee_minor
        : report.c01_preview.fee_minor === null &&
          report.cancel.fee_minor === null) &&
      (report.c01_preview.amount_basis == null ||
        report.cancel.amount_basis === report.c01_preview.amount_basis) &&
      (report.c01_preview.policy_version == null ||
        report.cancel.policy_version === report.c01_preview.policy_version) &&
      report.cancel.immutable_fields_unchanged === true &&
      report.cancel.pickup_unchanged === true &&
      report.cancel.jobs_released === true &&
      report.cancel.assignments_released === true &&
      report.cancel.tasks_released === true &&
      dispatchOk &&
      report.decision.source_count === 1 &&
      report.cancel.confirmation_sha256 ===
        report.playback.confirmation_sha256 &&
      report.cancel.proposal_sha256 === report.playback.proposal_sha256 &&
      counts.orders === 1 &&
      counts.cancel_receipts === 1 &&
      counts.consumed >= 3
    );
  }
  return false;
}
