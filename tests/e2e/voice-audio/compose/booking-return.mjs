// One B01 call. Never publish a private input, recognizer transcript or exception.
// See booking-return.md for the observation boundaries and the two clocks.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { inspectWav } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import { readCall } from "../rtp/pbx-capture.mjs";
import { readCapture } from "../asterisk/isolated/capture.mjs";
import {
  computeUlawRms,
  pcm16LeToUlaw,
} from "../sip-to-llm-sim/audio-synth.mjs";
import {
  isNativeProfile,
  judgeConnection,
  judgeMedia,
  workerIdentityProblem,
} from "./native-readonly.mjs";
import { checkBridge } from "./drive-call.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = (value) => sha(JSON.stringify(value));
const terminal = "respond_to_confirmation";
const FRAME = 160;
const nonempty = (s) => typeof s === "string" && !!s.trim();
const time = (n) => Number.isSafeInteger(n) && n >= 0;
const ok = (status) =>
  Number.isInteger(status) && status >= 200 && status < 300;
class Gap extends Error {}
function need(condition, code) {
  if (!condition) throw new Gap(code);
}
function one(rows, code) {
  need(rows.length === 1, code);
  return rows[0];
}
function single(rows, type) {
  return one(
    rows.filter((r) => r.event_type === type),
    "native_turn",
  );
}
const ordered = (...times) =>
  times.every((t, i) => time(t) && (!i || t >= times[i - 1]));
const canonical = (data) =>
  Buffer.from(data.map((b) => (b === 0x7f ? 255 : b)));
const loud = (bytes) => computeUlawRms(bytes) >= 300 / 32768;
const active = (bytes) => {
  for (let i = 0; i < bytes.length; i += FRAME)
    if (loud(bytes.subarray(i, i + FRAME))) return true;
  return false;
};

// The service's C04 reader rechecks the owned order, receipt, proposal and
// consent. Do not infer the original booking/version from a later offer.
async function readState(source, pin, close) {
  const { run, fixture, modules: m } = source;
  const { presentation: p, channel, confirmation, session } = pin;
  const q = p.proposal;
  const s = await m.readSlot(run, fixture, channel, confirmation);
  need(
    s &&
      s.voice_session_id === session &&
      s.call_id === p.callId &&
      s.confirmation_id === confirmation &&
      s.proposal_id === q.proposalId &&
      s.proposal_ref === q.proposalRef &&
      s.operation_ref === q.operationRef &&
      s.intent_id === q.intentId &&
      s.effect === "create_booking" &&
      s.state === "consumed" &&
      s.decision === "confirm" &&
      s.route_matches === true &&
      s.timing === "on_demand" &&
      s.receipt_status === "succeeded" &&
      s.readback_playback_id === p.playbackId &&
      s.playback_generation === p.playbackGeneration &&
      Number(s.armed_after_playback_seq) === p.playbackSequence &&
      nonempty(s.order_id),
    "booking_slot",
  );
  if (!close)
    need(
      s.control_owner === "ai" &&
        s.media_state === "active" &&
        s.handoff_queued === false &&
        s.job_id === null &&
        ["pending", "leased"].includes(s.work_status),
      "speech_state",
    );
  else
    need(
      close.voiceSessionId === session &&
        nonempty(close.pbxCarrierLegId) &&
        time(close.endMs) &&
        close.endMs > 0 &&
        Number.isFinite(Date.parse(close.endedAt)) &&
        nonempty(s.job_id) &&
        s.work_status === "completed",
      "dispatch_closure",
    );
  const snapshot = await m.bindVoiceAudioReadback(run, fixture).createdBooking({
    sessionId: session,
    confirmationId: confirmation,
    intentId: q.intentId,
    proposalRef: q.proposalRef,
    operationRef: q.operationRef,
    orderId: s.order_id,
    presentation: p,
    expectOffer: !!close,
    ...(close && {
      initialDispatchJobId: s.job_id,
      recorderClose: {
        ...close,
        recordingId: digest([session, close.pbxCarrierLegId]),
      },
    }),
  });
  const counts = await m.effects(run);
  const n = close ? 1 : 0;
  need(
    counts.orders === 1 &&
      counts.jobs === n &&
      counts.tasks === n &&
      counts.assignments === n &&
      counts.dispatch === 1 &&
      counts.receipts === 1 &&
      counts.consumed === 1,
    "booking_effects",
  );
  need(
    snapshot.orderId === s.order_id &&
      snapshot.confirmationId === confirmation &&
      snapshot.operationRef === q.operationRef &&
      snapshot.intentId === q.intentId &&
      [snapshot.receiptId, snapshot.dispatchWorkId].every(nonempty) &&
      [snapshot.receiptVersion, snapshot.orderVersion].every(
        (v) => time(v) && v > 0,
      ) &&
      snapshot.orderVersion >= snapshot.receiptVersion &&
      snapshot.dispatchWorkStatus === s.work_status &&
      [snapshot.dispatchJobs, snapshot.offers, snapshot.driverTasks].every(
        (a) => a.length === n,
      ),
    "booking_receipt",
  );
  if (!close)
    need(
      !snapshot.hangup && snapshot.orderStatus === "created",
      "speech_state",
    );
  else {
    const [job] = snapshot.dispatchJobs,
      [offer] = snapshot.offers,
      [task] = snapshot.driverTasks;
    need(
      snapshot.orderStatus === "assigned" &&
        job.id === s.job_id &&
        job.status === "assigned" &&
        nonempty(offer.id) &&
        nonempty(task.id) &&
        offer.jobId === job.id &&
        offer.taskId === task.id &&
        task.assignmentId === offer.id &&
        offer.status === "assigned" &&
        task.status === "pending_acceptance",
      "dispatch_offer",
    );
    const proof = await m.offered(run, fixture, s, p, close);
    need(
      proof.snapshot_sha256 === digest(snapshot) &&
        proof.work === "completed" &&
        proof.assignment === "assigned" &&
        proof.task === "pending_acceptance" &&
        Object.entries({
          proposal: q.proposalRef,
          confirmation,
          receipt: snapshot.receiptId,
          order: s.order_id,
          work: snapshot.dispatchWorkId,
          job: job.id,
          assignment: offer.id,
          task: task.id,
        }).every(([k, v]) => proof[k + "_sha256"] === sha(v)),
      "dispatch_readback",
    );
  }
  return snapshot;
}

function sameBooking(before, after) {
  need(
    [
      "receiptId",
      "receiptVersion",
      "orderId",
      "intentId",
      "operationRef",
      "confirmationId",
      "dispatchWorkId",
      "proposalVersion",
      "draftVersion",
      "qualificationSha256",
      "requirementsSha256",
    ].every((k) => before[k] !== undefined && after[k] === before[k]) &&
      after.orderVersion >= before.orderVersion,
    "foreign_receipt",
  );
}

// A tool_result_sent only proves a send. Match the server's item, the
// response that followed it, and the output deltas of exactly that item.
function nativeAnswer(source, pin, snapshot, api) {
  const { observation: o, approved, buildInstructions, workerBuild } = source;
  const { session, channel, confirmation, presentation: p, candidateSha } = pin;
  need(!workerIdentityProblem(o, workerBuild), "worker_identity");
  const { connection, session: ack } = judgeConnection(
    o,
    approved,
    buildInstructions,
  );
  const { events } = o;
  need(
    approved.provider === "openai_realtime" &&
      ack.tool_names.includes(terminal) &&
      events.at(-1).event_type === "provider_disconnected" &&
      events.at(-1).termination === "close" &&
      events.every(
        (e, i) => time(e.at_ms) && (!i || events[i - 1].at_ms <= e.at_ms),
      ),
    "native_session",
  );
  const args = one(
    events.filter(
      (e) => e.event_type === "arguments_complete" && e.tool_name === terminal,
    ),
    "tool_count",
  );
  const result = one(
    events.filter(
      (e) => e.event_type === "tool_result_sent" && e.tool_name === terminal,
    ),
    "result_count",
  );
  const tail = events.filter((e) => e.sequence > result.sequence);
  const response = single(tail, "response_created");
  const ended = single(tail, "response_done");
  need(
    ack.after_sequence < args.sequence &&
      args.sequence < result.sequence &&
      result.sequence < response.sequence &&
      response.sequence < ended.sequence &&
      !tail.some((e) =>
        ["arguments_complete", "tool_result_sent", "argument_delta"].includes(
          e.event_type,
        ),
      ),
    "native_order",
  );
  const admission = one(api.admissions, "api_admission");
  need(
    api.sha?.sha_mismatch_detected === false &&
      api.sha.last_observed_api_sha === candidateSha &&
      admission.kind === "pbx_admission" &&
      ok(admission.status_code) &&
      admission.provider_call_sha256 === sha(channel) &&
      admission.admitted_session_sha256 === sha(session),
    "api_admission",
  );
  const observed = one(
    api.executions.filter((x) => x.tool_name === terminal),
    "api_execution",
  );
  const ex = one(
    api.exchanges.filter((x) => x.name === terminal),
    "api_exchange",
  );
  const { context: c, data: r } = ex;
  const body = r?.data;
  const u = c?.confirmationUtterance;
  need(
    ex.kind === "tool_execution" &&
      observed.kind === "tool_execution" &&
      ok(ex.statusCode) &&
      observed.status_code === ex.statusCode &&
      observed.session_sha256 === sha(session) &&
      observed.outcome === "ok" &&
      !observed.error_code &&
      observed.generation === 1 &&
      c?.providerConnectionGeneration === 1 &&
      nonempty(c.providerResponseId) &&
      nonempty(c.providerCallId) &&
      ex.session_id === session &&
      c.voiceSessionId === session &&
      c.executionRef === "exec_" + c.providerCallId &&
      ex.decision === "confirm" &&
      u?.confirmationId === confirmation &&
      u.providerCallId === c.providerCallId &&
      u.providerResponseId === c.providerResponseId &&
      u.playbackGeneration === p.playbackGeneration &&
      u.startedAfterPlaybackSeq === p.playbackSequence &&
      nonempty(u.sourceUtteranceRef) &&
      equal(c.sourceUtteranceRefs, [u.sourceUtteranceRef]) &&
      equal(p.sourceUtteranceRefs, c.sourceUtteranceRefs),
    "api_binding",
  );
  const turn = sha(connection + ":" + c.providerResponseId);
  need(
    r?.outcome === "ok" &&
      r.tool === terminal &&
      !r.error_code &&
      r.correlation_ref === c.executionRef &&
      body?.receipt_status === "succeeded" &&
      body.status === snapshot.orderStatus &&
      body.effect === "create_booking" &&
      body.operation_ref === snapshot.operationRef &&
      body.booking_ref === snapshot.orderId &&
      body.task_ref === p.proposal.taskRef &&
      observed.provider_turn_sha256 === sha(c.providerResponseId) &&
      [args, result, observed].every(
        (e) => e.call_id_sha256 === sha(c.providerCallId),
      ) &&
      args.provider_turn_sha256 === turn &&
      result.provider_turn_sha256 === turn &&
      result.output_sha256 === digest(r),
    "api_result",
  );
  return { args, result, response, ended, connection, call: c.providerCallId };
}

// Both streams are private and append-only. The server listener keeps the
// item acknowledgement and all audio events of the continuation. The PBX
// writer keeps actual PCMU sent for it, not the input to a later renderer.
function output({ nativeFrames, playout }, pin, turn) {
  const { result, response, ended, connection } = turn;
  const own = (r) =>
    r.connection_sha256 === connection &&
    r.runId === pin.runId &&
    r.candidateSha === pin.candidateSha;
  need(
    Array.isArray(nativeFrames) &&
      nativeFrames.length >= 4 &&
      nativeFrames.every(own),
    "native_frames",
  );
  const [receipt, ...audio] = nativeFrames;
  const item = receipt.frame?.item;
  need(
    ["conversation.item.created", "conversation.item.done"].includes(
      receipt.frame?.type,
    ) &&
      item?.type === "function_call_output" &&
      item.call_id === turn.call &&
      typeof item.output === "string" &&
      sha(item.output) === result.output_sha256 &&
      ordered(result.at_ms, receipt.at_ms, response.at_ms),
    "unacknowledged_result",
  );
  const final = audio.pop();
  const done = audio.pop();
  const info = done.frame;
  const id = info.response_id;
  const answerHash = sha(connection + ":" + id);
  need(
    nonempty(id) &&
      nonempty(info.item_id) &&
      info.type === "response.output_audio.done" &&
      time(info.content_index) &&
      time(info.output_index) &&
      final.frame?.type === "response.done" &&
      final.frame.response?.status === "completed" &&
      final.frame.response.id === id &&
      nonempty(final.frame.event_id) &&
      sha(final.frame.event_id) === ended.event_id_sha256 &&
      answerHash === response.provider_turn_sha256 &&
      answerHash === ended.provider_turn_sha256 &&
      answerHash !== result.provider_turn_sha256 &&
      new Set(nativeFrames.map((x) => x.frame.event_id)).size ===
        nativeFrames.length &&
      nativeFrames.every((x) => nonempty(x.frame.event_id)) &&
      ordered(
        response.at_ms,
        ...audio.map((x) => x.at_ms),
        done.at_ms,
        final.at_ms,
        ended.at_ms,
      ),
    "incomplete_response",
  );
  const chunks = audio.map(({ frame: f }) => {
    need(
      f.type === "response.output_audio.delta" &&
        f.response_id === id &&
        f.item_id === info.item_id &&
        f.output_index === info.output_index &&
        f.content_index === info.content_index &&
        nonempty(f.delta) &&
        Buffer.from(f.delta, "base64").toString("base64") === f.delta,
      "native_audio",
    );
    return Buffer.from(f.delta, "base64");
  });
  const native = Buffer.concat(chunks);
  need(
    native.length > 0 && Array.isArray(playout) && playout.length > 0,
    "worker_audio",
  );
  const { generation, playbackId } = playout[0];
  need(
    time(generation) &&
      generation >= pin.presentation.playbackGeneration &&
      nonempty(playbackId) &&
      playbackId !== pin.presentation.playbackId &&
      ordered(audio[0].at_ms, ...playout.map((r) => r.at_ms)) &&
      playout.every(
        (r, i) =>
          own(r) &&
          r.callId === pin.callId &&
          r.channel === pin.channel &&
          r.media === pin.media &&
          r.sessionId === pin.session &&
          r.generation === generation &&
          r.playbackId === playbackId &&
          r.responseId === id &&
          r.index === i &&
          r.pcmu instanceof Uint8Array &&
          r.pcmu.length === FRAME,
      ),
    "worker_playout",
  );
  const sent = canonical(Buffer.concat(playout.map((r) => r.pcmu)));
  need(
    sent.length === Math.ceil(native.length / FRAME) * FRAME &&
      sent.subarray(0, native.length).equals(canonical(native)) &&
      sent.subarray(native.length).every((b) => b === 255),
    "worker_drift",
  );
  return {
    sent,
    generation,
    playbackId,
    native: sha(native),
    first: playout[0].at_ms,
    last: playout.at(-1).at_ms,
  };
}

// Reconstruct the same onset/quiet boundaries as ua_caller.py. Only the
// caller's 20ms phase is unknown. Never trim until a partial match passes.
function heardAll(bytes, heard) {
  const pos = bytes.indexOf(heard);
  if (pos < 0) return false;
  const phase = pos % FRAME;
  const aligned = phase
    ? Buffer.concat([
        Buffer.alloc(FRAME - phase, 255),
        bytes,
        Buffer.alloc(phase, 255),
      ])
    : bytes;
  let onset = 0,
    start,
    end;
  for (let i = 0; i < aligned.length; i += FRAME) {
    if (loud(aligned.subarray(i, i + FRAME))) {
      if (++onset === 3 && start === undefined) start = i - 2 * FRAME;
      end = i + FRAME;
    } else onset = 0;
  }
  return start !== undefined && aligned.subarray(start, end).equals(heard);
}

function mediaEvidence(
  source,
  pin,
  turn,
  render,
  bytes,
  frames,
  window,
  control,
) {
  const { callId, channel, media } = pin;
  const call = readCall(bytes);
  const links = checkBridge(source.ari, callId);
  need(
    links.caller === channel &&
      links.media === media &&
      links.bridge === pin.bridge,
    "pbx_binding",
  );
  // The production booking reader validates the RFC4733 sequence window
  // separately from PCMU. readCapture alone is for audio-only controls.
  const reader = source.modules.readBookingCapture;
  need(reader || control, "consent_reader");
  const tracks = (reader ?? readCapture)(bytes);
  if (reader)
    need(
      tracks.event?.digit === "1" &&
        tracks.event.durationMs === 160 &&
        tracks.event.lastUs < turn.args.at_ms * 1000,
      "consent_event",
    );
  const { askedFrames, answerFrames } = judgeMedia({
    call: { ...call, packets: call.packets.filter((p) => p.payloadType === 0) },
    tracks,
    callId,
    askedByMs: turn.args.at_ms,
    answeredFromMs: turn.response.at_ms,
    rms: computeUlawRms,
  });
  const by = (dir) =>
    call.packets.filter((p) => p.direction === dir && p.payloadType === 0);
  const caller = canonical(
    Buffer.concat(
      by("caller")
        .filter((p) => p.atUs < turn.args.at_ms * 1000)
        .map((p) => p.payload),
    ),
  );
  const [dial, answered] = frames;
  need(
    dial?.type === "calling" &&
      dial.callId === callId &&
      answered?.type === "answered" &&
      answered.status === 200 &&
      frames.every(
        (f) =>
          !["malformed", "error"].includes(f.type) &&
          (f.callId === undefined || f.callId === callId),
      ) &&
      frames.at(-1)?.type === "closed" &&
      frames.at(-2)?.type === "ended",
    "ua_call",
  );
  const confirm = pin.confirm;
  const played = one(
    frames.filter((f) => f.type === "played" && f.sha256 === confirm.sha256),
    "caller_clip",
  );
  need(
    confirm.id === "utt_b01_02" &&
      sha(confirm.ulaw) === confirm.sha256 &&
      active(confirm.ulaw) &&
      caller.includes(canonical(confirm.ulaw)),
    "caller_media",
  );
  const speech = frames
    .slice(frames.indexOf(played) + 1)
    .filter((f) =>
      ["played", "speech_started", "speech_ended"].includes(f.type),
    );
  const [start, end] = speech;
  need(
    speech.length === 2 &&
      start?.type === "speech_started" &&
      end?.type === "speech_ended" &&
      time(start.id) &&
      start.id > 0 &&
      end.id === start.id &&
      frames.filter((f) => f.type === "speech_started" && f.id === start.id)
        .length === 1,
    "ua_segment",
  );
  const utc = (f) => f.atMs + window.offset;
  need(
    ordered(
      utc(dial),
      utc(answered),
      utc(played),
      turn.args.at_ms,
      turn.result.at_ms,
      turn.response.at_ms,
      render.first,
      utc(start),
      utc(end),
      window.afterStart,
      window.after,
    ) &&
      turn.args.at_ms <= window.before &&
      window.before <= render.first &&
      window.before <= utc(start) &&
      window.after * 1000 < call.byeUs,
    "speech_window",
  );
  const { wav, heard } = readUtterance(source.directory, start, end);
  const rows = by("callee").filter((p) => p.atUs >= turn.result.at_ms * 1000);
  need(
    rows.length &&
      rows.every(
        (p, i) =>
          p.atUs < call.byeUs &&
          p.payload.length === FRAME &&
          (!i ||
            (((p.sequenceNumber - rows[i - 1].sequenceNumber) & 65535) === 1 &&
              (p.timestamp - rows[i - 1].timestamp) >>> 0 === FRAME)),
      ),
    "response_gap",
  );
  const received = canonical(Buffer.concat(rows.map((p) => p.payload)));
  const at = received.indexOf(render.sent);
  need(
    at >= 0 &&
      !active(received.subarray(0, at)) &&
      !active(received.subarray(at + render.sent.length)),
    "incomplete_playout",
  );
  need(
    rows[Math.floor(at / FRAME)].atUs >= render.first * 1000 &&
      rows[Math.floor(at / FRAME)].atUs <= utc(start) * 1000 &&
      source.playout.every(
        (row, i) => rows[Math.floor(at / FRAME) + i].atUs >= row.at_ms * 1000,
      ) &&
      rows[Math.ceil((at + render.sent.length) / FRAME) - 1].atUs >=
        render.last * 1000 &&
      rows[Math.ceil((at + render.sent.length) / FRAME) - 1].atUs <
        window.afterStart * 1000,
    "response_time",
  );
  need(heardAll(render.sent, heard), "truncated_wav");
  need(!caller.includes(heard), "caller_echo");
  // Exclude a stationary loop (for example, the 800 Hz return tone)
  // even in a diagnostic with an injected favorable recognizer.
  need(!heard.every((b, i) => b === heard[i % FRAME]), "repeated_tone");
  return {
    heard,
    receipt: {
      askedFrames,
      answerFrames,
      pcap_sha256: sha(bytes),
      ua_sha256: sha(wav),
      caller_sha256: sha(tracks.uaToPbx.wav),
      callee_sha256: sha(tracks.pbxToUa.wav),
      native_sha256: render.native,
      sent_sha256: sha(render.sent),
      generation: render.generation,
      playback_sha256: sha(render.playbackId),
    },
  };
}

// Accept only a complete, unambiguous statement of the two facts proven
// by both pre-BYE snapshots. Unknown modifiers, promises, ETA or extra
// clauses cannot be cleared by matching just a positive substring.
function meaning(text) {
  need(nonempty(text), "unclear_audio");
  const normalized = text
    .normalize("NFKC")
    .replace(/[\s，、。,.！!]/gu, "")
    .replace(
      /[订单车机确认为经请辆计]/gu,
      (c) =>
        ({
          订: "訂",
          单: "單",
          车: "車",
          机: "機",
          确: "確",
          认: "認",
          为: "為",
          经: "經",
          请: "請",
          辆: "輛",
          计: "計",
        })[c] ?? c,
    );
  const statement =
    /^(?:您(?:的)?)?(?:訂單|預約)(?:已(?:經)?成立|建立成功|已(?:經)?建立|成功)(?:目前|現在)?(?:正在|正|還在|已開始)(?:為您|幫您)?(?:安排(?:車輛|司機|派車|計程車)|派車|等候司機確認|等待司機確認)(?:請稍等|請稍候)?$/u;
  need(statement.test(normalized), "unproven_statement");
}

async function recognize(heard, signal) {
  const { startListening } =
    await import("../provider/full-booking/caller.mjs");
  const ear = startListening(signal);
  try {
    ear.write(heard);
    return await ear.finish(60000);
  } finally {
    ear.stop();
  }
}

// Close over the readers of ONE call. Only the final method can return
// evidence. A failed/overlapping observation permanently poisons this check.
export function createBookingReturnCheck(source) {
  const {
    runId,
    candidateSha,
    callId,
    channel,
    bridge,
    media,
    session,
    confirmation,
    presentation,
    confirm,
  } = source;
  const pin = structuredClone({
    runId,
    candidateSha,
    callId,
    channel,
    bridge,
    media,
    session,
    confirmation,
    presentation,
    confirm,
  });
  const control = source.simulation !== undefined;
  const absent = () =>
    [
      ["native_worker", source.observation?.worker],
      ["worker_build", source.workerBuild?.program],
      ["provider_scope", source.approved],
      ["provider_events", source.observation?.events?.length],
      ["server_receipt_audio", source.nativeFrames?.length],
      ["worker_writes", source.playout?.length],
      ["ua_events", source.frames?.length],
      ["ari_events", source.ari?.length],
      ["api_reader", typeof source.readApi === "function"],
      ["session_reader", typeof source.modules?.readSlot === "function"],
      [
        "booking_reader",
        typeof source.modules?.bindVoiceAudioReadback === "function",
      ],
      ["offer_reader", typeof source.modules?.offered === "function"],
      ["effect_reader", typeof source.modules?.effects === "function"],
      [
        "booking_pcap_reader",
        control || typeof source.modules?.readBookingCapture === "function",
      ],
    ]
      .filter(([, v]) => !v)
      .map(([key]) => key);
  const now = control ? source.simulation.now : Date.now;
  const offset = control
    ? source.simulation.offset
    : Date.now() - Math.floor(Number(process.hrtime.bigint()) / 1e6);
  const window = { offset };
  const signal = source.signal;
  let phase = 0,
    failure,
    before,
    firstFrames;
  const blocked = (reason) => ({
    status: "blocked",
    reason,
    missing: absent(),
    caseResult: null,
    livePasses: 0,
  });
  async function stage(step, fn) {
    if (failure) return blocked(failure);
    if (phase !== step) return blocked((failure = "return_order"));
    phase = -1;
    try {
      signal?.throwIfAborted();
      const result = await fn();
      signal?.throwIfAborted();
      if (failure) return blocked(failure);
      phase = step + 1;
      return result ?? { status: "observed" };
    } catch (error) {
      failure =
        error instanceof Gap
          ? error.message
          : ["booking_readback", "speech_readback", "return_evidence"][step];
      return blocked(failure);
    }
  }
  return Object.freeze({
    inspectWindow: (pcap) => inspectWindow(source, pin, offset, pcap),
    beforePlayback: () =>
      stage(0, async () => {
        const p = pin.presentation;
        need(
          /^[0-9a-f]{40}$/u.test(candidateSha) &&
            [
              runId,
              callId,
              channel,
              media,
              bridge,
              session,
              confirmation,
              p?.callId,
              p?.playbackId,
              p?.proposal?.proposalRef,
              p?.proposal?.proposalId,
              p?.proposal?.intentId,
              p?.proposal?.operationRef,
              p?.proposal?.taskRef,
            ].every(nonempty) &&
            p.proposal.voiceSessionId === session &&
            time(p.playbackGeneration) &&
            time(p.playbackSequence) &&
            time(offset) &&
            !source.frames.some((f) => f.type === "closed"),
          "missing_pins",
        );
        before = structuredClone(await readState(source, pin));
        window.before = now();
      }),
    afterPlayback: () =>
      stage(1, async () => {
        window.afterStart = now();
        firstFrames = structuredClone(source.frames);
        const after = await readState(source, pin);
        window.after = now();
        sameBooking(before, after);
        need(
          ordered(window.before, window.afterStart, window.after) &&
            before.orderVersion === after.orderVersion &&
            !firstFrames.some((f) => f.type === "closed"),
          "changed_order",
        );
      }),
    finish: ({ pcap, close, offer } = {}) =>
      stage(2, async () => {
        need(close && offer, "dispatch_missing");
        need(!absent().length, "missing_observations");
        need(
          control ||
            isNativeProfile({
              profile: source.profile,
              approvedScope: source.approved,
            }),
          "not_native_profile",
        );
        const after = await readState(source, pin, close);
        sameBooking(before, after);
        need(
          offer.snapshot_sha256 === digest(after) &&
            offer.receipt_sha256 === sha(before.receiptId) &&
            offer.order_sha256 === sha(before.orderId) &&
            offer.work_sha256 === sha(before.dispatchWorkId) &&
            offer.job_sha256 === sha(after.dispatchJobs[0].id) &&
            offer.assignment_sha256 === sha(after.offers[0].id) &&
            offer.task_sha256 === sha(after.driverTasks[0].id),
          "changed_offer",
        );
        const api = await source.readApi();
        need(
          equal(
            firstFrames,
            structuredClone(source.frames.slice(0, firstFrames.length)),
          ) &&
            firstFrames.some((f) => f.type === "speech_ended") &&
            !source.frames
              .slice(firstFrames.length)
              .some((f) =>
                ["speech_started", "speech_ended", "played"].includes(f.type),
              ),
          "ua_changed",
        );
        const turn = nativeAnswer(source, pin, before, api);
        const render = output(source, pin, turn);
        const { heard, receipt } = mediaEvidence(
          source,
          pin,
          turn,
          render,
          pcap,
          source.frames,
          window,
          control,
        );
        let text;
        try {
          text = await (control ? source.simulation.recognize : recognize)(
            heard,
            signal,
          );
        } catch {
          throw new Gap("recognizer_unavailable");
        }
        meaning(text);
        const evidence = {
          ...receipt,
          version: 1,
          candidateSha,
          run_sha256: sha(runId),
          call_sha256: sha(callId),
          session_sha256: sha(session),
          confirmation_sha256: sha(confirmation),
          result_sha256: turn.result.output_sha256,
          operation_sha256: sha(before.operationRef),
          proposal_sha256: sha(pin.presentation.proposal.proposalRef),
          order_sha256: sha(before.orderId),
          orderVersion: before.orderVersion,
          receiptVersion: before.receiptVersion,
          receipt_sha256: sha(before.receiptId),
          dispatch_sha256: digest(after),
          before_ms: window.before,
          after_ms: window.after,
        };
        if (control) return { ...blocked("simulation_only"), evidence };
        return {
          status: "verified",
          statement: "order_created_dispatch_pending",
          caseResult: null,
          livePasses: 0,
          evidence,
        };
      }),
  });
}

function readUtterance(directory, start, end) {
  const path = join(realpathSync(directory), "heard-" + start.id + ".wav");
  need(
    end.audio?.path === path &&
      lstatSync(path).isFile() &&
      realpathSync(path) === path,
    "ua_path",
  );
  const wav = readFileSync(path);
  const { pcm, format } = inspectWav(wav);
  need(
    sha(wav) === end.audio.sha256 &&
      format.channels === 1 &&
      format.sample_rate_hz === 8000 &&
      format.frame_count > 0 &&
      format.frame_count % FRAME === 0 &&
      format.duration_ms === end.audio.duration_ms &&
      format.duration_ms <= end.atMs - start.atMs,
    "ua_wav",
  );
  const heard = canonical(pcm16LeToUlaw(pcm));
  return { wav, heard };
}
// This check has no pass path. It isolates the part measurable with the
// existing UA, PBX and API observer even when native receipt is unavailable.
// No call into this function mutates the formal judge or grants live credit.
async function inspectWindow(source, pin, offset, pcap) {
  const blocked = (reason) => ({
    status: "blocked",
    reason,
    caseResult: null,
    livePasses: 0,
  });
  try {
    const { callId, channel, session, confirmation, candidateSha, confirm } =
      pin;
    need(
      /^[a-f0-9]{40}$/u.test(candidateSha) &&
        [
          callId,
          channel,
          session,
          confirmation,
          pin.media,
          pin.bridge,
          pin.runId,
        ].every(nonempty),
      "window_identity",
    );
    need(Buffer.isBuffer(pcap) && pcap.length > 0, "window_pcap");
    const call = readCall(pcap);
    const links = checkBridge(source.ari, callId);
    need(
      links.caller === channel &&
        links.media === pin.media &&
        links.bridge === pin.bridge,
      "window_bridge",
    );
    const api = await source.readApi();
    const own = sha(session);
    const admission = one(
      api.admissions.filter(
        (x) =>
          x.provider_call_sha256 === sha(channel) ||
          x.admitted_session_sha256 === own,
      ),
      "window_admission",
    );
    need(
      api.sha?.sha_mismatch_detected === false &&
        api.sha.last_observed_api_sha === candidateSha &&
        admission.kind === "pbx_admission" &&
        ok(admission.status_code) &&
        admission.provider_call_sha256 === sha(channel) &&
        admission.admitted_session_sha256 === own,
      "window_admission",
    );
    const ev = one(
      api.executions.filter(
        (x) => x.tool_name === terminal && x.session_sha256 === own,
      ),
      "window_execution",
    );
    const ex = one(
      api.exchanges.filter(
        (x) => x.name === terminal && x.session_id === session,
      ),
      "window_exchange",
    );
    const ctx = ex.context,
      result = ex.data,
      utterance = ctx?.confirmationUtterance;
    need(
      ev.kind === "tool_execution" &&
        ex.kind === ev.kind &&
        ok(ev.status_code) &&
        ex.statusCode === ev.status_code &&
        ev.outcome === "ok" &&
        !ev.error_code &&
        ex.decision === "confirm" &&
        result?.outcome === "ok" &&
        !result.error_code &&
        result.tool === terminal &&
        result.data?.receipt_status === "succeeded" &&
        result.data.effect === "create_booking" &&
        nonempty(result.data.booking_ref) &&
        nonempty(result.data.operation_ref) &&
        ctx?.voiceSessionId === session &&
        nonempty(ctx.providerCallId) &&
        nonempty(ctx.providerResponseId) &&
        ev.generation === 1 &&
        ctx.providerConnectionGeneration === ev.generation &&
        ev.call_id_sha256 === sha(ctx.providerCallId) &&
        ev.provider_turn_sha256 === sha(ctx.providerResponseId) &&
        result.correlation_ref === ctx.executionRef &&
        nonempty(ctx.executionRef) &&
        utterance?.confirmationId === confirmation &&
        utterance.providerCallId === ctx.providerCallId &&
        utterance.providerResponseId === ctx.providerResponseId &&
        time(utterance.playbackGeneration) &&
        time(utterance.startedAfterPlaybackSeq),
      "window_confirmation",
    );
    // The observer stamps performance.now(), while the Python UA uses CLOCK_MONOTONIC.
    // Skip the ambiguous millisecond containing the API observation.
    const origin =
      source.simulation === undefined
        ? performance.timeOrigin
        : source.simulation.timeOrigin;
    need(
      time(ev.atMs) && Number.isFinite(origin) && origin >= 0,
      "window_clock",
    );
    const lower = Math.floor(origin + ev.atMs),
      cut = lower + 2;
    const frames = source.frames;
    need(
      frames[0]?.type === "calling" &&
        frames[0].callId === callId &&
        frames[1]?.type === "answered" &&
        frames[1].status === 200 &&
        frames.at(-1)?.type === "closed" &&
        frames.at(-2)?.type === "ended" &&
        frames.every(
          (f) =>
            !["malformed", "error"].includes(f.type) &&
            (f.callId === undefined || f.callId === callId),
        ),
      "window_ua",
    );
    need(
      confirm?.id === "utt_b01_02" &&
        sha(confirm.ulaw) === confirm.sha256 &&
        active(confirm.ulaw),
      "window_clip",
    );
    const played = one(
      frames.filter((f) => f.type === "played" && f.sha256 === confirm.sha256),
      "window_clip",
    );
    const tail = frames
      .slice(frames.indexOf(played) + 1)
      .filter((f) =>
        ["speech_started", "speech_ended", "played"].includes(f.type),
      );
    const [start, end] = tail;
    need(
      tail.length === 2 &&
        start.type === "speech_started" &&
        end.type === "speech_ended" &&
        time(start.id) &&
        start.id > 0 &&
        start.id === end.id &&
        frames.filter((f) => f.type === "speech_started" && f.id === start.id)
          .length === 1 &&
        [played, start, end].every((f) => time(f.atMs)) &&
        ordered(
          played.atMs + offset,
          lower,
          cut,
          start.atMs + offset,
          end.atMs + offset,
        ) &&
        call.answeredUs < lower * 1000 &&
        (end.atMs + offset + 1) * 1000 < call.byeUs,
      "window_ua_segment",
    );
    const reader = source.modules?.readBookingCapture;
    need(
      typeof reader === "function" || source.simulation !== undefined,
      "window_reader",
    );
    const tracks = (reader ?? readCapture)(pcap);
    if (reader)
      need(
        tracks.event?.digit === "1" &&
          tracks.event.durationMs === 160 &&
          tracks.event.lastUs < lower * 1000,
        "window_dtmf",
      );
    const packets = call.packets.filter((p) => p.payloadType === 0);
    const counts = judgeMedia({
      call: { ...call, packets },
      tracks,
      callId,
      askedByMs: lower,
      answeredFromMs: cut,
      rms: computeUlawRms,
    });
    const rows = packets.filter(
      (p) => p.direction === "callee" && p.atUs >= cut * 1000,
    );
    need(
      rows.length > 0 &&
        rows.every(
          (p, i) =>
            p.atUs < call.byeUs &&
            p.payload.length === FRAME &&
            (!i ||
              (p.ssrc === rows[i - 1].ssrc &&
                ((p.sequenceNumber - rows[i - 1].sequenceNumber) & 65535) ===
                  1 &&
                (p.timestamp - rows[i - 1].timestamp) >>> 0 === FRAME)),
        ),
      "window_rtp",
    );
    const received = canonical(Buffer.concat(rows.map((p) => p.payload)));
    const caller = canonical(
      Buffer.concat(
        packets
          .filter((p) => p.direction === "caller" && p.atUs < lower * 1000)
          .map((p) => p.payload),
      ),
    );
    const { wav, heard } = readUtterance(source.directory, start, end);
    need(
      caller.includes(canonical(confirm.ulaw)) &&
        heardAll(received, heard) &&
        !caller.includes(heard) &&
        !heard.every((b, i) => b === heard[i % FRAME]),
      "window_audio",
    );
    const at = received.indexOf(heard);
    need(
      at >= 0 &&
        rows[Math.floor(at / FRAME)].atUs <= (start.atMs + offset + 1) * 1000 &&
        rows[Math.floor((at + heard.length - 1) / FRAME)].atUs <
          (end.atMs + offset + 1) * 1000,
      "window_alignment",
    );
    return {
      ...blocked("transport_only"),
      missing: [
        "native_receipt",
        "native_output",
        "worker_writes",
        "independent_recognition",
        "speech_state",
        "dispatch_readback",
      ],
      transport: {
        ...counts,
        candidateSha,
        run_sha256: sha(pin.runId),
        call_sha256: sha(callId),
        session_sha256: own,
        confirmation_sha256: sha(confirmation),
        order_sha256: sha(result.data.booking_ref),
        operation_sha256: sha(result.data.operation_ref),
        pcap_sha256: sha(pcap),
        ua_sha256: sha(wav),
        caller_sha256: sha(tracks.uaToPbx.wav),
        callee_sha256: sha(tracks.pbxToUa.wav),
      },
    };
  } catch (e) {
    return blocked(e instanceof Gap ? e.message : "window_unavailable");
  }
}
