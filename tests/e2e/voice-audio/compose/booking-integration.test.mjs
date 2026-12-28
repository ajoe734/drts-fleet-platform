import assert from "node:assert/strict";
import { test } from "node:test";
import { digestBytes, DETERMINISTIC } from "../evidence/format.mjs";
import { voice } from "../faults/isolated/provider-peer.mjs";
import {
  checkSameBooking,
  checkRefusalRun,
  checkTurns,
  contiguousPlayback,
  observeDuplexReadback,
  replyComplete,
} from "./booking-integration.mjs";

const audio = voice("readback");
const packets = Array.from({ length: audio.length / 160 }, (_, i) => ({
  ssrc: 42,
  payloadType: 0,
  sequenceNumber: (65510 + i) & 65535,
  timestamp: (0xffffff60 + 160 * i) >>> 0,
  payload: audio.subarray(i * 160, (i + 1) * 160),
}));

test("no summing matching packets around gaps or joining two readbacks", () => {
  assert.deepEqual(contiguousPlayback(packets, audio), packets);
  const foreign = { ...packets[50], ssrc: 43 };
  for (const edit of [
    packets.slice(1),
    [...packets, ...packets],
    packets.toSpliced(50, 0, foreign),
    packets.with(50, foreign),
    packets.with(50, { ...packets[50], timestamp: 0 }),
    packets.with(50, { ...packets[50], sequenceNumber: 0 }),
    packets.with(50, { ...packets[50], payloadType: 101 }),
  ])
    assert.throws(() => contiguousPlayback(edit, audio));
});

test("the original PCMU turns must each occur once in wire order on the right leg", () => {
  const turns = [1, 2, 3, 4].map((byte, i) => ({
    ...packets[i],
    direction: i % 2 ? "callee" : "caller",
    payload: Buffer.alloc(160, byte),
    atUs: i * 20000,
  }));
  const bytes = turns.map((p) => p.payload);
  const check = (input) => checkTurns(input, ...bytes);
  assert.deepEqual(check(turns), turns.slice(-1));
  assert.equal(checkTurns(turns.slice(0, 3), ...bytes.slice(0, 3)), undefined);
  for (const edit of [
    turns.with(1, { ...turns[1], atUs: 40000 }),
    turns.with(2, { ...turns[2], direction: "callee" }),
    turns.with(3, { ...turns[3], payload: turns[2].payload }),
    [...turns, turns[0]],
    turns.slice(1),
    turns.slice(0, 3),
  ])
    assert.throws(() => check(edit));
});

function wire() {
  const w = observeDuplexReadback();
  const events = [];
  const socket = () => w.attach({ hook: (...args) => events.push(args) });
  const c = socket();
  const request = {
    type: "conversation.item.create",
    item: {
      content: [
        {
          text:
            "[APPLICATION_EVENT:confirmation_readback_request] " +
            JSON.stringify({
              confirmation_id: "a",
              authoritative_readback: "依跳表計費",
              verbatim_only: true,
            }),
        },
      ],
    },
  };
  const send = (c, event = request) => c.hook("sent", JSON.stringify(event));
  const respond = (c, id = "r") => {
    for (const event of [
      { type: "response.created", response: { id } },
      {
        type: "response.output_audio.delta",
        response_id: id,
        delta: audio.toString("base64"),
      },
      { type: "response.output_audio.done", response_id: id },
      { type: "response.done", response: { id, status: "completed" } },
    ])
      c.hook("message", JSON.stringify(event));
  };
  send(c);
  const notes = [{ type: "spoke", prompt: "readback", responseId: "r", audio }];
  return { w, c, send, respond, notes, socket, events };
}

test("the outgoing Worker request and returned audio must share one socket and response", () => {
  const { w, c, send, respond, socket, notes, events } = wire();
  respond(socket());
  assert.throws(() => w.rendered("a", notes));
  respond(c);
  assert.deepEqual(w.rendered("a", notes), {
    scriptSha256: digestBytes("依跳表計費"),
    renderedPcmu: audio,
  });
  assert.equal(events.length, 9);
  assert.throws(() => w.rendered("b", notes));
  assert.throws(() => w.rendered("a", [...notes, ...notes]));
  assert.throws(() =>
    w.rendered("a", [{ ...notes[0], audio: audio.subarray(160) }]),
  );
  assert.throws(() => w.rendered("a", [{ ...notes[0], responseId: "other" }]));
  assert.throws(() => send(socket()));
});

test("two earlier phrases cannot end the call, and only one complete reply may follow the actual answer", () => {
  const speech = (id, atMs) => [
    { type: "speech_started", id, atMs },
    { type: "speech_ended", id, atMs: atMs + 100 },
  ];
  const frames = [
    ...speech(1, 0),
    ...speech(2, 110),
    { type: "played", sha256: "answer", atMs: 230 },
  ];
  const notes = [
    { type: "spoke", prompt: "readback" },
    { type: "result", call: { name: "respond_to_confirmation" } },
    { type: "spoke", prompt: "booked" },
  ];
  const read = (f, n = notes) => replyComplete(f, n, 1, "answer");
  assert.equal(read(frames), false);
  frames.push(...speech(3, 240));
  assert.equal(read(frames).id, 3);
  assert.equal(read(frames.slice(0, -1)), false);
  assert.throws(() => read([...frames, ...speech(4, 350)]));
  assert.throws(() => read(frames, [notes[0], notes[2], notes[1]]));
  assert.throws(() => read(frames, [...notes, notes[2]]));
  assert.throws(() => read(frames.with(-1, { ...frames.at(-1), id: 4 })));
});

test("a real silent packet on each side covers a nonzero UA sample phase", () => {
  const silence = Buffer.alloc(160, 0xff);
  const sides = [packets[0], packets.at(-1)].map((p, i) => ({
    ...p,
    payload: silence,
    sequenceNumber: (p.sequenceNumber + (i ? 1 : -1)) & 65535,
    timestamp: (p.timestamp + (i ? 160 : -160)) >>> 0,
  }));
  const input = [sides[0], ...packets, sides[1]];
  const expected = Buffer.concat([silence, audio, silence]);
  const actual = contiguousPlayback(input, expected);
  assert.equal(actual.length, 102);
  assert.equal(actual[0], input[0]);
  assert.equal(actual.at(-1), input.at(-1));
  for (const altered of [
    input.slice(1),
    input.slice(0, -1),
    input.with(0, packets[0]),
    input.with(-1, sides[0]),
  ])
    assert.throws(() => contiguousPlayback(altered, expected));
});

function joined() {
  const candidateSha = "a".repeat(40),
    profile = "media_only_deterministic",
    namespace = digestBytes("namespace");
  const scope = {
    candidateSha,
    profile,
    provider: "deterministic",
    evidenceClass: DETERMINISTIC,
    runNamespaceHash: namespace,
  };
  const entry = {
    runId: "run",
    candidateSha,
    profile,
    firstFailure: null,
    status: "blocked",
    liveAuthorized: false,
    livePasses: 0,
    lateArrivals: [],
    cleanup: ["provider", "worker", "asterisk", "api_db"].map((id) => ({
      id,
      status: "released",
    })),
  };
  const ids = { candidateSha, run: digestBytes(entry.runId), namespace };
  const common = {
    call_sha256: digestBytes("call"),
    channel_sha256: digestBytes("channel"),
    session_sha256: digestBytes("session"),
    db_call_sha256: digestBytes("db"),
    status: "sent",
    simulation: false,
  };
  const clips = [digestBytes("first"), digestBytes("second")];
  const transport = {
    candidateSha,
    run_sha256: ids.run,
    call_sha256: common.call_sha256,
    session_sha256: common.session_sha256,
    confirmation_sha256: digestBytes("confirmation"),
    proposal_sha256: digestBytes("proposal"),
    order_sha256: digestBytes("order"),
    caller_sha256: digestBytes("in"),
    callee_sha256: digestBytes("out"),
    pcap_sha256: digestBytes("pcap"),
    ua_sha256: digestBytes("reply"),
    api_ms: 12,
    speech_start_ms: 15,
    speech_end_ms: 20,
    bye_us: 23000,
  };
  const booking = {
    ...ids,
    call: common.call_sha256,
    channel: common.channel_sha256,
    session: common.session_sha256,
    apiCall: common.db_call_sha256,
    confirmation: transport.confirmation_sha256,
    order: transport.order_sha256,
    proposal: transport.proposal_sha256,
    pcap: transport.pcap_sha256,
    uaToPbx: { sha256: transport.caller_sha256 },
    pbxToUa: { sha256: transport.callee_sha256 },
    reply: { sha256: transport.ua_sha256, id: 4 },
    liveAuthorized: false,
    livePasses: 0,
    clips,
    cleanup: Array(3).fill("fulfilled"),
    playbackSource: "deterministic_peer_marker",
    decision: "confirm",
    returnProof: {
      status: "blocked",
      caseResult: null,
      livePasses: 0,
      reason: "transport_only",
      missing: ["independent_recognition"],
      transport,
    },
    caller: [
      { ...common, branch: "request", transcoded_sha256: clips[0], at_ms: 1 },
      {
        ...common,
        branch: "confirm",
        transcoded_sha256: clips[1],
        played_sha256: clips[0],
        confirmation_sha256: transport.confirmation_sha256,
        proposal_sha256: transport.proposal_sha256,
        rendered_sha256: digestBytes("marker"),
        received_sha256: digestBytes("marker"),
        speech_id: 3,
        presented_ms: 2,
        started_ms: 3,
        completed_ms: 4,
        armed_ms: 5,
        ended_ms: 6,
        at_ms: 7,
      },
    ],
  };
  const dispatch = { ...ids, offer: { proposal_sha256: booking.proposal } };
  return {
    scope,
    entry,
    booking,
    dispatch,
    transport,
    answer: booking.caller[1],
  };
}

test("a refusal binds a separate C12 recording and its exact receipt, with no booked return", () => {
  const { booking, scope, entry, answer, dispatch } = joined();
  const reply = booking.reply;
  delete booking.reply;
  delete booking.returnProof;
  booking.decision = answer.branch = "reject";
  answer.source_turn_id = "utt_c12_01";
  const check = () => {
    const bytes = Buffer.from(JSON.stringify(booking));
    dispatch.bookingSha256 = digestBytes(bytes);
    return checkRefusalRun(scope, entry, bytes, dispatch);
  };
  assert.deepEqual(check(), booking);
  assert.throws(() =>
    checkRefusalRun(scope, entry, JSON.stringify(booking, null, 2), dispatch),
  );
  booking.reply = reply;
  assert.throws(check);
  delete booking.reply;
  answer.source_turn_id = "utt_b01_02";
  assert.throws(check);
  answer.source_turn_id = "utt_c12_01";
  dispatch.namespace = digestBytes("another call");
  assert.throws(check);
});

for (const [name, change] of [
  [
    "entry failed release",
    (s) => (s.entry.cleanup[1].status = "release_failed"),
  ],
  ["peer cleanup rejected", (s) => (s.booking.cleanup[2] = "rejected")],
  ["authorization", (s) => (s.entry.liveAuthorized = true)],
  ["another namespace", (s) => (s.dispatch.namespace = digestBytes("other"))],
  ["prior dispatch", (s) => (s.dispatch.run = digestBytes("other"))],
  ["another SHA", (s) => (s.transport.candidateSha = "b".repeat(40))],
  ["another line", (s) => (s.answer.channel_sha256 = digestBytes("other"))],
  ["another call", (s) => (s.transport.call_sha256 = digestBytes("other"))],
  [
    "another session",
    (s) => (s.transport.session_sha256 = digestBytes("other")),
  ],
  ["another order", (s) => (s.transport.order_sha256 = digestBytes("other"))],
  [
    "another confirmation",
    (s) => (s.answer.confirmation_sha256 = digestBytes("other")),
  ],
  [
    "another proposal",
    (s) => (s.dispatch.offer.proposal_sha256 = digestBytes("other")),
  ],
  ["earlier segment", (s) => (s.booking.reply.id = s.answer.speech_id)],
  ["prior answer", (s) => (s.transport.speech_start_ms = s.transport.api_ms)],
  ["unheard marker", (s) => (s.answer.received_sha256 = digestBytes("other"))],
  [
    "missing audio hashes",
    (s) => {
      delete s.answer.received_sha256;
      delete s.answer.rendered_sha256;
    },
  ],
  ["reply after BYE", (s) => (s.transport.bye_us = 20000)],
  ["answer before completion", (s) => (s.answer.at_ms = 4)],
  ["other capture", (s) => (s.transport.pcap_sha256 = digestBytes("other"))],
  ["substituted caller", (s) => (s.answer.simulation = true)],
  [
    "claimed semantic success",
    (s) => (s.booking.returnProof.status = "verified"),
  ],
  ["live credit", (s) => (s.booking.returnProof.livePasses = 1)],
]) {
  test("isolated report refuses " + name, () => {
    const sample = joined();
    const check = () =>
      checkSameBooking(
        sample.scope,
        sample.entry,
        sample.booking,
        sample.dispatch,
      );
    check();
    change(sample);
    assert.throws(check);
  });
}
