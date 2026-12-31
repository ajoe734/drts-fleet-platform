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
  ulawToPcm16Le,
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
const assets = new URL("../../../fixtures/voice-audio-e2e/", import.meta.url);
const { utterances } = JSON.parse(
  readFileSync(new URL("manifest.json", assets)),
);
const asset = (id) => utterances.find((row) => row.turn_id === id)?.transcoded;
const confirmHash = asset("utt_b01_02").sha256;
const refusal = asset("utt_c12_01");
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
async function readState(source, pin, answer, close) {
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
      s.proposal_status === "consumed" &&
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
      s.armed_after_playback_seq != null &&
      Number(s.armed_after_playback_seq) === p.playbackSequence &&
      nonempty(s.order_id),
    "booking_slot",
  );
  if (!close)
    need(
      s.control_owner === "ai" &&
        s.input_epoch === answer.ex.context.inputEpoch &&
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
    snapshot.action === "create_owned_order" &&
      snapshot.orderId === s.order_id &&
      snapshot.orderId === answer.body.booking_ref &&
      snapshot.proposalVersion === q.proposalVersion &&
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
      snapshot.hangup === null &&
        snapshot.orderStatus === "created" &&
        snapshot.orderVersion === snapshot.receiptVersion,
      "speech_state",
    );
  else {
    const [job] = snapshot.dispatchJobs,
      [offer] = snapshot.offers,
      [task] = snapshot.driverTasks;
    need(
      snapshot.orderStatus === "assigned" &&
        nonempty(snapshot.dispatchCommandId) &&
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
    const { hangup } = snapshot;
    need(
      hangup?.recordingState === "finalized" &&
        nonempty(hangup.closureSha256) &&
        nonempty(snapshot.orderRecordingSha256) &&
        hangup.completion?.recordingSha256 === snapshot.orderRecordingSha256,
      "dispatch_closure",
    );
    const proof = await m.offered(run, fixture, s, p, close);
    need(
      proof.snapshot_sha256 === digest(snapshot) &&
        proof.order === snapshot.orderStatus &&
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
          driver: fixture.driverId,
          vehicle: fixture.vehicleId,
        }).every(([k, v]) => proof[k + "_sha256"] === sha(v)),
      "dispatch_readback",
    );
    return structuredClone({ snapshot, proof });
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

// The observer is shared with SIP basic. Find this admission by *either*
// identity, then require both. A duplicate or a crossed pair is ambiguous.
function terminalApi(source, pin, api, origin) {
  const { session, channel, confirmation, candidateSha, presentation: p } = pin;
  const own = sha(session);
  const admission = one(
    api.admissions.filter(
      (x) =>
        x.provider_call_sha256 === sha(channel) ||
        x.admitted_session_sha256 === own,
    ),
    "api_admission",
  );
  need(
    api.sha?.sha_mismatch_detected === false &&
      api.sha.last_observed_api_sha === candidateSha &&
      admission.kind === "pbx_admission" &&
      ok(admission.status_code) &&
      admission.provider_call_sha256 === sha(channel) &&
      admission.admitted_session_sha256 === own,
    "api_admission",
  );
  const observed = one(
    api.executions.filter(
      (x) => x.tool_name === terminal && x.session_sha256 === own,
    ),
    "api_execution",
  );
  const ex = one(
    api.exchanges.filter(
      (x) =>
        x.name === terminal &&
        (x.session_id === session || x.context?.voiceSessionId === session),
    ),
    "api_exchange",
  );
  const ack = one(
    api.exchanges.filter(
      (x) =>
        x.kind === "confirmation_readback" &&
        (x.session_id === session || x.confirmation_id === confirmation),
    ),
    "api_readback",
  );
  const { context: c, data: r } = ex;
  const u = c?.confirmationUtterance;
  need(
    ex.kind === "tool_execution" &&
      observed.kind === "tool_execution" &&
      ok(ex.statusCode) &&
      observed.status_code === ex.statusCode &&
      observed.outcome === "ok" &&
      !observed.error_code &&
      observed.generation === 1 &&
      c?.providerConnectionGeneration === 1 &&
      nonempty(c.providerResponseId) &&
      nonempty(c.providerCallId) &&
      ex.session_id === session &&
      c.voiceSessionId === session &&
      c.controlOwner === "ai" &&
      time(c.inputEpoch) &&
      c.executionRef === "exec_" + c.providerCallId &&
      observed.call_id_sha256 === sha(c.providerCallId) &&
      observed.provider_turn_sha256 === sha(c.providerResponseId) &&
      ex.decision === "confirm" &&
      observed.confirmation_decision === ex.decision &&
      u?.confirmationId === confirmation &&
      u.callerLegId === session &&
      u.echoFiltered === true &&
      u.providerCallId === c.providerCallId &&
      u.providerResponseId === c.providerResponseId &&
      time(u.playbackGeneration) &&
      time(u.startedAfterPlaybackSeq) &&
      u.startedAfterPlaybackSeq > 0 &&
      nonempty(u.sourceUtteranceRef) &&
      equal(c.sourceUtteranceRefs, [u.sourceUtteranceRef]),
    "api_binding",
  );
  need(
    api.exchanges.indexOf(ack) < api.exchanges.indexOf(ex) &&
      ok(ack.statusCode) &&
      ack.session_id === session &&
      ack.confirmation_id === confirmation &&
      ack.data?.armed === true &&
      (ack.data.confirmation_id ?? ack.data.confirmationId) === confirmation &&
      (ack.data.playback_sequence ?? ack.data.playbackSequence) ===
        u.startedAfterPlaybackSeq &&
      (ack.data.playback_generation ?? ack.data.playbackGeneration) ===
        u.playbackGeneration,
    "api_readback",
  );
  const body = r?.data;
  // projectToolExecutionObservation hashes operation_ref as receipt_sha256
  // for this response. The actual command ID and version come only from C04.
  need(
    r?.outcome === "ok" &&
      r.tool === terminal &&
      !r.error_code &&
      r.correlation_ref === c.executionRef &&
      body?.receipt_status === "succeeded" &&
      body.status === "created" &&
      body.effect === "create_booking" &&
      [body.booking_ref, body.operation_ref, body.task_ref].every(nonempty) &&
      observed.operation_ref_sha256 === sha(body.operation_ref) &&
      observed.task_ref_sha256 === sha(body.task_ref) &&
      observed.has_receipt === true &&
      observed.receipt_sha256 === observed.operation_ref_sha256 &&
      /^[a-f0-9]{64}$/u.test(observed.proposal_ref_sha256),
    "api_result",
  );
  if (p)
    need(
      c.resourceScopeId === source.fixture.scopeId &&
        c.inputEpoch >= p.armedAtInputEpoch &&
        u.playbackGeneration === p.playbackGeneration &&
        u.startedAfterPlaybackSeq === p.playbackSequence &&
        equal(p.sourceUtteranceRefs, c.sourceUtteranceRefs) &&
        observed.proposal_ref_sha256 === sha(p.proposal.proposalRef) &&
        body.operation_ref === p.proposal.operationRef &&
        body.task_ref === p.proposal.taskRef,
      "api_binding",
    );
  // atMs is floor(performance.now()) in the driveCall process. Do not
  // assign audio in an ambiguous boundary millisecond to the response.
  need(
    time(observed.atMs) && Number.isFinite(origin) && origin >= 0,
    "api_time",
  );
  const lower = Math.floor(origin + observed.atMs);
  return { ex, body, observed, ack, lower, cut: lower + 2 };
}

// A tool_result_sent only proves a send. Match the server's item, the
// response that followed it, and the output deltas of exactly that item.
function nativeAnswer(source, api, candidateSha) {
  const { observation: o, approved, buildInstructions, workerBuild } = source;
  need(
    workerBuild?.program?.candidateSha === candidateSha &&
      /^sha256:[0-9a-f]{64}$/u.test(approved?.workerImageDigest) &&
      workerBuild.program.workerImageDigest === approved.workerImageDigest &&
      !workerIdentityProblem(o, workerBuild),
    "worker_identity",
  );
  const {
    connection,
    connected,
    session: ack,
  } = judgeConnection(o, approved, buildInstructions);
  const { events } = o;
  need(
    approved.provider === "openai_realtime" &&
      approved.protocol === "ga" &&
      typeof connection === "string" &&
      /^[a-f0-9]{64}$/u.test(connection) &&
      events[0] === connected &&
      events.filter((e) => e.event_type === "provider_disconnected").length ===
        1 &&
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
    ack.after_sequence >= 1 &&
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
  const { ex, lower, observed } = api;
  const { context: c, data: r } = ex;
  const request = single(tail, "response_create");
  need(
    ordered(connected.at_ms, ack.at_ms, args.at_ms, lower, result.at_ms) &&
      request.sequence < response.sequence &&
      args.call_id_sha256 === observed.call_id_sha256 &&
      result.call_id_sha256 === observed.call_id_sha256 &&
      args.provider_turn_sha256 ===
        sha(connection + ":" + c.providerResponseId) &&
      result.provider_turn_sha256 === args.provider_turn_sha256 &&
      result.output_sha256 === digest(r),
    "api_result",
  );
  return { args, result, response, ended, connection, call: c.providerCallId };
}

// Both streams are private and append-only. The server listener keeps the
// item acknowledgement and all audio events of the continuation. The PBX
// writer keeps actual PCMU sent for it, not the input to a later renderer.
function output({ nativeFrames, playout, timing }, pin, turn) {
  const { result, response, ended, connection } = turn;
  const own = (r) =>
    r.connection_sha256 === connection &&
    r.runId === pin.runId &&
    r.candidateSha === pin.candidateSha;
  need(
    Array.isArray(nativeFrames) &&
      nativeFrames.length >= 5 &&
      nativeFrames.every(own),
    "native_frames",
  );
  const [receipt, created, ...audio] = nativeFrames;
  const item = receipt.frame?.item;
  need(
    ["conversation.item.created", "conversation.item.done"].includes(
      receipt.frame?.type,
    ) &&
      item?.type === "function_call_output" &&
      (item.status === undefined || item.status === "completed") &&
      item.call_id === turn.call &&
      typeof item.output === "string" &&
      sha(item.output) === result.output_sha256 &&
      ordered(result.at_ms, receipt.at_ms, created.at_ms, response.at_ms),
    "unacknowledged_result",
  );
  const final = audio.pop();
  const done = audio.pop();
  const info = done.frame;
  const id = info.response_id;
  const answerHash = sha(connection + ":" + id);
  const message = one(
    final.frame?.response?.output ?? [],
    "incomplete_response",
  );
  need(
    nonempty(id) &&
      nonempty(info.item_id) &&
      info.type === "response.output_audio.done" &&
      info.content_index === 0 &&
      info.output_index === 0 &&
      created.frame.type === "response.created" &&
      created.frame.response?.id === id &&
      sha(created.frame.event_id) === response.event_id_sha256 &&
      message.id === info.item_id &&
      message.type === "message" &&
      message.role === "assistant" &&
      (message.status === undefined || message.status === "completed") &&
      message.content?.length === 1 &&
      message.content[0].type === "output_audio" &&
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
      playbackId === id &&
      playbackId !== pin.presentation.playbackId &&
      timing?.playbackId === id &&
      timing.generation === generation &&
      timing.outcome === "completed" &&
      timing.generatedAudioMs === native.length / 8 &&
      timing.sentAudioMs === timing.generatedAudioMs &&
      timing.queuedAudioMs === 0 &&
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
          r.pcmu.length > 0 &&
          r.pcmu.length % FRAME === 0,
      ),
    "worker_playout",
  );
  // Gateway writes can span several RTP frames. A later delta cannot
  // account for an earlier write, even if their concatenation matches.
  const sent = Buffer.concat(playout.map((r) => r.pcmu));
  need(sent.equals(native), "worker_drift");
  let supplied = 0,
    delta = 0,
    transmitted = 0;
  const writes = [];
  for (const row of playout) {
    writes.push({ at_ms: row.at_ms, offset: transmitted });
    transmitted += row.pcmu.length;
    while (supplied < transmitted) {
      need(audio[delta].at_ms <= row.at_ms, "worker_order");
      supplied += chunks[delta++].length;
    }
  }
  return {
    sent: canonical(sent),
    writes,
    generation,
    playbackId,
    native: sha(native),
    sentHash: sha(sent),
    response: answerHash,
    receipt: sha(receipt.frame.event_id),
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
      // 35 quiet frames would have closed this UA segment.
      if (start !== undefined && i - end >= 35 * FRAME) return false;
      if (++onset === 3 && start === undefined) start = i - 2 * FRAME;
      end = i + FRAME;
    } else onset = 0;
  }
  return (
    start !== undefined &&
    !active(aligned.subarray(0, start)) &&
    aligned.subarray(start, end).equals(heard)
  );
}

// A sinusoid has x[n-1] + x[n+1] = 2 cos(w) x[n]. Allow for
// G.711 quantization. This also catches tones drifting between RTP frames.
function pureTone(pcm) {
  let xx = 0,
    xy = 0,
    yy = 0;
  for (let i = 2; i < pcm.length - 2; i += 2) {
    const x = pcm.readInt16LE(i);
    const y = pcm.readInt16LE(i - 2) + pcm.readInt16LE(i + 2);
    xx += x * x;
    xy += x * y;
    yy += y * y;
  }
  return xx > 0 && yy - (xy * xy) / xx < 0.005 * xx;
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
  need(Buffer.from(ulawToPcm16Le(heard)).equals(pcm), "ua_pcm");
  need(
    !pureTone(pcm) && !heard.every((b, i) => b === heard[i % FRAME]),
    "repeated_tone",
  );
  const reject = readFileSync(new URL(refusal.location, assets));
  need(
    sha(reject) === refusal.sha256 &&
      !canonical(reject).includes(heard) &&
      !heard.includes(canonical(reject)),
    "refusal_audio",
  );
  return { wav, heard };
}

function segment(frames, pin) {
  const { callId, confirm } = pin;
  const [dial, answered] = frames;
  need(
    dial?.type === "calling" &&
      dial.callId === callId &&
      answered?.type === "answered" &&
      answered.status === 200 &&
      frames.every(
        (f, i) =>
          !["malformed", "error"].includes(f.type) &&
          (f.callId === undefined || f.callId === callId) &&
          (f.type !== "closed" || i === frames.length - 1) &&
          (f.type !== "ended" || i === frames.length - 2) &&
          (f.type !== "calling" || i === 0) &&
          (f.type !== "answered" || i === 1),
      ) &&
      frames.at(-1)?.type === "closed" &&
      frames.at(-2)?.type === "ended",
    "ua_call",
  );
  need(
    confirm?.id === "utt_b01_02" &&
      confirm.sha256 === confirmHash &&
      sha(confirm.ulaw) === confirmHash,
    "caller_clip",
  );
  const played = one(
    frames.filter((f) => f.type === "played" && f.sha256 === confirmHash),
    "caller_clip",
  );
  const speech = frames
    .slice(frames.indexOf(played) + 1)
    .filter((f) =>
      ["played", "speech_started", "speech_ended"].includes(f.type),
    );
  const [start, end] = speech;
  need(
    speech.length === 2 &&
      start.type === "speech_started" &&
      end.type === "speech_ended" &&
      time(start.id) &&
      start.id > 0 &&
      end.id === start.id &&
      frames.filter((f) => f.type === "speech_started" && f.id === start.id)
        .length === 1 &&
      frames.filter((f) => f.type === "speech_ended" && f.id === start.id)
        .length === 1,
    "ua_segment",
  );
  need(
    ordered(
      dial.atMs,
      answered.atMs,
      played.startedAtMs,
      played.atMs,
      start.atMs,
      end.atMs,
      frames.at(-2).atMs,
    ),
    "speech_window",
  );
  return { dial, answered, played, start, end };
}

// Both paths use the very same admission, PCAP and UA checks. Without a
// native continuation only transport evidence can be reported.
function mediaEvidence(source, pin, bytes, api, window, native) {
  const { callId, channel, media } = pin;
  need(Buffer.isBuffer(bytes) && bytes.length, "window_pcap");
  const call = readCall(bytes, source.callerSlot);
  const events = source.ari;
  const links = checkBridge(events, callId);
  // The shared reader proves both legs joined. A third leg could supply
  // the reply or mix other speech into the very same recording.
  const entries = events.filter(
    (e) => e.type === "ChannelEnteredBridge" && e.bridge.id === pin.bridge,
  );
  need(
    links.caller === channel &&
      links.media === media &&
      channel !== media &&
      links.bridge === pin.bridge &&
      entries.length === 2,
    "pbx_binding",
  );
  const reader = source.modules?.readBookingCapture;
  need(reader || source.simulation !== undefined || !native, "consent_reader");
  const tracks = reader ? reader(bytes, source.callerSlot) : readCapture(bytes);
  const { dial, answered, played, start, end } = segment(source.frames, pin);
  const utc = (f) => f.atMs + window.offset;
  const playedFrom = played.startedAtMs + window.offset;
  const asked = native?.turn.args.at_ms ?? api.lower;
  const answeredFrom = native?.turn.response.at_ms ?? api.cut;
  // Retain only clock readings for a failed local diagnostic. Never infer
  // an event or adjust the allowed interval to fit the capture.
  if (!native)
    window.boundaries = {
      offsetMs: window.offset,
      dialMs: utc(dial),
      inviteUs: call.inviteUs,
      answerUs: call.answeredUs,
      answeredMs: utc(answered),
      playedFromMs: playedFrom,
      playedMs: utc(played),
      apiMs: api.lower,
      apiCutMs: api.cut,
      startMs: utc(start),
      endMs: utc(end),
      byeUs: call.byeUs,
      endedMs: utc(source.frames.at(-2)),
    };
  need(
    ordered(
      utc(dial),
      utc(answered),
      playedFrom,
      utc(played),
      asked,
      api.lower,
      api.cut,
      utc(start),
      utc(end),
    ) &&
      utc(dial) * 1000 <= call.inviteUs + 1000 &&
      call.answeredUs < playedFrom * 1000 &&
      (utc(end) + 1) * 1000 < call.byeUs &&
      // The UA reads the clock after its BYE left. The frame time and the
      // clock offset are each whole milliseconds and can both be 1 ms low.
      call.byeUs <= (utc(source.frames.at(-2)) + 2) * 1000,
    "speech_window",
  );
  if (reader)
    need(
      tracks.event?.digit === "1" &&
        tracks.event.durationMs === 160 &&
        tracks.event.lastUs < playedFrom * 1000,
      "consent_event",
    );

  const last = new Map();
  for (const row of call.packets) {
    const prior = last.get(row.direction);
    need(
      row.atUs < call.byeUs &&
        (row.payloadType === 0
          ? row.payload.length === FRAME
          : reader &&
            row.direction === "caller" &&
            row.payloadType === tracks.event.pt) &&
        (!prior ||
          (row.ssrc === prior.ssrc &&
            ((row.sequenceNumber - prior.sequenceNumber) & 65535) === 1)),
      "rtp_sequence",
    );
    last.set(row.direction, row);
  }
  const packets = call.packets.filter((p) => p.payloadType === 0);
  const counts = judgeMedia({
    call: { ...call, packets },
    tracks,
    callId,
    askedByMs: asked,
    answeredFromMs: answeredFrom,
    rms: computeUlawRms,
  });
  const payload = (rows) =>
    canonical(Buffer.concat(rows.map((p) => p.payload)));
  const caller = packets.filter((p) => p.direction === "caller");
  const byCaller = caller.filter(
    (p) => p.atUs < asked * 1000 && p.atUs >= (playedFrom - 20) * 1000,
  );
  need(payload(byCaller).includes(canonical(pin.confirm.ulaw)), "caller_media");
  const rows = packets.filter(
    (p) => p.direction === "callee" && p.atUs >= utc(played) * 1000,
  );
  need(
    rows.length > 0 &&
      rows.every(
        (p, i) => !i || (p.timestamp - rows[i - 1].timestamp) >>> 0 === FRAME,
      ),
    "response_gap",
  );
  const received = payload(rows);
  let utterance;
  try {
    utterance = readUtterance(source.directory, start, end);
  } catch (e) {
    if (e instanceof Gap) throw e;
    throw new Gap("ua_wav");
  }
  const { heard, wav } = utterance;
  need(!payload(caller).includes(heard), "caller_echo");
  need(heardAll(received, heard), "truncated_wav");
  const at = received.indexOf(heard);
  const packetAt = (position) => rows[Math.floor(position / FRAME)].atUs;
  need(
    packetAt(at) >= api.cut * 1000 &&
      packetAt(at) < (utc(start) + 1) * 1000 &&
      packetAt(at + heard.length - 1) < (utc(end) + 1) * 1000,
    "window_alignment",
  );
  const receipt = {
    ...counts,
    candidateSha: pin.candidateSha,
    run_sha256: sha(pin.runId),
    call_sha256: sha(callId),
    session_sha256: sha(pin.session),
    confirmation_sha256: sha(pin.confirmation),
    order_sha256: sha(api.body.booking_ref),
    operation_sha256: sha(api.body.operation_ref),
    proposal_sha256: api.observed.proposal_ref_sha256,
    pcap_sha256: sha(bytes),
    ua_sha256: sha(wav),
    caller_sha256: sha(tracks.uaToPbx.wav),
    callee_sha256: sha(tracks.pbxToUa.wav),
    api_ms: api.lower,
    speech_start_ms: utc(start),
    speech_end_ms: utc(end),
    bye_us: call.byeUs,
  };
  if (!native) return { receipt };
  const { turn, render } = native;
  need(
    ordered(
      asked,
      api.lower,
      window.before,
      render.first,
      utc(start),
      utc(end),
      window.afterStart,
      window.after,
    ) &&
      ordered(
        api.lower,
        turn.result.at_ms,
        answeredFrom,
        render.first,
        render.last,
        window.afterStart,
      ) &&
      turn.ended.at_ms * 1000 < call.byeUs &&
      window.after * 1000 < call.byeUs &&
      window.finish * 1000 >= call.byeUs &&
      window.closed >= utc(end) &&
      window.closed <= window.finish,
    "speech_window",
  );
  const pos = received.indexOf(render.sent);
  need(
    pos >= 0 &&
      !active(received.subarray(0, pos)) &&
      !active(received.subarray(pos + render.sent.length)) &&
      at >= pos &&
      at + heard.length <= pos + render.sent.length &&
      heardAll(render.sent, heard),
    "incomplete_playout",
  );
  need(
    render.writes.every((r) => packetAt(pos + r.offset) >= r.at_ms * 1000) &&
      packetAt(pos + render.sent.length - 1) < window.afterStart * 1000,
    "response_time",
  );
  return {
    heard,
    receipt: {
      ...receipt,
      connection_sha256: turn.connection,
      response_sha256: render.response,
      result_sha256: turn.result.output_sha256,
      receipt_event_sha256: render.receipt,
      native_sha256: render.native,
      sent_sha256: render.sentHash,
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
    /^(?:您(?:的)?)?訂單(?:已(?:經)?成立|建立成功|已(?:經)?建立)(?:目前|現在|现在)?(?:正在|正|還在|还在|已開始|已开始)(?:為您|幫您|帮您)?(?:安排(?:車輛|司機|派車|計程車)|派車)(?:請稍等|請稍候)?$/u;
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

// The same driver owns the API and DB readers for the lifetime of the
// call. Capture the join keys now, never reconstruct them at hangup.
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
    signal,
    simulation,
    native,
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
  const control = simulation !== undefined;
  const origin = control ? simulation?.timeOrigin : performance.timeOrigin;
  // Standalone arrays are unit fixture inputs only. A native run must
  // obtain *all* raw observations from the Worker's own listener.
  const raw = () => (control ? source : native?.observation);
  const start = structuredClone(source.start);
  const now = control ? simulation?.now : Date.now;
  const offset = control
    ? simulation?.offset
    : Date.now() - Math.floor(Number(process.hrtime.bigint()) / 1e6);
  const window = { offset };
  const observed = () => {
    if (control) return source.observation;
    const o = native?.observation;
    if (!o) return;
    // Save both indices before dial, even though the presentation is
    // captured later. Failures and the Worker identity span all calls.
    const { events, sessions } = start ?? {};
    need(time(events) && time(sessions), "native_window");
    return {
      ...o,
      events: o.events.slice(events),
      sessions: o.sessions.slice(sessions),
    };
  };
  function checkWorker() {
    if (control) return;
    need(
      native?.runId === runId &&
        native.candidateSha === candidateSha &&
        isNativeProfile({
          profile: source.profile,
          approvedScope: source.approved,
        }) &&
        native.authorizationProblem({
          runId,
          candidateSha,
          approvedScope: source.approved,
        }) === null,
      "not_native_profile",
    );
  }
  const absent = () => {
    const o = control ? source.observation : native?.observation;
    const { nativeFrames, playout, timing } = raw() ?? {};
    return [
      ["native_worker", o?.worker],
      ["worker_build", source.workerBuild?.program],
      ["provider_scope", source.approved],
      ["provider_events", o?.events?.length],
      [
        "native_receipt",
        nativeFrames?.[0]?.frame?.item?.type === "function_call_output",
      ],
      [
        "native_output",
        Array.isArray(nativeFrames) &&
          nativeFrames.some(
            (r) => r?.frame?.type === "response.output_audio.delta",
          ),
      ],
      ["worker_writes", playout?.length],
      ["playback_timing", timing],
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
      .filter(([, present]) => !present)
      .map(([name]) => name);
  };
  let phase = 0,
    failure,
    before,
    answer,
    firstFrames,
    dispatchRead,
    mediaRead;
  const blocked = (reason, missing = []) => ({
    status: "blocked",
    reason,
    missing: [...new Set(missing)],
    caseResult: null,
    livePasses: 0,
  });
  const stopped = () =>
    blocked(failure, [
      ...absent(),
      ...(!before || !window.after ? ["speech_state"] : []),
      ...(!dispatchRead ? ["dispatch_readback"] : []),
      ...(!mediaRead ? ["transport"] : []),
      "independent_recognition",
    ]);
  const identity = () => {
    need(
      typeof candidateSha === "string" &&
        /^[0-9a-f]{40}$/u.test(candidateSha) &&
        [runId, callId, channel, bridge, media, session, confirmation].every(
          nonempty,
        ) &&
        time(offset),
      "window_identity",
    );
  };
  const readAnswer = async () => {
    need(typeof source.readApi === "function", "missing_observations");
    return terminalApi(source, pin, await source.readApi(), origin);
  };

  // Diagnostic only. In particular transport cannot certify the text or
  // the origin of the reply. Never advance the formal check here.
  async function inspectWindow(bytes) {
    const missing = [
      "native_receipt",
      "native_output",
      "worker_writes",
      "playback_timing",
      "independent_recognition",
      "speech_state",
      "dispatch_readback",
    ];
    if (!control && !source.modules?.readBookingCapture)
      missing.push("booking_pcap_reader");
    try {
      identity();
      signal?.throwIfAborted();
      const api = await readAnswer();
      const { receipt } = mediaEvidence(source, pin, bytes, api, window);
      signal?.throwIfAborted();
      return { ...blocked("transport_only", missing), transport: receipt };
    } catch (e) {
      const result = blocked(
        e instanceof Gap ? e.message : "window_unavailable",
        [...missing, "transport"],
      );
      if (result.reason === "speech_window" && !control && window.boundaries)
        result.boundaries = window.boundaries;
      return result;
    }
  }
  async function stage(step, fn) {
    if (failure) return stopped();
    if (phase !== step) {
      failure = "return_order";
      return stopped();
    }
    phase = -1;
    try {
      signal?.throwIfAborted();
      const result = await fn();
      signal?.throwIfAborted();
      if (failure) return stopped();
      phase = step + 1;
      return result ?? { status: "observed" };
    } catch (error) {
      failure =
        error instanceof Gap
          ? error.message
          : ["booking_readback", "speech_readback", "return_evidence"][step];
      return stopped();
    }
  }

  async function beforePlayback() {
    identity();
    checkWorker();
    const p = pin.presentation;
    need(
      [
        p?.callId,
        p?.playbackId,
        p?.principalId,
        p?.proposal?.proposalRef,
        p?.proposal?.proposalId,
        p?.proposal?.intentId,
        p?.proposal?.operationRef,
        p?.proposal?.taskRef,
      ].every(nonempty) &&
        p.proposal.voiceSessionId === session &&
        time(p.armedAtInputEpoch) &&
        time(p.playbackGeneration) &&
        time(p.playbackSequence) &&
        p.playbackSequence > 0,
      "missing_pins",
    );
    answer = structuredClone(await readAnswer());
    before = structuredClone(await readState(source, pin, answer));
    window.before = now();
    const played = source.frames.findLastIndex(
      (f) => f.type === "played" && f.sha256 === confirmHash,
    );
    need(
      played >= 0 &&
        !source.frames
          .slice(played + 1)
          .some((f) =>
            ["speech_started", "speech_ended", "ended", "closed"].includes(
              f.type,
            ),
          ),
      "speech_window",
    );
  }
  async function afterPlayback() {
    window.afterStart = now();
    firstFrames = structuredClone(source.frames);
    const after = await readState(source, pin, answer);
    window.after = now();
    checkWorker();
    sameBooking(before, after);
    need(
      ordered(window.before, window.afterStart, window.after) &&
        before.orderVersion === after.orderVersion &&
        !source.frames.some((f) => ["ended", "closed"].includes(f.type)),
      "changed_order",
    );
  }

  function verifyMedia(bytes) {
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
    const turn = nativeAnswer(
      { ...source, observation: observed() },
      answer,
      candidateSha,
    );
    const render = output(raw(), pin, turn);
    return mediaEvidence(source, pin, bytes, answer, window, { turn, render });
  }
  async function finish({ pcap, close, offer } = {}) {
    need(close && offer, "dispatch_missing");
    window.finish = now();
    window.closed = Date.parse(close.endedAt);
    need(!absent().length, "missing_observations");
    const { snapshot: after, proof } = await readState(
      source,
      pin,
      answer,
      close,
    );
    sameBooking(before, after);
    need(equal(offer, proof), "changed_offer");
    dispatchRead = true;
    const { heard, receipt } = verifyMedia(pcap);
    mediaRead = true;
    let text;
    try {
      // Only the blocked simulation branch can substitute a recognizer.
      const listen =
        control && simulation.recognize ? simulation.recognize : recognize;
      text = await listen(heard, signal);
    } catch {
      throw new Gap("recognizer_unavailable");
    }
    meaning(text);
    // ASR may take seconds. Re-read the closed observer and the private
    // waveform before publishing. No asynchronous work after this point.
    need(equal(answer, await readAnswer()), "api_changed");
    need(
      equal(offer, proof) && proof.snapshot_sha256 === digest(after),
      "changed_offer",
    );
    need(equal(verifyMedia(pcap).receipt, receipt), "observations_changed");
    const evidence = {
      ...receipt,
      version: 1,
      orderVersion: before.orderVersion,
      receiptVersion: before.receiptVersion,
      receipt_sha256: sha(before.receiptId),
      booking_status: before.orderStatus,
      dispatch_at_speech: before.dispatchWorkStatus,
      task_after_hangup: after.driverTasks[0].status,
      post_order_version: after.orderVersion,
      dispatch_sha256: digest(after),
      work_sha256: sha(before.dispatchWorkId),
      job_sha256: proof.job_sha256,
      task_sha256: proof.task_sha256,
      assignment_sha256: proof.assignment_sha256,
      before_ms: window.before,
      after_ms: window.after,
    };
    if (control)
      return { ...blocked("simulation_only", ["native_call"]), evidence };
    return {
      status: "verified",
      statement: "order_created_dispatch_pending",
      caseResult: null,
      livePasses: 0,
      evidence,
    };
  }
  return Object.freeze({
    inspectWindow,
    beforePlayback: () => stage(0, beforePlayback),
    afterPlayback: () => stage(1, afterPlayback),
    finish: (input) => stage(2, () => finish(input)),
  });
}
