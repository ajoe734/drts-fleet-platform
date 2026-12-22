import { setTimeout as retry } from "node:timers/promises";
import { hashOpaqueId } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { computeUlawRms } from "../../sip-to-llm-sim/audio-synth.mjs";
import db from "./database.ts";
const { readSlot, capturePresentation, offered, publicState } = db;
import { nextTurn } from "./policy.mjs";
import { recognize } from "./caller.mjs";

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
  if (session?.dialog === "handoff_wait") return "handoff_wait";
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

export async function converse({
  run,
  fixture,
  clips,
  bridge,
  live,
  report,
  rx,
  playback,
  queue,
  signal,
}) {
  let baseline = 0,
    completed = 0,
    presented,
    presentation;
  const history = [];
  const { core } = bridge.ariServer;
  const read = async () => {
    const s = await readSlot(run, fixture, live.channel, presented);
    report.session = publicState(s);
    return s;
  };
  while (true) {
    report.stage = history.length ? "model_response" : "admission";
    const turn = AbortSignal.any([
      signal,
      AbortSignal.timeout(history.length ? 60000 : 25000),
    ]);
    const branch = await until(turn, async () => {
      const s = await read();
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
        queue.length ||
        !playback.drained
      )
        return;
      let question;
      if (s.confirmation_state === "absent" && history.length) {
        if (live.completed <= completed || rx.count <= baseline) return;
        const count = rx.count;
        question = await recognize(rx.since(baseline), turn);
        if (
          (await read())?.session_version !== s.session_version ||
          !playback.drained ||
          rx.count !== count
        )
          return;
      }
      if (s.confirmation_state === "awaiting_answer") {
        const marker = core.getMediaAudioSummary(
          live.connection,
        )?.buffering_markers_count;
        if (
          !live.readback ||
          !live.armed ||
          !marker ||
          !rx.since(baseline).includes(live.readback)
        )
          return;
        report.playback = {
          markers: marker,
          sequence: live.armed.sequence,
          generation: live.armed.generation,
          confirmation_sha256: hashOpaqueId(live.armed.confirmation),
          received_frames: rx.count,
        };
      }
      const next = nextTurn({
        scenario: report.scenario,
        history,
        session: s,
        ready: live.ready,
        question,
        armed: live.armed,
        drained: playback.drained,
      });
      if (question != null && !next)
        throw Error(question.trim() ? "no_branch" : "asr_empty");
      if (next === "confirm" || next === "reject") {
        const armed = live.armed;
        const pinned = await capturePresentation(run, s, armed);
        if (
          live.armed !== armed ||
          !playback.drained ||
          rx.count !== report.playback.received_frames
        )
          return;
        presentation = pinned;
        presented = armed.confirmation;
        report.playback.proposal_sha256 = hashOpaqueId(
          pinned.proposal.proposalRef,
        );
        report.playback.armed_at_input_epoch = pinned.armedAtInputEpoch;
      }
      return next;
    }).catch((error) => {
      if (
        history.length &&
        report.stage === "model_response" &&
        !report.budget_stop
      )
        report.stall_code = stallCode({
          error,
          session: report.session,
          completed: live.completed - completed,
          packets: rx.count - baseline,
        });
      throw error;
    });
    const clip = clips.get(branch);
    baseline = rx.count;
    completed = live.completed;
    report.stage = "transmit";
    queue.push(...clip);
    if (presented) {
      const firstSpeech = clip.findIndex(
        (frame) => computeUlawRms(frame) >= 0.01,
      );
      live.answer = {
        branch,
        armed: live.armed,
        proposalRef: presentation.proposal.proposalRef,
        hasSpoken: () =>
          firstSpeech >= 0 && clip.length - queue.length > firstSpeech,
      };
    }
    await until(signal, () => queue.length === 0);
    history.push(branch);
    report.turns.push({
      branch,
      frames: clip.length,
      after_response: completed,
      after_rx_packets: baseline,
    });
    if (presented) break;
  }
  report.stage = report.scenario === "B01" ? "confirm_and_dispatch" : "reject";
  await until(
    AbortSignal.any([signal, AbortSignal.timeout(35000)]),
    async () => {
      const s = await read();
      if (
        !s ||
        s.confirmation_id !== presented ||
        s.voice_session_id !== live.mediaSession ||
        s.proposal_ref !== presentation.proposal.proposalRef ||
        s.readback_playback_id !== presentation.playbackId ||
        s.playback_generation !== presentation.playbackGeneration ||
        Number(s.armed_after_playback_seq) !== presentation.playbackSequence ||
        s.effect !== "create_booking" ||
        !s.route_matches ||
        s.timing !== "on_demand"
      )
        return false;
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
      if (report.scenario === "B01") {
        if (
          s.state !== "consumed" ||
          s.receipt_status !== "succeeded" ||
          s.work_status !== "completed"
        )
          return false;
        report.stage = "createdBooking";
        report.booking = await offered(run, fixture, s, {
          ...presentation,
          principalId: live.principalId,
          sourceUtteranceRefs: decision.sourceUtteranceRefs,
        });
      } else {
        if (
          s.state !== "invalidated" ||
          s.decision !== "reject" ||
          s.order_id ||
          s.active_confirmation_id ||
          s.confirmation_state !== "invalidated"
        )
          return false;
        report.rejection = true;
      }
      return true;
    },
  );
}

export function verdict(report) {
  const { scenario, turns, tx, rx, api, tools, session, counts } = report;
  const expected = scenario === "B01" ? 1 : 0;
  const names = [
    "resolve_location",
    "prepare_booking",
    "present_confirmation",
    "respond_to_confirmation",
  ];
  return (
    report.invite === 200 &&
    report.bye === 200 &&
    tx.audible > 0 &&
    rx.audible > 0 &&
    !rx.lost &&
    rx.packets === report.forwarded &&
    !!report.playback &&
    report.connections === 2 &&
    report.diagnostics?.connections_by_role?.dialogue === 1 &&
    report.diagnostics.connections_by_role.confirmation === 1 &&
    report.diagnostics.location_calls?.some(
      (call) =>
        call.tool === "prepare_booking" &&
        call.succeeded &&
        call.pickup_ref_selected &&
        call.dropoff_ref_selected,
    ) &&
    report.decision?.role === "confirmation" &&
    report.diagnostics?.tool_calls?.some(
      (call) =>
        call.tool === "respond_to_confirmation" &&
        call.accepted &&
        call.role === report.decision.role &&
        call.socket === 2 &&
        call.decision === (expected ? "confirm" : "reject"),
    ) &&
    turns.length >= 2 &&
    turns.at(-1).after_rx_packets === report.playback.received_frames &&
    turns.at(-1).branch === (expected ? "confirm" : "reject") &&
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
            e.outcome === "ok",
        ),
    ) &&
    report.protocol_observed &&
    report.usage.length > 0 &&
    !report.budget_stop &&
    report.collector_errors === 0 &&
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
      ? !!report.booking &&
        report.decision.source_count === 1 &&
        report.booking.confirmation_sha256 ===
          report.playback.confirmation_sha256 &&
        report.booking.proposal_sha256 === report.playback.proposal_sha256
      : report.rejection === true)
  );
}
