import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBookingReturnCheck } from "./booking-return.mjs";
import { observerSha256 } from "./native-readonly.mjs";
import { encodeRtpPacket } from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import {
  encodeWavPcm16,
  ulawToPcm16Le,
  linear16SampleToUlaw,
} from "../sip-to-llm-sim/audio-synth.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = (v) => sha(JSON.stringify(v));
const asset = (name) =>
  readFileSync(
    new URL(
      "../../../fixtures/voice-audio-e2e/seeds/" + name + ".ulaw",
      import.meta.url,
    ),
  );
const consent = asset("b01-confirm");
// The waveform control is NOT a recording of the simulated transcript.
// This tests the chain and its refusal to award real credit, not ASR.
const take = (name) => asset(name).subarray(10 * 160, 60 * 160);
const sound = take("l02-fee-question");
const silence = Buffer.alloc(160, 255);
const callId = "private@compose",
  channel = "private-channel",
  media = "private-external",
  bridge = "private-bridge",
  session = "private-session";
const candidateSha = "a".repeat(40),
  runId = "private-run",
  confirmation = "private-confirmation";
const connection = sha("connection"),
  tool = "respond_to_confirmation";
const apiResult = {
  tool,
  outcome: "ok",
  correlation_ref: "exec_native",
  data: {
    effect: "create_booking",
    operation_ref: "op",
    booking_ref: "private-order",
    task_ref: "prepare",
    status: "created",
    receipt_status: "succeeded",
  },
};

function datagram(ms, from, to, data) {
  const header = Buffer.alloc(58),
    size = data.length + 42;
  header.writeUInt32LE(Math.floor(ms / 1000), 0);
  header.writeUInt32LE((ms % 1000) * 1000, 4);
  header.writeUInt32LE(size, 8);
  header.writeUInt32LE(size, 12);
  header.writeUInt16BE(0x0800, 28);
  header[30] = 0x45;
  header[39] = 17;
  header.writeUInt32BE(0x7f000001, 42);
  header.writeUInt32BE(0x7f000001, 46);
  header.writeUInt16BE(from, 50);
  header.writeUInt16BE(to, 52);
  header.writeUInt16BE(8 + data.length, 54);
  return Buffer.concat([header, data]);
}

function packets(answer, { lost, late, extra, foreign }) {
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0xa1b2c3d4);
  header.writeUInt32LE(1, 20);
  const pc = [header];
  function sip(ms, method, port, reply = false) {
    const body = port
      ? "v=0\r\nc=IN IP4 127.0.0.1\r\nm=audio " + port + " RTP/AVP 0\r\n"
      : "";
    const line = reply ? "SIP/2.0 200 OK" : method + " sip:a SIP/2.0";
    pc.push(
      datagram(
        ms,
        reply ? 15060 : 15061,
        reply ? 15061 : 15060,
        Buffer.from(
          line +
            "\r\nCall-ID: " +
            (foreign ?? callId) +
            "\r\nCSeq: 1 " +
            method +
            "\r\nContent-Length: " +
            body.length +
            "\r\n\r\n" +
            body,
        ),
      ),
    );
  }
  sip(1000, "INVITE", 16000);
  sip(1010, "INVITE", 16010, true);
  sip(1020, "ACK");
  for (let i = 0; i < 335; i++) {
    const ms = 1100 + i * 20;
    const data = (clip, at) =>
      i >= at && i < at + clip.length / 160
        ? clip.subarray((i - at) * 160, (i - at + 1) * 160)
        : silence;
    pc.push(
      datagram(
        ms,
        16000,
        16010,
        encodeRtpPacket({
          sequenceNumber: i,
          timestamp: 160 * i,
          ssrc: 11,
          payload: data(consent, 15),
        }),
      ),
    );
    if (lost && i === 225) continue;
    const payload =
      extra && i === 290 ? answer.subarray(0, 160) : data(answer, 205);
    pc.push(
      datagram(
        ms,
        16010,
        16000,
        encodeRtpPacket({
          sequenceNumber: i,
          timestamp: 160 * i,
          ssrc: 22,
          payload,
        }),
      ),
    );
  }
  sip(8000, "BYE");
  sip(8010, "BYE", 0, true);
  if (late)
    pc.push(
      datagram(
        8030,
        16010,
        16000,
        encodeRtpPacket({
          sequenceNumber: 335,
          timestamp: 335 * 160,
          ssrc: 22,
          payload: silence,
        }),
      ),
    );
  return Buffer.concat(pc);
}

function database() {
  const slot = {
    voice_session_id: session,
    call_id: "db",
    confirmation_id: confirmation,
    proposal_id: "proposal",
    proposal_ref: "ref",
    operation_ref: "op",
    intent_id: "intent",
    effect: "create_booking",
    state: "consumed",
    decision: "confirm",
    route_matches: true,
    timing: "on_demand",
    receipt_status: "succeeded",
    readback_playback_id: "old",
    playback_generation: 2,
    armed_after_playback_seq: "7",
    order_id: "private-order",
    control_owner: "ai",
    media_state: "active",
    handoff_queued: false,
    job_id: null,
    work_status: "pending",
  };
  const booked = {
    orderId: slot.order_id,
    orderVersion: 1,
    orderStatus: "created",
    receiptId: "private-receipt",
    receiptVersion: 1,
    dispatchWorkId: "work",
    dispatchWorkStatus: "pending",
    operationRef: "op",
    confirmationId: confirmation,
    intentId: "intent",
    proposalVersion: 1,
    draftVersion: 2,
    qualificationSha256: sha("db1"),
    requirementsSha256: sha("db2"),
    dispatchJobs: [],
    offers: [],
    driverTasks: [],
  };
  const offered = {
    ...booked,
    orderVersion: 3,
    orderStatus: "assigned",
    dispatchWorkStatus: "completed",
    dispatchJobs: [{ id: "job", status: "assigned" }],
    offers: [{ id: "offer", jobId: "job", taskId: "task", status: "assigned" }],
    driverTasks: [
      { id: "task", assignmentId: "offer", status: "pending_acceptance" },
    ],
  };
  const proof = {
    snapshot_sha256: digest(offered),
    work: "completed",
    assignment: "assigned",
    task: "pending_acceptance",
    proposal_sha256: sha("ref"),
    confirmation_sha256: sha(confirmation),
    receipt_sha256: sha("private-receipt"),
    order_sha256: sha("private-order"),
    work_sha256: sha("work"),
    job_sha256: sha("job"),
    assignment_sha256: sha("offer"),
    task_sha256: sha("task"),
  };
  const rows = [booked, structuredClone(booked), offered];
  let stage = -1;
  return {
    rows,
    proof,
    slot,
    modules: {
      readSlot: async () =>
        ++stage === 2
          ? { ...slot, job_id: "job", work_status: "completed" }
          : slot,
      bindVoiceAudioReadback: () => ({
        createdBooking: async () => rows[stage],
      }),
      effects: async () => {
        const n = Number(stage === 2);
        return {
          orders: 1,
          dispatch: 1,
          consumed: 1,
          receipts: 1,
          jobs: n,
          assignments: n,
          tasks: n,
        };
      },
      offered: async () => proof,
    },
  };
}

function native(answer) {
  const own = { connection_sha256: connection, provider: "openai" };
  const generate = sha(connection + ":generate"),
    turn = sha(connection + ":answer");
  const call = {
    tool_name: tool,
    call_id_sha256: sha("native"),
    provider_turn_sha256: generate,
  };
  const events = [
    ["provider_connected", 1100],
    ["arguments_complete", 4100, call],
    ["tool_result_sent", 4400, { ...call, output_sha256: digest(apiResult) }],
    ["response_created", 4600, { provider_turn_sha256: turn }],
    [
      "response_done",
      5110,
      { provider_turn_sha256: turn, event_id_sha256: sha("e3") },
    ],
    ["provider_disconnected", 8030, { termination: "close" }],
  ].map(([event_type, at_ms, fields], i) => ({
    ...own,
    event_type,
    at_ms,
    sequence: i + 1,
    ...fields,
  }));
  const approved = {
    provider: "openai_realtime",
    model: "gpt-realtime",
    region: "us-central1",
    protocol: "ga",
    promptSha256: sha("system"),
    toolSchemaSha256: sha("tools"),
  };
  const ack = {
    ...own,
    after_sequence: 1,
    at_ms: 1200,
    endpoint_host: "api.openai.com",
    protocol: "ga",
    region: approved.region,
    region_source: "worker_platform",
    model: approved.model,
    tool_choice: "auto",
    instructions_kind: "main_dialogue",
    baseline_instructions_sha256: approved.promptSha256,
    instructions_sha256: sha("system"),
    tool_schema_sha256: approved.toolSchemaSha256,
    tool_names: [tool],
  };
  const workerBuild = {
    observerUrl: "file:///local",
    program: { entrySha256: sha("entry"), programSha256: sha("program") },
  };
  const worker = {
    exec_argv: ["--import", workerBuild.observerUrl],
    entry_sha256: sha("entry"),
    program_sha256: sha("program"),
    observer_sha256: observerSha256(),
    redirects: [],
  };
  const scope = { runId, candidateSha, connection_sha256: connection };
  const segment = {
    response_id: "answer",
    item_id: "reply",
    content_index: 0,
    output_index: 0,
  };
  const nativeFrames = [
    [
      4500,
      {
        type: "conversation.item.done",
        item: {
          type: "function_call_output",
          call_id: "native",
          output: JSON.stringify(apiResult),
        },
      },
    ],
    [
      4800,
      {
        type: "response.output_audio.delta",
        ...segment,
        delta: answer.toString("base64"),
      },
    ],
    [5100, { type: "response.output_audio.done", ...segment }],
    [
      5110,
      {
        type: "response.done",
        response: { id: "answer", status: "completed" },
      },
    ],
  ].map(([at_ms, frame], i) => ({
    ...scope,
    at_ms,
    frame: { ...frame, event_id: "e" + i },
  }));
  const playout = Array.from({ length: answer.length / 160 }, (_, i) => ({
    ...scope,
    callId,
    channel,
    media,
    sessionId: session,
    generation: 3,
    playbackId: "new",
    responseId: "answer",
    index: i,
    at_ms: 5000 + 20 * i,
    pcmu: answer.subarray(160 * i, 160 * i + 160),
  }));
  return {
    nativeFrames,
    playout,
    approved,
    workerBuild,
    buildInstructions: () => "system",
    observation: { events, sessions: [ack], worker, failures: [] },
  };
}
function inputs(directory, answer, heard) {
  const db = database(),
    nodes = native(answer);
  const presentation = {
    callId: "db",
    playbackId: "old",
    playbackGeneration: 2,
    playbackSequence: 7,
    sourceUtteranceRefs: ["source"],
    proposal: {
      voiceSessionId: session,
      operationRef: "op",
      taskRef: "prepare",
      intentId: "intent",
      proposalId: "proposal",
      proposalRef: "ref",
    },
  };
  const ari = [
    [channel, "PJSIP/spike-endpoint-a"],
    [media, "WebSocket/other"],
  ].flatMap(([id, name]) => [
    {
      type: "StasisStart",
      channel: { id, protocol_id: callId, name },
      asterisk_id: "02:00:00:00:00:01",
    },
    { type: "ChannelEnteredBridge", channel: { id }, bridge: { id: bridge } },
  ]);
  const api = {
    sha: { sha_mismatch_detected: false, last_observed_api_sha: candidateSha },
    admissions: [
      {
        kind: "pbx_admission",
        status_code: 200,
        provider_call_sha256: sha(channel),
        admitted_session_sha256: sha(session),
      },
    ],
    executions: [
      {
        kind: "tool_execution",
        status_code: 200,
        tool_name: tool,
        session_sha256: sha(session),
        generation: 1,
        provider_turn_sha256: sha("generate"),
        call_id_sha256: sha("native"),
        outcome: "ok",
      },
    ],
    exchanges: [
      {
        kind: "tool_execution",
        name: tool,
        statusCode: 200,
        decision: "confirm",
        session_id: session,
        data: structuredClone(apiResult),
        context: {
          voiceSessionId: session,
          providerConnectionGeneration: 1,
          providerCallId: "native",
          providerResponseId: "generate",
          executionRef: "exec_native",
          sourceUtteranceRefs: ["source"],
          confirmationUtterance: {
            confirmationId: confirmation,
            providerCallId: "native",
            providerResponseId: "generate",
            playbackGeneration: 2,
            startedAfterPlaybackSeq: 7,
            sourceUtteranceRef: "source",
          },
        },
      },
    ],
  };
  const path = join(directory, "heard-4.wav");
  const wav = encodeWavPcm16(ulawToPcm16Le(heard));
  writeFileSync(path, wav, { flag: "wx" });
  const frames = [
    { type: "calling", callId, atMs: 970 },
    { type: "answered", status: 200, atMs: 1040 },
    { type: "played", sha256: sha(consent), atMs: 4010 },
    { type: "speech_started", atMs: 5300, id: 4 },
    {
      type: "speech_ended",
      atMs: 6990,
      id: 4,
      audio: { path, sha256: sha(wav), duration_ms: heard.length / 8 },
    },
  ];
  const clock = [4300, 7100, 7250];
  const source = {
    ...nodes,
    candidateSha,
    runId,
    session,
    confirmation,
    channel,
    media,
    bridge,
    presentation,
    callId,
    directory,
    frames,
    confirm: { id: "utt_b01_02", sha256: sha(consent), ulaw: consent },
    ari,
    readApi: async () => api,
    modules: db.modules,
    simulation: {
      now: () => clock.shift(),
      offset: 0,
      recognize: async (bytes) => {
        assert.deepEqual(
          Buffer.from(bytes),
          heard.map((b) => (b === 127 ? 255 : b)),
        );
        return "您的订单已经成立，正在安排车辆。";
      },
    },
  };
  return { source, frames, api, db, clock, offer: structuredClone(db.proof) };
}

async function run(
  change = () => {},
  { answer = sound, heard = answer, ...options } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "booking-return-"));
  try {
    const ctx = inputs(directory, answer, heard);
    change(ctx);
    const { source, frames, offer } = ctx;
    const judge = createBookingReturnCheck(source);
    const a = await judge.beforePlayback();
    if (a.status === "blocked") return a;
    const b = await judge.afterPlayback();
    if (b.status === "blocked") return b;
    frames.push({ type: "ended", atMs: 8020 }, { type: "closed" });
    const close = {
      voiceSessionId: session,
      pbxCarrierLegId: "leg",
      endMs: 6900,
      endedAt: new Date(8000).toISOString(),
    };
    return await judge.finish({ pcap: packets(answer, options), close, offer });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a complete replay exercises the full join but cannot get a case or live pass", async () => {
  const result = await run();
  assert.equal(result.reason, "simulation_only");
  assert.equal(result.status, "blocked");
  assert.equal(result.caseResult, null);
  assert.equal(result.livePasses, 0);
  assert.equal(result.evidence.orderVersion, 1);
  assert.equal(result.evidence.order_sha256, sha("private-order"));
  assert.doesNotMatch(
    JSON.stringify(result),
    /private|订单|安排|heard-|@compose/u,
  );
});
const blocked = async (change, options, code) => {
  const result = await run(change, options);
  assert.equal(result.status, "blocked");
  assert.equal(result.livePasses, 0);
  assert.equal(result.caseResult, null);
  assert.notEqual(result.reason, "simulation_only");
  if (code) assert.equal(result.reason, code);
  assert.ok(!result.evidence);
};
for (const [description, change, code] of [
  [
    "foreign API revision",
    (s) => (s.api.sha.last_observed_api_sha = "b".repeat(40)),
    "api_admission",
  ],
  [
    "foreign admission",
    (s) => (s.api.admissions[0].provider_call_sha256 = sha("other")),
    "api_admission",
  ],
  [
    "other bridge",
    (s) => (s.source.ari[1].bridge.id = "other"),
    "return_evidence",
  ],
  [
    "reused ACK",
    (s) => (s.source.nativeFrames[0].frame.item.call_id = "other"),
    "unacknowledged_result",
  ],
  [
    "wrong server result",
    (s) => (s.source.nativeFrames[0].frame.item.output = "{}"),
    "unacknowledged_result",
  ],
  [
    "cancelled response",
    (s) => (s.source.nativeFrames.at(-1).frame.response.status = "cancelled"),
    "incomplete_response",
  ],
  [
    "different native event",
    (s) => (s.source.nativeFrames.at(-1).frame.event_id = "other"),
    "incomplete_response",
  ],
  ["send alone", (s) => delete s.source.nativeFrames, "missing_observations"],
  [
    "tool result without a receipt",
    (s) => s.source.nativeFrames.shift(),
    "native_frames",
  ],
  ["missing UA evidence", (s) => s.source.frames.splice(4), "ua_changed"],
  [
    "post-hangup state only",
    (s) => s.clock.splice(0, 3, 8300, 8400, 8500),
    "speech_window",
  ],
  [
    "missing API reader",
    (s) => delete s.source.readApi,
    "missing_observations",
  ],
  [
    "foreign native build",
    (s) => (s.source.nativeFrames[2].candidateSha = "0".repeat(40)),
    "native_frames",
  ],
  [
    "wrong Worker run",
    (s) => (s.source.playout[0].runId = "other"),
    "worker_playout",
  ],
  [
    "other answer turn",
    (s) => (s.source.nativeFrames[1].frame.response_id = "other"),
    "native_audio",
  ],
  [
    "answer before tool",
    (s) => (s.source.nativeFrames[1].at_ms = 4310),
    "incomplete_response",
  ],
  [
    "redirected model",
    (s) =>
      s.source.observation.worker.redirects.push("VOICE_NATIVE_REALTIME_URL"),
    "worker_identity",
  ],
  [
    "other connection generation",
    (s) => (s.api.executions[0].generation = 9),
    "api_binding",
  ],
  [
    "other API session",
    (s) => (s.api.exchanges[0].session_id = "other"),
    "api_binding",
  ],
  [
    "old readback",
    (s) =>
      (s.api.exchanges[0].context.confirmationUtterance.playbackGeneration = 1),
    "api_binding",
  ],
  [
    "wrong operation",
    (s) => (s.db.slot.operation_ref = "other"),
    "booking_slot",
  ],
  [
    "changed order",
    (s) => (s.db.rows[1].orderId = "another"),
    "booking_receipt",
  ],
  [
    "wrong receipt after BYE",
    (s) => (s.offer.receipt_sha256 = sha("other")),
    "changed_offer",
  ],
  [
    "wrong offer after BYE",
    (s) => (s.offer.task_sha256 = sha("other")),
    "changed_offer",
  ],
  [
    "wrong job during speech",
    (s) => (s.db.slot.job_id = "job"),
    "speech_state",
  ],
  [
    "task already accepted",
    (s) => (s.db.rows[2].driverTasks[0].status = "accepted"),
    "dispatch_offer",
  ],
  ["other order version", (s) => s.db.rows[1].orderVersion++, "changed_order"],
  ["late read", (s) => (s.clock[2] = 8100), "speech_window"],
  ["old speech", (s) => (s.frames[3].atMs = 4200), "speech_window"],
  [
    "extra speech",
    (s) => s.frames.push({ ...s.frames[3], id: 5 }),
    "ua_segment",
  ],
  ["wrong SIP line", (s) => (s.frames[0].callId = "other"), "ua_call"],
  ["altered WAV", (s) => (s.frames[4].audio.sha256 = sha("bad")), "ua_wav"],
  [
    "missing worker write",
    (s) => s.source.playout.splice(10, 1),
    "worker_playout",
  ],
  [
    "stale generation",
    (s) => s.source.playout[25].generation--,
    "worker_playout",
  ],
  [
    "other call in playout",
    (s) => (s.source.playout[4].callId = "wrong"),
    "worker_playout",
  ],
  [
    "no actual waveform",
    (s) => (s.source.playout = []),
    "missing_observations",
  ],
  [
    "wrong playout",
    (s) => (s.source.playout[4].pcmu = silence),
    "worker_drift",
  ],
  [
    "missing task row",
    (s) => (s.db.rows[2].driverTasks = []),
    "booking_receipt",
  ],
  [
    "recognition failure",
    (s) =>
      (s.source.simulation.recognize = () => {
        throw Error("private");
      }),
    "recognizer_unavailable",
  ],
  [
    "recognition input boolean",
    (s) => (s.source.simulation.recognize = () => true),
    "unclear_audio",
  ],
])
  test(description, () => blocked(change, {}, code));

for (const [description, options] of [
  ["foreign PCAP", { foreign: "wrong" }],
  ["loss", { lost: true }],
  ["RTP after BYE", { late: true }],
  ["extra response sound", { extra: true }],
  ["tail missing", { heard: sound.subarray(0, -160) }],
  ["head missing", { heard: sound.subarray(160) }],
  ["C12 substituted at UA", { heard: take("c12-reject-booking") }],
  ["echo", { answer: take("b01-confirm") }],
  [
    "tone",
    {
      answer: Buffer.from(
        Array.from({ length: 8000 }, (_, i) =>
          linear16SampleToUlaw(Math.round(Math.sin((i * Math.PI) / 5) * 8000)),
        ),
      ),
    },
  ],
])
  test(description, () => blocked(undefined, options));

for (const text of [
  "訂單已成立",
  "沒有成立，正在安排司機",
  "訂單已成立，司機已接單",
  "訂單已成立，正在派車，車號 ABC123",
  "訂單已成立，正在派車，五分鐘抵達",
  "訂單已成立，正在派車嗎？",
  "取消這筆預約",
  "沒聽清楚",
  "",
])
  test("reject unproven words " + text, () =>
    blocked((s) => (s.source.simulation.recognize = () => text)),
  );

test("the current observer alone enumerates the unavailable physical observations", async () => {
  const result = await run(({ source }) => {
    delete source.simulation;
    delete source.nativeFrames;
    delete source.playout;
  });
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.missing, [
    "server_receipt_audio",
    "worker_writes",
    "booking_pcap_reader",
  ]);
});
test("correctly transported refusal cannot become a booking announcement", async () => {
  await blocked(
    ({ source }) => (source.simulation.recognize = () => "不用了請取消"),
    { answer: take("c12-reject-booking") },
    "unproven_statement",
  );
});

async function inspect(change = () => {}, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "booking-window-"));
  try {
    const ctx = inputs(directory, sound, sound);
    const { source, api, frames } = ctx;
    api.executions[0].atMs = 4200;
    source.simulation.timeOrigin = 0;
    // The formal observer spans SIP basic and B01. A separate admission is not B01.
    api.admissions.unshift({
      ...api.admissions[0],
      admitted_session_sha256: sha("other"),
      provider_call_sha256: sha("other-channel"),
    });
    frames.push({ type: "ended", atMs: 8020 }, { type: "closed" });
    delete source.nativeFrames;
    delete source.playout;
    delete source.observation;
    source.simulation.recognize = () =>
      assert.fail("no recognizer in transport diagnostics");
    change(ctx);
    return await createBookingReturnCheck(source).inspectWindow(
      packets(sound, options),
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

test("the actual reader path reports a window only, even with no native source", async () => {
  const r = await inspect();
  assert.equal(r.reason, "transport_only");
  assert.equal(r.status, "blocked");
  assert.equal(r.caseResult, null);
  assert.equal(r.livePasses, 0);
  assert.equal(r.transport.order_sha256, sha("private-order"));
  assert.ok(r.transport.answerFrames > 0);
  assert.ok(r.missing.includes("native_receipt"));
  assert.doesNotMatch(JSON.stringify(r), /private|@compose|heard-4|订单/u);
});
for (const [name, mutation, options] of [
  [
    "prior speech",
    ({ frames }) => {
      frames[3].atMs = 4190;
    },
  ],
  ["duplicate API", ({ api }) => api.executions.push(api.executions[0])],
  [
    "wrong generation",
    ({ api }) => {
      api.executions[0].generation = 9;
    },
  ],
  [
    "foreign admission",
    ({ api }) => {
      api.admissions[1].admitted_session_sha256 = sha("other");
    },
  ],
  [
    "late API",
    ({ api }) => {
      api.executions[0].atMs = 8000;
    },
  ],
  [
    "missing API clock",
    ({ api }) => {
      delete api.executions[0].atMs;
    },
  ],
  ["different call", undefined, { foreign: "other" }],
  ["a lost packet", undefined, { lost: true }],
  ["extra voice", undefined, { extra: true }],
  ["late packet", undefined, { late: true }],
  [
    "wrong clip",
    ({ source }) => {
      source.confirm.id = "utt_c12_01";
    },
  ],
  [
    "WAV truncated",
    ({ frames }) => {
      const e = frames[4];
      const wav = encodeWavPcm16(ulawToPcm16Le(sound.subarray(160)));
      writeFileSync(e.audio.path, wav);
      e.audio.sha256 = sha(wav);
      e.audio.duration_ms -= 20;
    },
  ],
  [
    "missing WAV",
    ({ frames }) => {
      rmSync(frames[4].audio.path);
    },
  ],
  [
    "SHA drift",
    ({ api }) => {
      api.sha.last_observed_api_sha = "b".repeat(40);
    },
  ],
  [
    "foreign bridge",
    ({ source }) => {
      source.bridge = "foreign";
    },
  ],
  [
    "unconfirmed",
    ({ api }) => {
      api.exchanges[0].decision = "reject";
    },
  ],
  [
    "later segment",
    ({ frames }) =>
      frames.splice(5, 0, { type: "speech_started", id: 5, atMs: 7200 }),
  ],
])
  test("transport refuses " + name, async () => {
    const r = await inspect(mutation, options);
    assert.equal(r.status, "blocked");
    assert.equal(r.livePasses, 0);
    assert.ok(!r.transport);
  });
