import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createCorrelationHasher } from "../../evidence/validate.mjs";
import { assessConversationFaultMedia } from "../fault-conversation-media.mjs";
import { scheduleFaults } from "../fault-policy.mjs";
import { geocode } from "./api-preload.mjs";
import {
  assessCallerAudio,
  conversationCapture,
  packetOnTime,
  playbacksOf,
  wholeRecords,
} from "./media.mjs";
import {
  bookingAuthority,
  confirmingCall,
  dispatchesAfter,
} from "./observations.mjs";
import { createRecogniser, echoOf, voice } from "./provider-peer.mjs";

// Offline only: no PBX, Worker, API or database. The observations are made up
// in the shape that a recorded call has. run-isolated.sh runs the real thing.

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const hashId = createCorrelationHasher(Buffer.alloc(32, 7));
const FRAME = 160;
const clip = (name) =>
  readFileSync(
    new URL(
      `../../../../fixtures/voice-audio-e2e/seeds/${name}.ulaw`,
      import.meta.url,
    ),
  );
const clips = [
  { id: "yes", text: "好", ulaw: clip("b01-confirm") },
  { id: "side", text: "旁白", ulaw: clip("g05-emergency-side") },
];

// ---- What the sides of one call reported ------------------------------------------

/** One booked call, as call.mjs and database.ts leave it. */
function bookedCall() {
  const session = {
    role: "dialogue",
    sessionId: "sess_1",
    eventIds: ["event_1", "event_2", "event_3"],
  };
  const done = {
    call_id: "call_yes",
    response_id: "resp_yes",
    item_id: "item_yes",
  };
  const made = {
    name: "respond_to_confirmation",
    args: { proposal_ref: "prop_1", decision: "confirm" },
    done,
  };
  const connection = sha256("the connection");
  const wire = (event_type, sequence, atMs, eventId) => ({
    atMs,
    event: {
      event_type,
      sequence,
      connection_sha256: connection,
      provider_turn_sha256: sha256(`${connection}:${done.response_id}`),
      call_id_sha256: sha256(done.call_id),
      ...(eventId && { event_id_sha256: sha256(eventId) }),
    },
  });
  const exchange = (name, args, at, data, ids) => ({
    kind: "tool_execution",
    sentAtMs: at,
    atMs: at + 5,
    statusCode: 201,
    request: {
      toolCall: { name, args },
      trustedContext: { providerConnectionGeneration: 1, ...ids },
    },
    reply: { data: { outcome: "ok", data, correlation_ref: ids.executionRef } },
  });
  const call = {
    callIdHash: hashId("call", "1"),
    admission: () => ({ session_id: "voice_1" }),
    peer: [{ type: "called", atMs: 100, session, call: made }],
    duplex: [{ kind: "session_ready", sessionId: "sess_1", generation: 1 }],
    provider: [
      wire("argument_delta", 4, 100, "event_1"),
      wire("arguments_complete", 5, 101, "event_2"),
      wire("tool_result_sent", 6, 120),
    ],
    api: [
      exchange(
        made.name,
        made.args,
        110,
        {
          operation_ref: "op_1",
          task_ref: "task_1",
          booking_ref: "order_1",
        },
        {
          providerCallId: done.call_id,
          providerResponseId: done.response_id,
          executionRef: "exec_1",
          confirmationUtterance: {
            confirmationId: "confirmation_1",
            providerItemId: done.item_id,
            playbackGeneration: 2,
          },
        },
      ),
    ],
  };
  const booking = {
    confirmationId: "confirmation_1",
    operationRef: "op_1",
    orderId: "order_1",
    receiptId: "receipt_1",
    proposalVersion: 1,
  };
  const presentation = {
    playbackId: "playback_1",
    playbackGeneration: 2,
    expiresMs: 5000,
    proposal: {
      proposalRef: "prop_1",
      proposalVersion: 1,
      operationRef: "op_1",
      taskRef: "task_1",
    },
  };
  return { call, booking, presentation, exchange, session };
}
const authorityOf = ({ call, booking, presentation }) =>
  bookingAuthority(call, { hashId, turnId: "yes", booking, presentation });

test("the joined observations of a booking are one that scheduleFaults accepts", () => {
  const { authority, toolEvents, confirmation } = authorityOf(bookedCall());
  assert.equal(Object.keys(authority).length, 16);
  assert.ok(Object.values(authority).every((value) => value !== undefined));
  assert.deepEqual(
    toolEvents.map(({ type, atMs }) => [type, atMs]),
    [
      ["argument_delta", 100],
      ["arguments_complete", 101],
      ["tool_dispatched", 110],
      ["tool_execution", 115],
      ["tool_result_sent", 120],
    ],
  );
  assert.deepEqual(
    [confirmation.decision, confirmation.expiresMs, confirmation.atMs],
    ["confirm", 5000, 110],
  );
  const plan = {
    ...authority,
    seed: "s",
    faults: ["hangup"],
    startedAtMs: 0,
    handoff: null,
    triggerTimeoutMs: 1000,
    recoveryTimeoutMs: 1000,
    cleanupTimeoutMs: 1000,
  };
  const event = {
    ...authority,
    type: "operation_accepted",
    eventId: "e",
    atMs: 130,
    toolEvents,
  };
  assert.equal(scheduleFaults(plan, [event], 130)[0].status, "triggered");
  const other = { ...event, connectionIdHash: sha256("another connection") };
  assert.notEqual(scheduleFaults(plan, [other], 130)[0].status, "triggered");
});

for (const [what, change, message] of [
  [
    "a request that the provider did not ask for",
    ({ call }) =>
      (call.api[0].request.trustedContext.providerCallId = "call_other"),
    /one confirming tool call, found 0/u,
  ],
  [
    "a second confirming call",
    ({ call, exchange }) => {
      const second = structuredClone(call.peer[0]);
      second.call.done.call_id = "call_again";
      call.peer.push(second);
      call.api.push(
        exchange(
          "respond_to_confirmation",
          second.call.args,
          200,
          {},
          {
            providerCallId: "call_again",
          },
        ),
      );
    },
    /one confirming tool call, found 2/u,
  ],
  [
    "the same request sent twice",
    ({ call }) => call.api.push(call.api[0]),
    /one API request of the confirming call, found 2/u,
  ],
  [
    "another response of the model",
    ({ call }) =>
      (call.api[0].request.trustedContext.providerResponseId = "resp_other"),
    /disagree on the provider turn/u,
  ],
  [
    "another utterance",
    ({ call }) =>
      (call.api[0].request.trustedContext.confirmationUtterance.providerItemId =
        "item_other"),
    /disagree on the provider item/u,
  ],
  [
    "another playback of the question",
    ({ presentation }) => presentation.playbackGeneration++,
    /disagree on the playback generation/u,
  ],
  [
    "another proposal",
    ({ presentation }) => (presentation.proposal.proposalRef = "prop_2"),
    /disagree on the proposal/u,
  ],
  [
    "another operation in the database",
    ({ booking }) => (booking.operationRef = "op_2"),
    /disagree on the operation/u,
  ],
  [
    "another order in the database",
    ({ booking }) => (booking.orderId = "order_2"),
    /disagree on the order/u,
  ],
  [
    "another confirmation in the database",
    ({ booking }) => (booking.confirmationId = "confirmation_2"),
    /disagree on the confirmation/u,
  ],
  [
    "an event of the call on another connection",
    ({ call }) => (call.provider[2].event.connection_sha256 = sha256("other")),
    /disagree on the connection/u,
  ],
  [
    "a provider session that the Worker named twice",
    ({ call }) =>
      call.provider.push({
        event: {
          connection_sha256: sha256("other"),
          event_id_sha256: sha256("event_3"),
        },
      }),
    /one connection of this provider session, found 2/u,
  ],
  [
    "another generation of the connection",
    ({ call }) => (call.duplex[0].generation = 2),
    /disagree on the connection generation/u,
  ],
  [
    "a reply without an order",
    ({ call }) => delete call.api[0].reply.data.data.booking_ref,
    /disagree on the order/u,
  ],
])
  test(`no booking is joined from ${what}`, () => {
    const parts = bookedCall();
    change(parts);
    assert.throws(() => authorityOf(parts), message);
  });

test("a yes that the Worker passed on as unclear is not the confirming call", () => {
  const { call, session, exchange } = bookedCall();
  const first = {
    ...call.peer[0].call,
    done: { ...call.peer[0].call.done, call_id: "call_first" },
  };
  call.peer.unshift({ type: "called", atMs: 50, session, call: first });
  const args = { ...first.args, decision: "unclear" };
  const ids = { providerCallId: "call_first" };
  call.api.unshift(exchange(first.name, args, 60, {}, ids));
  assert.equal(confirmingCall(call).done.call_id, "call_yes");
});

test("an unknown operation after the fault cannot pass as the booking", () => {
  const parts = bookedCall();
  const { call, exchange } = parts;
  const { authority } = authorityOf(parts);
  const status = (operation_ref, at, executionRef) =>
    exchange(
      "get_operation_status",
      { operation_ref },
      at,
      { operation_ref, task_ref: "task_1", status: "succeeded" },
      { providerCallId: executionRef, executionRef },
    );
  call.api.push(status("op_1", 300, "e2"), status("op_9", 310, "e3"));
  const after = dispatchesAfter(call, 200, { hashId, authority });
  assert.deepEqual(
    after.map(({ atMs, receiptId, executionRef }) => [
      atMs,
      receiptId,
      executionRef,
    ]),
    [
      [300, "receipt_1", "e2"],
      [310, "unknown:op_9", "e3"],
    ],
  );
  // The fault store refuses a record that JSON changes, such as an undefined.
  const place = exchange(
    "get_operation_status",
    { operation_ref: "place_1" },
    320,
    { operation_ref: "place_1", task_ref: "task_2" },
    { providerCallId: "e4", executionRef: "e4" },
  );
  const refused = structuredClone(place);
  refused.reply.data = { outcome: "rejected", data: null };
  const pending = { ...place, reply: undefined, statusCode: undefined };
  const rows = dispatchesAfter(
    { ...call, api: [...call.api, place, refused, pending] },
    200,
    { hashId, authority },
  );
  assert.equal(rows.length, 5);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(rows)), rows);
  // The confirming request itself counts as soon as it was sent after the fault.
  assert.equal(dispatchesAfter(call, 110, { hashId, authority }).length, 3);
  call.api.at(-1).request.trustedContext.providerConnectionGeneration = 2;
  assert.throws(
    () => dispatchesAfter(call, 200, { hashId, authority }),
    /one dialogue connection of this generation, found 0/u,
  );
});

// ---- Audio ------------------------------------------------------------------------

const frames = (audio) =>
  Array.from({ length: Math.floor(audio.length / FRAME) }, (_, i) =>
    audio.subarray(i * FRAME, (i + 1) * FRAME),
  );

test("a clip is known at any offset and with packets missing, and nothing else is", () => {
  const recognise = createRecogniser(clips);
  const [yes, side] = clips.map(({ ulaw }) => ulaw);
  const silence = Buffer.alloc(3 * FRAME + 57, 0xff);
  const late = Buffer.concat([silence, side, silence]);
  assert.deepEqual(
    [recognise(late).id, recognise(late).text, recognise(late).heard],
    ["side", "旁白", 1],
  );
  const lossy = Buffer.concat(frames(yes).filter((_, i) => i % 10 !== 3));
  assert.equal(recognise(lossy).id, "yes");
  const half = yes.subarray(0, Math.floor(yes.length / 2));
  for (const other of [silence, half, voice("other"), clip("c04-correction")])
    assert.equal(recognise(other).id, null);
});

test("each response has audio of its own, and a bad line returns it quieter", () => {
  const said = [
    voice("other", 1),
    voice("other", 2),
    voice("booked", 1),
    voice("readback", 1),
  ];
  const seen = new Set(
    said.flatMap((audio) => frames(audio).map((f) => f.toString("latin1"))),
  );
  assert.equal(seen.size, said.flatMap(frames).length);
  assert.deepEqual(voice("other", 1), said[0]);
  const echo = echoOf(said[0]);
  assert.equal(echo.length, 20 * FRAME);
  assert.ok(frames(echo).every((frame) => !seen.has(frame.toString("latin1"))));
});

test("a capture that tcpdump is still writing ends with its last whole packet", () => {
  const record = (length) => {
    const bytes = Buffer.alloc(16 + length);
    bytes.writeUInt32LE(length, 8);
    return bytes;
  };
  const whole = Buffer.concat([Buffer.alloc(24), record(200), record(60)]);
  const third = record(200);
  for (const cut of [0, 1, 15, 16, 17, 215])
    assert.equal(
      wholeRecords(Buffer.concat([whole, third.subarray(0, cut)])).length,
      whole.length,
    );
  assert.equal(
    wholeRecords(Buffer.concat([whole, third])).length,
    whole.length + third.length,
  );
});

test("the trigger packet is the newest one that kept to the clock of the stream", () => {
  const packets = Array.from({ length: 60 }, (_, i) => ({
    sequenceNumber: (65_500 + i) & 0xffff,
    arrivalMs: 1000 + i * 20 + (i % 3) / 10,
  }));
  for (const at of [57, 58, 59]) packets[at].arrivalMs += 7;
  const newest = (sinceMs) => packetOnTime(packets, sinceMs)?.sequenceNumber;
  assert.equal(newest(0), packets[56].sequenceNumber);
  assert.equal(newest(packets[56].arrivalMs), packets[56].sequenceNumber);
  assert.equal(newest(packets[56].arrivalMs + 1), undefined);
});

// ---- Interruption and echo, with the audio of the isolated run ----------------------

const scope = {
  callIdHash: hashId("call", "1"),
  sessionIdHash: hashId("session", "1"),
  generation: 1,
  channelIdHash: hashId("channel", "1"),
};
const START_MS = 1000;

/**
 * The packets of both sides as mediaCapture returns them. The caller's side
 * sends all the time. The PBX sends only what it plays, and marks a new start.
 * @param assistant `[atPacket, audio]` of what the caller hears.
 * @param caller `[atPacket, audio]` of what the caller sends.
 */
function capture(length, { assistant, caller }) {
  const side = (direction, spoken, offsetMs) => {
    const sent = Array(length).fill(null);
    for (const [at, audio] of spoken)
      frames(audio).forEach((frame, i) => (sent[at + i] = frame));
    const line = direction === "caller" ? Buffer.alloc(FRAME, 0xff) : null;
    return sent
      .map((frame, i) => ({ i, payload: frame ?? line, marker: !sent[i - 1] }))
      .filter(({ payload }) => payload)
      .map(({ i, payload, marker }, order) => ({
        ...scope,
        direction,
        source: direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
        ssrc: direction === "caller" ? 1 : 2,
        payloadType: 0,
        sequenceNumber: 100 + order,
        timestamp: 8000 + i * FRAME,
        marker: direction === "callee" && marker,
        arrivalMs: START_MS + i * 20 + offsetMs,
        payload: new Uint8Array(payload),
      }));
  };
  const packets = [
    ...side("callee", assistant, 0.2),
    ...side("caller", caller, 15.4),
  ].sort((a, b) => a.arrivalMs - b.arrivalMs);
  return { ...scope, packets };
}

const said = ["booked", "other", "other"].map((prompt, at) => ({
  type: "spoke",
  prompt,
  nth: at || 1,
  responseId: `resp_${at}`,
  audio: voice(prompt, at || 1),
}));
const playbacks = playbacksOf(said, hashId);
const [booked, answer, next] = playbacks;
const first = (audio, count) => audio.subarray(0, count * FRAME);
const [, side] = clips.map(({ ulaw }) => ulaw);
const at = (packet) => START_MS + packet * 20;

function judge(kind, { heard, faultAt, recoveryAt, fault, recovery }) {
  const plan = {
    ...scope,
    seed: "s",
    faults: [kind],
    operationRef: "op_1",
    startedAtMs: START_MS,
    handoff: null,
    triggerTimeoutMs: 1000,
    recoveryTimeoutMs: 20_000,
    cleanupTimeoutMs: 1000,
  };
  const { playbackIdHash, playbackGeneration } = answer;
  const event = {
    ...scope,
    type: "assistant_audio_started",
    eventId: "e",
    atMs: at(20),
    playbackIdHash,
    playbackGeneration,
  };
  const nowMs = at(recoveryAt) + 1000;
  const [trigger] = scheduleFaults(plan, [event], nowMs);
  assert.equal(trigger.status, "triggered");
  return assessConversationFaultMedia({
    trigger,
    fault: { ...scope, type: kind, atMs: at(faultAt), ...fault },
    recovery: {
      ...scope,
      type: "audio_resumed",
      atMs: at(recoveryAt),
      echoAssessment: "checked_non_echo",
      playbackIdHash: next.playbackIdHash,
      playbackGeneration: next.playbackGeneration,
      ...recovery,
    },
    capture: heard,
    nowMs,
    dispatchedAtMs: at(21),
  });
}

const heardIn = (length, spoken) =>
  conversationCapture(
    capture(length, spoken),
    playbacks,
    answer.playbackGeneration,
  );

// Both tests are short: the judge asks the detector again for every packet.

/** The caller speaks at packet 29. The model stops there and answers at 60. */
const interrupted = ({ answered = 10, spoken = first(side, 22) } = {}) => ({
  faultAt: 30,
  recoveryAt: 74,
  fault: { assistantPlaying: true, outputCleared: true },
  heard: heardIn(80, {
    assistant: [
      [0, first(booked.audio, 10)],
      [20, first(answer.audio, answered)],
      [60, first(next.audio, 12)],
    ],
    caller: [[29, spoken]],
  }),
});

test("an interruption is judged from who is heard in the packets", () => {
  const parts = interrupted();
  const generations = parts.heard.packets
    .filter(({ direction }) => direction === "callee")
    .map(({ attribution }) => attribution?.playbackGeneration);
  assert.deepEqual(
    generations,
    [Array(10).fill(2), Array(12).fill(3)].flat(),
    "the playback before the trigger is left out",
  );
  const good = judge("barge_in", parts);
  assert.deepEqual([good.ok, good.reason], [true, null]);
  assert.equal(good.measured.cutoff.residualFrameCount, 0);
  assert.equal(good.measured.cutoff.bargeInStartMs, at(29) + 15);

  // How long the model went on is measured, and never taken from what was said.
  const talksOn = judge("barge_in", interrupted({ answered: 26 }));
  assert.equal(talksOn.measured.cutoff.residualFrameCount, 16);
  const unheard = judge("barge_in", {
    ...parts,
    recovery: { playbackIdHash: hashId("playback", "never heard") },
  });
  assert.equal(unheard.ok, false);
});

test("speech that the detector cannot decide passes only next to more that it can", () => {
  const speechOf = ({ heard }) =>
    heard.packets.filter(({ speech }) => speech?.speechCandidate);
  const undecided = ({ speech }) => !speech.echoChecked;
  const refused = (parts) => {
    const { ok, stage, reason } = judge("barge_in", parts);
    assert.deepEqual(
      [ok, stage, reason],
      [false, "recovery", "unchecked_speech_in_recovery_window"],
    );
  };
  const parts = interrupted();
  assert.equal(speechOf(parts).filter(undecided).length, 1);
  assert.equal(judge("barge_in", parts).ok, true);

  // The same said of a packet that the detector does decide.
  const claimed = interrupted();
  const decided = speechOf(claimed).findLast((packet) => !undecided(packet));
  decided.speech = {
    speechCandidate: true,
    likelyEcho: false,
    echoChecked: false,
  };
  refused(claimed);

  // Mostly undecided speech proves nothing.
  const spoken = frames(side);
  const mostly = interrupted({
    spoken: Buffer.concat([
      ...spoken.slice(0, 3),
      ...Array(5).fill(spoken[19]),
    ]),
  });
  assert.equal(speechOf(mostly).filter(undecided).length, 5);
  refused(mostly);
});

/** `side` falls into packets that start `shift` samples later. */
const shifted = (shift, from, to) =>
  Buffer.concat([Buffer.alloc(shift, 0xff), side]).subarray(
    from * FRAME,
    to * FRAME,
  );

/** The caller goes on for longer. In one packet the detector errs: `stray`. */
const mistaken = (from = 10) => {
  const heard = heardIn(90, {
    assistant: [
      [0, first(booked.audio, 10)],
      [20, first(answer.audio, 16)],
      [72, first(next.audio, 12)],
    ],
    caller: [[35, shifted(20, from, 45)]],
  });
  const caller = heard.packets.filter(({ speech }) => speech);
  return {
    faultAt: 36,
    recoveryAt: 86,
    fault: { assistantPlaying: true, outputCleared: true },
    heard,
    caller,
    stray: caller.findIndex(({ speech }) => speech.likelyEcho),
  };
};

/** The detector errs after `next`, in what only the answer before resembles. */
const mistakenLater = () => ({
  faultAt: 28,
  recoveryAt: 108,
  fault: { assistantPlaying: true, outputCleared: true },
  heard: heardIn(112, {
    assistant: [
      [0, first(booked.audio, 10)],
      [20, first(answer.audio, 8)],
      [60, first(next.audio, 10)],
    ],
    caller: [
      [27, first(side, 22)],
      [72, shifted(120, 25, 60)],
    ],
  }),
});

test("one packet of the caller that the detector takes for echo is none", () => {
  for (const parts of [mistaken(), mistakenLater()]) {
    const echoes = parts.heard.packets.filter(
      ({ speech }) => speech?.likelyEcho,
    );
    assert.equal(echoes.length, 1);
    const { ok, reason } = judge("barge_in", parts);
    assert.deepEqual([ok, reason], [true, null]);
  }

  const refused = (what, parts) => {
    const { ok, stage, reason } = judge("barge_in", parts);
    assert.deepEqual(
      [ok, stage, reason],
      [false, "recovery", "residual_echo_in_recovery_window"],
      what,
    );
  };
  const heardAs = (at, speech) => {
    const changed = mistaken();
    changed.caller[stray + at].speech = speech;
    return changed;
  };
  const { caller, stray } = mistaken();
  const echo = caller[stray].speech;
  refused("two in a row", heardAs(1, echo));
  const undecided = {
    speechCandidate: true,
    likelyEcho: false,
    echoChecked: false,
  };
  refused("after two clear ones only", heardAs(-3, undecided));
  refused("next to little speech", mistaken(23));
});

/** The line returns the answer at packet 35. The caller speaks at 60 and 85. */
const echoed = (returned, spoken = first(side, 10)) => ({
  faultAt: 46,
  recoveryAt: 97,
  fault: { type: "echo_observed" },
  heard: heardIn(100, {
    assistant: [
      [0, first(booked.audio, 10)],
      [20, first(answer.audio, 24)],
      [75, first(next.audio, 15)],
    ],
    caller: [
      [35, returned],
      [60, first(side, 10)],
      [85, spoken],
    ],
  }),
});

test("an echo is judged with the Worker's own detector", () => {
  const echo = first(echoOf(answer.audio), 10);
  const parts = echoed(echo);
  const echoes = parts.heard.packets.filter(({ speech }) => speech?.likelyEcho);
  assert.ok(echoes.length >= 5, `${echoes.length} echo frames`);
  for (const { arrivalMs, speech } of echoes) {
    assert.ok(arrivalMs < at(46));
    assert.equal(speech.referencePlaybackIdHash, answer.playbackIdHash);
  }
  const good = judge("echo", parts);
  assert.deepEqual([good.ok, good.reason], [true, null]);

  // Somebody speaking is no echo. An echo that comes back later is no speech.
  const noEcho = judge("echo", echoed(first(side, 10)));
  assert.deepEqual([noEcho.ok, noEcho.stage], [false, "fault"]);
  const again = judge("echo", echoed(echo, first(echoOf(next.audio), 10)));
  assert.deepEqual([again.ok, again.stage], [false, "recovery"]);
});

test("the caller is known by the clip, and by saying nothing the assistant said", () => {
  const recognise = createRecogniser(clips);
  const heard = (caller) =>
    assessCallerAudio(
      capture(260, { assistant: [[0, answer.audio]], caller }),
      { sinceMs: at(20), untilMs: at(255), clipId: "side", recognise },
    );
  assert.deepEqual(heard([[30, side]]), {
    clip: "side",
    share: 1,
    repeated: 0,
    echoAssessment: "checked_non_echo",
  });
  const returned = heard([
    [30, side],
    [210, first(answer.audio, 5)],
  ]);
  assert.deepEqual(
    [returned.repeated, returned.echoAssessment],
    [5, undefined],
  );
  for (const caller of [[], [[30, clips[0].ulaw]], [[30, answer.audio]]])
    assert.equal(heard(caller).echoAssessment, undefined);
});

// ---- Stand-in for Google's geocoding answer -----------------------------------------

test("only the two addresses of the script have a place", () => {
  const places = [
    {
      placeId: "a",
      words: "松壽路20號",
      address: "甲",
      point: { lat: 1, lng: 2 },
    },
    { placeId: "b", words: "南港", address: "乙", point: { lat: 3, lng: 4 } },
  ];
  const ask = (params) => geocode(new URLSearchParams(params), places);
  assert.deepEqual(
    [
      ask({ address: "台北市松壽路20號" }).results[0].place_id,
      ask({ place_id: "b" }).results[0].geometry.location,
    ],
    ["a", { lat: 3, lng: 4 }],
  );
  for (const params of [{ address: "中央路1號" }, { place_id: "c" }, {}])
    assert.deepEqual(ask(params), { results: [], status: "ZERO_RESULTS" });
});
