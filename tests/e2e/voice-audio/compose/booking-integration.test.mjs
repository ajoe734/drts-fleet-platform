import assert from "node:assert/strict";
import { test } from "node:test";
import { digestBytes } from "../evidence/format.mjs";
import { voice } from "../faults/isolated/provider-peer.mjs";
import {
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
