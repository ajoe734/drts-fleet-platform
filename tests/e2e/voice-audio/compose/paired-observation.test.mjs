import assert from "node:assert/strict";
import { test } from "node:test";
import { voice } from "../faults/isolated/provider-peer.mjs";
import {
  pairedObservation,
  readbackTimeoutObservation,
} from "./paired-observation.mjs";

function packet(i, atUs, overrides = {}) {
  return {
    version: 2,
    direction: "caller",
    payloadType: 0,
    ssrc: 17,
    sequenceNumber: (65535 + i) & 0xffff,
    timestamp: (0xffffffff - 159 + 160 * i) >>> 0,
    payload: new Uint8Array(160),
    atUs,
    ...overrides,
  };
}
const end = {
  type: "StasisEnd",
  channel: { id: "test-carrier" },
  asterisk_id: "test-pbx",
};
const inspect = (packets, events = [], snapshot) =>
  pairedObservation(
    { callId: "test-dialog", packets },
    events,
    "test-carrier",
    "test-pbx",
    snapshot,
  );
const unknown = {
  caller: null,
  callee: null,
  sameCarrierEnds: null,
  closureSeen: null,
  recordingWork: null,
  completed: null,
  orderBound: null,
  evidenceSeen: null,
};

test("both RTP clocks wrap and interleaved directions keep independent UTC gaps", () => {
  const a = 5631,
    b = 805933;
  const result = inspect([
    packet(0, a),
    packet(0, a + 14567, { direction: "callee" }),
    packet(1, a + 34568, { direction: "callee" }),
    packet(1, a + 108465),
    packet(2, a + 108786),
    packet(88, b),
    packet(89, b + 46548),
  ]);
  assert.deepEqual(result.caller, {
    pairs: 3,
    peakUs: 108465,
    gaps: 2,
    emptySlots: 5,
    longest: 4,
  });
  assert.deepEqual(result.callee, {
    pairs: 1,
    peakUs: 20001,
    gaps: 0,
    emptySlots: 0,
    longest: 0,
  });
});

test("a full UTC slot counts only once its end is reached", () => {
  const first = packet(0, 19999);
  assert.equal(inspect([first, packet(1, 39999)]).caller.emptySlots, 0);
  assert.equal(inspect([first, packet(1, 40000)]).caller.emptySlots, 1);
});

for (const [name, change] of Object.entries({
  "SSRC switch": { ssrc: 18 },
  "missing SSRC": { ssrc: undefined },
  "foreign dialog": { callId: "other" },
  "invalid version": { version: 1 },
  "non-PCMU": { payloadType: 8 },
  "short payload": { payload: Buffer.alloc(159) },
  "fake payload": { payload: { length: 160, byteLength: 160 } },
  "missing payload": { payload: undefined },
  "duplicate sequence": { sequenceNumber: 65535 },
  "sequence gap": { sequenceNumber: 1 },
  "out-of-range sequence": { sequenceNumber: 65536 },
  "coerced sequence": { sequenceNumber: "0" },
  "timestamp jump": { timestamp: 1 },
  "out-of-range timestamp": { timestamp: 0x100000000 },
  "fractional timestamp": { timestamp: 0.5 },
  "out-of-order capture": { atUs: 1 },
  "unsafe instant": { atUs: 2 ** 53 },
  "missing instant": { atUs: undefined },
})) {
  test("non-comparable media does not prove zero gaps: " + name, () => {
    const result = inspect([packet(0, 10), packet(1, 108475, change)]);
    assert.deepEqual(result.caller, {
      pairs: 0,
      peakUs: null,
      gaps: null,
      emptySlots: null,
      longest: null,
    });
    assert.equal(result.callee, null);
  });
}

test("telephone events break only the affected direction, then PCMU resumes", () => {
  const reverse = { direction: "callee" };
  const result = inspect([
    packet(0, 0),
    packet(0, 0, reverse),
    packet(1, 20000, { payloadType: 101, payload: new Uint8Array(4) }),
    packet(1, 60000, reverse),
    packet(1, 120000),
    packet(2, 140000),
  ]);
  assert.deepEqual(result.caller, {
    pairs: 1,
    peakUs: 20000,
    gaps: 0,
    emptySlots: 0,
    longest: 0,
  });
  assert.deepEqual(result.callee, {
    pairs: 1,
    peakUs: 60000,
    gaps: 1,
    emptySlots: 2,
    longest: 2,
  });
});

test("unknown direction, malformed packets and foreign dialogs break adjacency", () => {
  for (const other of [
    null,
    packet(1, 20000, { direction: "agent" }),
    packet(1, 20000, { callId: "other" }),
  ])
    assert.equal(
      inspect([packet(0, 0), other, packet(1, 100000)]).caller.pairs,
      0,
    );
});

test("counts duplicate ends on the original carrier at the same PBX only", () => {
  const elsewhere = [
    { ...end, channel: { id: "agent-leg" } },
    { ...end, channel: { id: "next-call" } },
    { ...end, asterisk_id: "different-pbx" },
    { ...end, type: "StasisStart" },
  ];
  assert.equal(inspect([], elsewhere).sameCarrierEnds, 0);
  assert.equal(inspect([], [...elsewhere, end, end]).sameCarrierEnds, 2);
  assert.equal(inspect([], []).sameCarrierEnds, 0);
  assert.equal(
    inspect([], [{ ...end, asterisk_id: null }]).sameCarrierEnds,
    null,
  );
  assert.equal(inspect([], [{ ...end, channel: {} }]).sameCarrierEnds, null);
  for (const missing of [null, undefined, 1, "", " "]) {
    assert.equal(
      pairedObservation(null, [end], missing, "test-pbx").sameCarrierEnds,
      null,
    );
    assert.equal(
      pairedObservation(null, [end], "test-carrier", missing).sameCarrierEnds,
      null,
    );
  }
});

test("no observation, no closure, incomplete storage and completed storage differ", () => {
  assert.deepEqual(pairedObservation(), unknown);
  assert.deepEqual(pairedObservation({ packets: [] }, null, "a", "b"), unknown);
  for (const snapshot of [
    {
      closureSeen: false,
      recordingWork: "missing",
      completed: false,
      orderBound: null,
      evidenceSeen: false,
    },
    {
      closureSeen: true,
      recordingWork: "pending",
      completed: false,
      orderBound: false,
      evidenceSeen: false,
    },
    {
      closureSeen: true,
      recordingWork: "completed",
      completed: true,
      orderBound: true,
      evidenceSeen: true,
    },
  ])
    assert.deepEqual(inspect([], [end], snapshot), {
      ...unknown,
      sameCarrierEnds: 1,
      ...snapshot,
    });
});

test("invalid values, inherited flags and failing accessors cannot replace the first error", () => {
  const snapshot = Object.create({ closureSeen: true });
  snapshot.completed = "true";
  snapshot.recordingWork = "private";
  snapshot.evidenceSeen = 1;
  Object.defineProperty(snapshot, "orderBound", {
    get() {
      throw Error("private");
    },
  });
  const call = {
    get packets() {
      throw Error("private");
    },
  };
  assert.deepEqual(
    pairedObservation(call, [null], "a", "b", snapshot),
    unknown,
  );
  assert.deepEqual(
    pairedObservation(call, [end], "test-carrier", "test-pbx", {
      completed: false,
    }),
    {
      ...unknown,
      sameCarrierEnds: 1,
      completed: false,
    },
  );
});

test("only counts, booleans and known states survive, with no audio, identifiers or error text", () => {
  const payload = Buffer.alloc(160, "private");
  const snapshot = {
    closureSeen: false,
    evidenceRef: "private",
    error: "private",
  };
  const result = inspect(
    [packet(0, 0, { payload }), packet(1, 20000, { payload })],
    [{ ...end, text: "private" }],
    snapshot,
  );
  snapshot.closureSeen = true;
  assert.deepEqual(result, {
    ...unknown,
    caller: { pairs: 1, peakUs: 20000, gaps: 0, emptySlots: 0, longest: 0 },
    sameCarrierEnds: 1,
    closureSeen: false,
  });
});

const noTiming = {
  readbackLastToByeUs: null,
  speechEndedMs: null,
  ackMs: null,
  awaitingMs: null,
};

function timeoutCall() {
  const marker = voice("readback");
  const packets = Array.from({ length: marker.length / 160 }, (_, i) =>
    packet(i, 5000 + i * 20000, {
      direction: "callee",
      payload: marker.subarray(i * 160, (i + 1) * 160),
    }),
  );
  return {
    callId: "test-dialog",
    packets,
    afterBye: 0,
    byeUs: packets.at(-1).atUs + 47216,
  };
}

test("a complete return marker before BYE proves no UA, ACK or DB time", () => {
  const call = timeoutCall();
  const result = readbackTimeoutObservation(() => call, call.callId, {
    prefixFrames: 100,
  });
  assert.deepEqual(result, { ...noTiming, readbackLastToByeUs: 47216 });
});

test("unavailable capture preserves independent in-window observations only", () => {
  const timing = {
    prefixFrames: 100,
    speechEndedMs: 0,
    ackMs: 17499,
    awaitingMs: 17500,
  };
  const result = readbackTimeoutObservation(
    () => {
      throw Error("private");
    },
    "test-dialog",
    timing,
  );
  assert.deepEqual(result, { ...noTiming, speechEndedMs: 0, ackMs: 17499 });
  assert.deepEqual(
    readbackTimeoutObservation(null, null, {
      speechEndedMs: "0",
      ackMs: -1,
      get awaitingMs() {
        throw Error("private");
      },
    }),
    noTiming,
  );
});

test("wrong, partial, replayed or unbound return media has no interval", () => {
  for (const alter of [
    (c) => {
      c.callId = "other";
    },
    (c) => {
      c.packets[5].direction = "caller";
    },
    (c) => {
      c.packets[5].ssrc++;
    },
    (c) => {
      c.packets[5].sequenceNumber++;
    },
    (c) => {
      c.packets[5].timestamp++;
    },
    (c) => {
      c.packets[5].payloadType = 101;
    },
    (c) => {
      c.packets[5].payload = Buffer.alloc(160);
    },
    (c) => {
      c.packets[5].callId = "other";
    },
    (c) => {
      c.packets.pop();
    },
    (c) => {
      c.packets.push(...c.packets);
    },
    (c) => {
      c.afterBye = 1;
    },
    (c) => {
      c.byeUs = c.packets.at(-1).atUs;
    },
    (c) => {
      c.byeUs = null;
    },
  ]) {
    const call = timeoutCall();
    alter(call);
    assert.deepEqual(
      readbackTimeoutObservation(() => call, "test-dialog", {
        prefixFrames: 100,
      }),
      noTiming,
    );
  }
  const call = timeoutCall();
  assert.deepEqual(
    readbackTimeoutObservation(() => call, call.callId, { prefixFrames: 90 }),
    noTiming,
  );
});
