import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as format from "../evidence/format.mjs";
import { createRunClock } from "./call-source.mjs";
import { nativeBoundary } from "./isolated-seat.mjs";
import {
  CALLER_STAYS_MS,
  LATE_AI,
  SEAT_TONE,
  bindConnection,
  bridgeMembers,
  byesOf,
  decodeUlaw,
  findClip,
  judgeHangup,
  judgeTwoWay,
  readRecording,
  rtpOf,
  tone,
  toneMs,
} from "./seat-audio.mjs";

// Offline. The judgement runs on the corpus clips and on tones, laid out as the
// two parties would say them after the ACK. `connect` says who hears whom, and
// both the recordings and the RTP follow from it. Nothing here is a call.

const assetRoot = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const corpus = JSON.parse(
  readFileSync(new URL("manifest.json", assetRoot), "utf8"),
).utterances.map(({ turn_id, transcoded }) => ({
  turnId: turn_id,
  sha256: transcoded.sha256,
  pcm: decodeUlaw(readFileSync(new URL(transcoded.location, assetRoot))),
}));
const clipOf = (turnId) => corpus.find((clip) => clip.turnId === turnId);
const CLIP = clipOf("utt_c04_01");
const ACK_MS = 9_000;
const LENGTH_MS = 8_000;
const digest = (pcm) =>
  createHash("sha256").update(Buffer.from(pcm.buffer)).digest("hex");
const toneOf = ({ hz, ms }) => decodeUlaw(tone(hz, ms));

/** Speech on a silent line of LENGTH_MS that starts with the ACK. */
function line(...said) {
  const pcm = new Int16Array(LENGTH_MS * 8);
  for (const [atMs, speech] of said)
    speech.forEach((sample, i) => (pcm[atMs * 8 + i] += sample));
  return pcm;
}
const mix = (streams) => {
  const pcm = new Int16Array(LENGTH_MS * 8);
  for (const stream of streams) stream.forEach((s, i) => (pcm[i] += s));
  return pcm;
};
const packets = (pcm, fromMs = ACK_MS) =>
  Array.from({ length: pcm.length / 160 }, (_, i) => ({
    atMs: fromMs + i * 20,
    pcm: pcm.subarray(i * 160, (i + 1) * 160),
  }));
/** The stretches of sound that the caller UA would keep. */
function stretches(pcm) {
  const found = [];
  let from;
  let quiet = 0;
  for (let at = 0; at < pcm.length; at += 160) {
    if (pcm.subarray(at, at + 160).some((sample) => Math.abs(sample) > 500)) {
      from ??= at;
      quiet = 0;
    } else if (from !== undefined && ++quiet === 35) {
      found.push(pcm.slice(from, at - 34 * 160));
      from = undefined;
    }
  }
  return found.map((heard) => ({ pcm: heard, sha256: digest(heard) }));
}

const SAID = {
  ai: line([100, toneOf(LATE_AI)]),
  caller: line([2_000, CLIP.pcm]),
  seat: line([5_400, toneOf(SEAT_TONE)]),
};
/** Who each party hears, by default the other one. */
function connect({ seat = ["caller"], caller = ["seat"], ...rest } = {}) {
  const heard = (names) =>
    mix(names.map((who) => (typeof who === "string" ? SAID[who] : who)));
  const atSeat = heard(seat);
  const atCaller = heard(caller);
  return {
    acknowledgedAtMs: ACK_MS,
    lateAi: {
      ...LATE_AI,
      requestedAtMs: ACK_MS + 100,
      quietUntilMs: ACK_MS + 1_900,
    },
    clip: CLIP,
    seatTone: SEAT_TONE,
    seatHeard: { pcm: atSeat, sha256: digest(atSeat) },
    callerHeard: stretches(atCaller),
    wire: { toSeat: packets(atSeat), toCaller: packets(atCaller) },
    ...rest,
  };
}
const refused = (evidence, reasons) => {
  const verdict = judgeTwoWay(evidence);
  assert.deepEqual(verdict.reasons, reasons);
  assert.equal(verdict.passed, false);
  return verdict;
};

test("each party hears what the other one said", () => {
  const evidence = connect();
  const verdict = judgeTwoWay(evidence);
  assert.deepEqual(verdict.reasons, []);
  assert.equal(verdict.passed, true);
  // The recordings are named by their digests, with what was found in them.
  assert.equal(verdict.seat_heard.recording_sha256, evidence.seatHeard.sha256);
  assert.equal(verdict.seat_heard.clip_sha256, CLIP.sha256);
  assert.equal(verdict.seat_heard.clip_share, 1);
  assert.equal(
    verdict.caller_heard.recording_sha256,
    evidence.callerHeard[0].sha256,
  );
  assert.equal(verdict.caller_heard.tone_hz, SEAT_TONE.hz);
  assert.equal(verdict.caller_heard.tone_ms, SEAT_TONE.ms);
  // Only packets that carry the other party's audio count.
  assert.equal(verdict.agentToCallerPackets, SEAT_TONE.ms / 20);
  const clipPackets = CLIP.pcm.length / 160;
  assert.ok(verdict.callerToAgentPackets > clipPackets / 2);
  assert.ok(verdict.callerToAgentPackets <= clipPackets);
});

test("a media ACK alone is not two-way audio", () => {
  const verdict = refused(connect({ seat: [], caller: [] }), [
    "seat_did_not_hear_caller",
    "no_caller_to_agent_packets",
    "caller_did_not_hear_seat",
    "no_agent_to_caller_packets",
  ]);
  // Silence is sent in packets as well. They prove nothing.
  assert.equal(verdict.callerToAgentPackets, 0);
  assert.equal(verdict.agentToCallerPackets, 0);
});

test("audio in one direction is not two-way audio", () => {
  refused(connect({ caller: [] }), [
    "caller_did_not_hear_seat",
    "no_agent_to_caller_packets",
  ]);
  refused(connect({ seat: [] }), [
    "seat_did_not_hear_caller",
    "no_caller_to_agent_packets",
  ]);
});

test("a party that hears only itself does not hear the other one", () => {
  const verdict = refused(connect({ seat: ["seat"], caller: ["caller"] }), [
    "seat_did_not_hear_caller",
    "no_caller_to_agent_packets",
    "seat_heard_itself",
    "caller_did_not_hear_seat",
    "no_agent_to_caller_packets",
    "caller_heard_itself",
  ]);
  assert.equal(verdict.callerToAgentPackets, 0);
  assert.equal(verdict.agentToCallerPackets, 0);
  // Neither does an echo in one direction pass for the other direction.
  refused(connect({ seat: ["seat"] }), [
    "seat_did_not_hear_caller",
    "no_caller_to_agent_packets",
    "seat_heard_itself",
  ]);
  refused(connect({ caller: ["caller"] }), [
    "caller_did_not_hear_seat",
    "no_agent_to_caller_packets",
    "caller_heard_itself",
  ]);
  // This line has no acoustic path, so an echo is a fault even beside the rest.
  refused(connect({ seat: ["caller", "seat"] }), ["seat_heard_itself"]);
  refused(connect({ caller: ["seat", "caller"] }), ["caller_heard_itself"]);
  // So is a part of an echo.
  const part = line([2_000, CLIP.pcm.subarray(0, CLIP.pcm.length / 2)]);
  refused(connect({ caller: ["seat", part] }), ["caller_heard_itself"]);
});

test("two-way audio without the media ACK is not a connected handoff", () => {
  for (const acknowledgedAtMs of [undefined, null, Number.NaN])
    assert.ok(refused(connect({ acknowledgedAtMs }), ["no_media_ack"]));
});

test("AI audio that arrives after the ACK is found on either side", () => {
  // Heard at once: also a sound while nobody spoke.
  refused(connect({ caller: ["seat", "ai"] }), [
    "caller_heard_late_ai",
    "sound_in_quiet_window",
  ]);
  refused(connect({ seat: ["caller", "ai"] }), [
    "seat_heard_late_ai",
    "sound_in_quiet_window",
  ]);
  // Held back and heard after the talk.
  const held = line([7_000, toneOf({ ...LATE_AI, ms: 200 })]);
  refused(connect({ caller: ["seat", held] }), ["caller_heard_late_ai"]);
  refused(connect({ seat: ["caller", held] }), ["seat_heard_late_ai"]);
  // In a recording only, or on the wire only because the UA missed it.
  const clean = connect();
  for (const [party, heard, wire] of [
    ["caller", "callerHeard", "toCaller"],
    ["seat", "seatHeard", "toSeat"],
  ]) {
    const other = party === "caller" ? "seat" : "caller";
    const leaked = connect({ [party]: [other, held] });
    const reasons = [`${party}_heard_late_ai`];
    refused({ ...clean, [heard]: leaked[heard] }, reasons);
    refused(
      { ...clean, wire: { ...clean.wire, [wire]: leaked.wire[wire] } },
      reasons,
    );
  }
  // An older prompt has another pitch, and is still no silence.
  const prompt = line([300, toneOf({ hz: 450, ms: 400 })]);
  refused(connect({ caller: ["seat", prompt] }), ["sound_in_quiet_window"]);
});

test("late AI audio that was not sent, or not waited for, proves nothing", () => {
  const { lateAi } = connect();
  for (const change of [
    null,
    { ...lateAi, requestedAtMs: ACK_MS - 1 },
    { ...lateAi, quietUntilMs: lateAi.requestedAtMs + LATE_AI.ms - 1 },
  ])
    refused(connect({ lateAi: change }), ["late_ai_not_sent"]);
});

test("another clip, another tone or a fragment is not what the other one said", () => {
  // The clip that VA-H08 itself plays, still in some buffer.
  const old = line([1_950, clipOf("utt_h08_01").pcm.subarray(0, 6_000 * 8)]);
  refused(connect({ seat: [old] }), [
    "seat_did_not_hear_caller",
    "no_caller_to_agent_packets",
  ]);
  const half = CLIP.pcm.slice(0, CLIP.pcm.length / 2);
  const verdict = refused(connect({ seat: [line([2_000, half])] }), [
    "seat_did_not_hear_caller",
  ]);
  assert.ok(verdict.callerToAgentPackets > 0);
  refused(connect({ caller: [line([5_400, toneOf({ hz: 700, ms: 1500 })])] }), [
    "caller_did_not_hear_seat",
    "no_agent_to_caller_packets",
  ]);
  refused(
    connect({ caller: [line([5_400, toneOf({ ...SEAT_TONE, ms: 1000 })])] }),
    ["caller_did_not_hear_seat"],
  );
});

test("recordings and packets each have to show both directions", () => {
  const { wire } = connect();
  const silent = connect({ seat: [], caller: [] });
  refused(connect({ wire: { ...wire, toSeat: silent.wire.toSeat } }), [
    "no_caller_to_agent_packets",
  ]);
  refused(connect({ wire: { ...wire, toCaller: [] } }), [
    "no_agent_to_caller_packets",
  ]);
  refused(connect({ seatHeard: silent.seatHeard }), [
    "seat_did_not_hear_caller",
  ]);
  refused(connect({ callerHeard: [] }), ["caller_did_not_hear_seat"]);
  // Audio from before the ACK does not count, whatever it carries.
  refused(
    connect({
      wire: {
        toSeat: packets(mix([SAID.caller]), ACK_MS - LENGTH_MS),
        toCaller: packets(mix([SAID.seat]), ACK_MS - LENGTH_MS),
      },
    }),
    ["no_caller_to_agent_packets", "no_agent_to_caller_packets"],
  );
});

test("the clip is found after what a jitter buffer does to it, and no other clip is", () => {
  const { pcm } = CLIP;
  // One frame lost early, one inserted late.
  const heard = Int16Array.from([
    ...pcm.subarray(0, 4_000),
    ...pcm.subarray(4_160, 16_000),
    ...new Int16Array(160),
    ...pcm.subarray(16_000),
  ]);
  const found = findClip(line([1_000, heard]), pcm);
  assert.ok(found.share >= 0.8 && found.share < 1, String(found.share));
  // Half as loud is still the same clip.
  assert.equal(findClip(line([500, pcm.map((s) => s / 2)]), pcm).share, 1);
  // Its pieces in another order are not.
  const third = Math.floor(pcm.length / 480) * 160;
  const shuffled = Int16Array.from([
    ...pcm.subarray(2 * third),
    ...pcm.subarray(third, 2 * third),
    ...pcm.subarray(0, third),
  ]);
  assert.ok(findClip(shuffled, pcm).share < 0.8);
  for (const other of corpus.filter(({ sha256 }) => sha256 !== CLIP.sha256)) {
    const { share } = findClip(other.pcm, pcm);
    assert.ok(share < 0.2, `${other.turnId}: ${share}`);
    for (const { hz } of [SEAT_TONE, LATE_AI])
      assert.ok(toneMs(other.pcm, hz) < 60, `${other.turnId}: ${hz} Hz`);
  }
  assert.deepEqual(findClip(new Int16Array(), pcm), {
    share: 0,
    likeness: 0,
    positions: [],
  });
});

// ---- the attempt ------------------------------------------------------------

const hashId = (domain, value) =>
  createHash("sha256").update(`${domain}\0${value}`).digest("hex");
const HANDOFF = "handoff-1";
const entered = (bridge, channel) =>
  JSON.stringify({
    type: "ChannelEnteredBridge",
    bridge: { id: bridge },
    channel: { id: channel },
  });
function attempt() {
  const fields = {
    attemptIdHash: hashId("handoff_attempt", `${HANDOFF}/1`),
    leaseIdHash: hashId("lease", `${HANDOFF}/1/1`),
    ownerIdHash: hashId("owner", "agent-1"),
  };
  const agentChannelIdHash = hashId("channel", "seat-channel");
  return {
    recording: [
      { type: "bridge_join", atMs: 10, bridgeIdHash: hashId("bridge", "b1") },
      { type: "handoff_requested", atMs: 20, ...fields },
      { type: "handoff_connected", atMs: 30, ...fields, agentChannelIdHash },
      { type: "handoff_media_ack", atMs: 40, ...fields, agentChannelIdHash },
    ],
    completion: {
      handoffId: HANDOFF,
      bridgeAttempt: 1,
      agentId: "agent-1",
      proof: {
        carrierChannelId: "caller-channel",
        agentChannelId: "seat-channel",
        relayChannelId: "relay-channel",
        bridgeId: "b2",
      },
    },
    members: bridgeMembers([
      JSON.stringify({
        type: "StasisStart",
        channel: { id: "caller-channel" },
      }),
      entered("b1", "caller-channel"),
      entered("b1", "caller-media"),
      entered("b2", "seat-channel"),
      entered("b2", "relay-channel"),
    ]),
    callerChannelId: "caller-channel",
    hashId,
    packets: { callerToAgentPackets: 5, agentToCallerPackets: 7 },
  };
}

test("the connection names the channels and bridges of the one connected attempt", () => {
  const { attemptIdHash, connection, reasons } = bindConnection(attempt());
  assert.deepEqual(reasons, []);
  assert.equal(attemptIdHash, hashId("handoff_attempt", `${HANDOFF}/1`));
  assert.deepEqual(connection, {
    endpoint: "agent_simulator",
    agentChannelIdHash: hashId("channel", "seat-channel"),
    relayChannelIdHash: hashId("channel", "relay-channel"),
    callerBridgeIdHash: hashId("bridge", "b1"),
    bridgeIdHash: hashId("bridge", "b2"),
    leaseIdHash: hashId("lease", `${HANDOFF}/1/1`),
    ownerIdHash: hashId("owner", "agent-1"),
    answeredMs: 30,
    mediaAcknowledgedMs: 40,
    callerToAgentPackets: 5,
    agentToCallerPackets: 7,
  });
  // The same fields and rules as the format, which keeps `connection` to
  // itself. Only the reference into the controlled store is missing here.
  const source = readFileSync(
    new URL("../evidence/format.mjs", import.meta.url),
    "utf8",
  );
  const [, block] = /connection: shape\(\{([^}]*)\}\)/u.exec(source);
  const fields = [...block.matchAll(/(\w+): (\w+)(\([^)]*\))?,/gu)];
  assert.deepEqual(
    fields.map(([, name]) => name).filter((name) => name !== "mediaAck"),
    Object.keys(connection),
  );
  for (const [, name, rule] of fields) {
    if (name === "mediaAck" || name === "endpoint") continue;
    format[rule](connection[name], name);
  }
  assert.match(block, /endpoint: oneOf\("agent_simulator", /u);
});

test("an identity from another attempt, channel or bridge is refused", () => {
  const cases = {
    another_attempt: [
      (it) => (it.recording[3].attemptIdHash = hashId("handoff_attempt", "x")),
      (it) => (it.recording[1].attemptIdHash = hashId("handoff_attempt", "x")),
      (it) => (it.recording[3].leaseIdHash = hashId("lease", "x")),
      (it) => (it.recording[2].ownerIdHash = hashId("owner", "x")),
      (it) => (it.completion.bridgeAttempt = 2),
      (it) => (it.completion.handoffId = "handoff-2"),
      (it) => (it.completion.agentId = "agent-2"),
    ],
    another_channel: [
      (it) => (it.recording[2].agentChannelIdHash = hashId("channel", "x")),
      (it) => (it.recording[3].agentChannelIdHash = hashId("channel", "x")),
      (it) => (it.completion.proof.carrierChannelId = "x"),
    ],
    another_bridge: [
      (it) => (it.recording[0].bridgeIdHash = hashId("bridge", "x")),
      (it) => (it.completion.proof.bridgeId = "b1"),
      (it) => (it.completion.proof.bridgeId = "b3"),
      (it) => (it.completion.proof.relayChannelId = "x"),
      (it) => it.members.get("b2").add("caller-channel"),
      (it) => it.members.get("b2").add("somebody-else"),
      (it) => it.members.get("b2").delete("relay-channel"),
      (it) => it.members.get("b1").add("somebody-else"),
      (it) => it.members.set("b3", new Set(["seat-channel"])),
      (it) => it.members.set("b3", new Set(["relay-channel"])),
      (it) => it.members.set("b3", new Set(["caller-channel"])),
      // Each in one bridge of two, but not in the same one.
      (it) => {
        it.members.set("b2", new Set(["seat-channel", "x"]));
        it.members.set("b3", new Set(["relay-channel", "y"]));
      },
      (it) => {
        it.members.set("b2", new Set(["relay-channel", "x"]));
        it.members.set("b3", new Set(["seat-channel", "y"]));
      },
      (it) => it.members.clear(),
    ],
    acknowledged_before_the_answer: [(it) => (it.recording[2].atMs = 40)],
    no_single_connected_attempt: [
      (it) => it.recording.splice(3, 1),
      (it) => it.recording.splice(2, 1),
      (it) => it.recording.push(it.recording[3]),
      (it) => (it.completion = undefined),
    ],
    "connection.callerToAgentPackets:invalid_integer": [
      (it) => (it.packets.callerToAgentPackets = 0),
    ],
    "connection.agentToCallerPackets:invalid_integer": [
      (it) => (it.packets.agentToCallerPackets = 0),
    ],
  };
  for (const [reason, changes] of Object.entries(cases))
    for (const [i, change] of changes.entries()) {
      const changed = attempt();
      change(changed);
      assert.deepEqual(
        bindConnection(changed).reasons,
        [reason],
        `${reason} ${i}`,
      );
    }
});

// ---- the end of the call ----------------------------------------------------

const bye = (from, to, atMs, answered = true) => ({ atMs, from, to, answered });
const callerFirst = () => ({
  first: "caller",
  byes: [bye("caller", "pbx", 1_000), bye("pbx", "seat", 1_020)],
  drops: [{ leg: "caller", accepted: true }],
  callerLeftAtMs: 1_010,
  remaining: { channels: 0, bridges: 0 },
});
const seatFirst = () => ({
  first: "seat",
  byes: [
    bye("seat", "pbx", 1_000),
    bye("caller", "pbx", 1_000 + CALLER_STAYS_MS),
  ],
  drops: [{ leg: "agent", accepted: true }],
  callerLeftAtMs: 1_010 + CALLER_STAYS_MS,
  remaining: { channels: 0, bridges: 0 },
});

test("whoever hangs up, the other side is told or stays, once and with nothing left", () => {
  for (const ended of [callerFirst(), seatFirst()])
    assert.deepEqual(judgeHangup(ended), { passed: true, reasons: [] });
  const cases = [
    [callerFirst, "seat_got_no_bye", (it) => it.byes.pop()],
    [callerFirst, "seat_got_no_bye", (it) => it.byes.reverse()],
    [callerFirst, "seat_got_no_bye", (it) => (it.byes[1].from = "seat")],
    [seatFirst, "caller_did_not_stay", (it) => (it.byes[1].from = "pbx")],
    [seatFirst, "caller_left_early", (it) => it.byes[1].atMs--],
    [seatFirst, "caller_left_early", (it) => (it.callerLeftAtMs = 1_020)],
    [seatFirst, "caller_left_early", (it) => (it.callerLeftAtMs = null)],
  ];
  for (const ended of [callerFirst, seatFirst])
    cases.push(
      [ended, "bye_not_answered", (it) => (it.byes[1].answered = false)],
      [ended, "hangup_not_reported_once", (it) => it.drops.pop()],
      [ended, "hangup_not_reported_once", (it) => it.drops.push(it.drops[0])],
      [ended, "hangup_not_reported_once", (it) => (it.drops[0].leg = "x")],
      [
        ended,
        "hangup_not_reported_once",
        (it) => (it.drops[0].accepted = false),
      ],
      [ended, "pbx_resources_remain", (it) => it.remaining.channels++],
      [ended, "pbx_resources_remain", (it) => it.remaining.bridges++],
    );
  for (const [ended, reason, change] of cases) {
    const changed = ended();
    change(changed);
    const verdict = judgeHangup(changed);
    assert.deepEqual(verdict, { passed: false, reasons: [reason] });
  }
  // The seat's own hangup reported as the caller's is the wrong report.
  assert.deepEqual(
    judgeHangup({ ...seatFirst(), drops: callerFirst().drops }).reasons,
    ["hangup_not_reported_once"],
  );
});

// ---- the capture ------------------------------------------------------------

test("RTP is told apart by the port of the UA, and a resent packet counts once", () => {
  const ports = { caller: 16000, seat: 16004 };
  const row = (source, target, sequence, payload = "ff:7f") => [
    "100.5",
    String(source),
    String(target),
    "0xabc",
    String(sequence),
    payload,
  ];
  const legs = rtpOf(
    [
      row(16012, 16004, 1, "00:80"),
      row(16012, 16004, 1, "00:80"),
      row(16010, 16000, 1),
      row(16000, 16010, 1),
      row(16004, 16012, 1),
      row(16004, 16012, 2),
      row(16018, 16019, 1),
    ],
    ports,
    (epochMs) => epochMs - 100_000,
  );
  const count = Object.entries(legs).map(([leg, { length }]) => [leg, length]);
  assert.deepEqual(Object.fromEntries(count), {
    toSeat: 1,
    toCaller: 1,
    fromSeat: 2,
    fromCaller: 1,
  });
  assert.equal(legs.toSeat[0].atMs, 500);
  assert.deepEqual([...legs.toSeat[0].pcm], [-32124, 32124]);
});

test("a BYE counts once and is answered only by the 200 of its own dialog", () => {
  const ports = { pbx: 15060, caller: 15061, seat: 15071 };
  const rows = [
    ["1.000", "15061", "15060", "BYE", "", "dialog-a"],
    ["1.500", "15061", "15060", "BYE", "", "dialog-a"],
    ["1.510", "15060", "15061", "", "200", "dialog-a"],
    ["1.520", "15060", "15071", "BYE", "", "dialog-b"],
    ["1.530", "15071", "15060", "", "481", "dialog-b"],
    ["1.540", "15061", "15060", "", "200", "dialog-b"],
  ];
  assert.deepEqual(
    byesOf(rows, ports, (epochMs) => epochMs - 1000),
    [bye("caller", "pbx", 0), bye("pbx", "seat", 520, false)],
  );
});

// ---- the seat UA ------------------------------------------------------------

// The real seat_ua.py runs here on a stand-in for the PJSUA2 library, which has
// no wheel in CI. run-isolated.sh covers the same path with the real one.
const PJSUA2 = String.raw`
import os, struct
from types import SimpleNamespace
from unittest.mock import MagicMock

PJMEDIA_TYPE_AUDIO, PJSUA_CALL_MEDIA_ACTIVE = 1, 1
PJSIP_INV_STATE_CONFIRMED, PJSIP_INV_STATE_DISCONNECTED = 5, 6
PJSIP_SC_RINGING, PJSIP_SC_OK = 180, 200
PJMEDIA_FRAME_TYPE_AUDIO, PJMEDIA_FORMAT_L16, PJMEDIA_SRTP_DISABLED, PJSIP_TRANSPORT_UDP = 1, 2, 0, 1
EpConfig = TransportConfig = AccountConfig = MediaFormatAudio = MagicMock
CallOpParam = lambda *_: SimpleNamespace(statusCode=0)
Error = type("Error", (Exception,), {})
# A frame, then one that never arrived, then another frame.
HEARD = [(1, 1000), (0, 0), (1, -2000)]
calls, ports, sent = [], [], open(os.environ["FAKE_SENT"], "wb")

class Buffer:
    def __init__(self, data): self.data = data
    def assign_from_bytes(self, data): self.data = bytes(data)
    def copy_to_bytearray(self, target): target[:] = self.data

class AudioMediaPort:
    def createPort(self, *_): ports.append(self)
    def startTransmit(self, _): self.started = True

class Account:
    def create(self, _): accounts.append(self)
    def shutdown(self): pass
accounts = []

class Call:
    state, media = 1, []
    def __init__(self, *_): calls.append(self)
    def answer(self, options):
        if options.statusCode == PJSIP_SC_OK:
            self.state = PJSIP_INV_STATE_CONFIRMED
            self.media = [SimpleNamespace(type=1, status=1)]
            self.onCallMediaState(None)
    def getInfo(self):
        return SimpleNamespace(state=self.state, lastStatusCode=200, callIdString="call", media=self.media)
    def getAudioMedia(self, _): return MagicMock()
    def isActive(self): return self.state != PJSIP_INV_STATE_DISCONNECTED
    def hangup(self, _): self.state = PJSIP_INV_STATE_DISCONNECTED

class Endpoint:
    def __getattr__(self, _): return MagicMock()
    def libVersion(self): return SimpleNamespace(full="2.17")
    def codecEnum2(self): return [SimpleNamespace(codecId="PCMU/8000/1")]
    def libHandleEvents(self, _):
        if not calls: return accounts[0].onIncomingCall(SimpleNamespace(callId=7))
        calls[0].onCallState(None)
        if ports and calls[0].isActive() and getattr(ports[0], "started", False):
            frame = SimpleNamespace(type=0, size=320, buf=Buffer(b""))
            ports[0].onFrameRequested(frame)
            sent.write(frame.buf.data)
            kind, value = HEARD.pop(0) if HEARD else (1, 0)
            data = struct.pack("<160h", *[value] * 160)
            ports[0].onFrameReceived(SimpleNamespace(type=kind, size=320, buf=Buffer(data)))
    def libDestroy(self): print("library noise", flush=True); sent.close()
`;

function startSeat(t, directory) {
  const library = mkdtempSync(join(tmpdir(), "seat-ua-"));
  t.after(() => rmSync(library, { recursive: true, force: true }));
  writeFileSync(join(library, "pjsua2.py"), PJSUA2);
  if (directory) mkdirSync(join(library, directory));
  const variables = {
    PYTHONPATH: library,
    FAKE_SENT: join(library, "sent.pcm"),
  };
  const before = Object.keys(variables).map((name) => [
    name,
    process.env[name],
  ]);
  Object.assign(process.env, variables);
  const seat = nativeBoundary().startSeat(
    createRunClock(),
    directory && join(library, directory),
  );
  for (const [name, value] of before)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  return { seat, library };
}

test("the seat UA says the tone it is told to, and keeps all that it hears", async (t) => {
  const { seat, library } = startSeat(t, "kept");
  await seat.until("ringing");
  seat.answer();
  await seat.until("answered");
  seat.play({ hz: SEAT_TONE.hz, ms: 100 });
  await seat.until("played");
  seat.hangup();
  await seat.until("ended");
  assert.deepEqual(await seat.close(), { code: 0 });
  const types = seat.frames.map(({ type }) => type);
  assert.deepEqual(types, [
    "listening",
    "ringing",
    "answered",
    "played",
    "recorded",
    "ended",
  ]);

  const [played, recorded] = seat.frames.slice(3);
  assert.equal(played.hz, SEAT_TONE.hz);
  assert.ok(played.startedAtMs <= played.atMs);
  const heard = readRecording(recorded.path, recorded.sha256);
  assert.equal(recorded.path, join(library, "kept", "seat-heard.wav"));
  assert.equal(recorded.duration_ms, heard.length / 8);
  // What did not arrive is silence, so the time of the rest stays right.
  assert.deepEqual(
    [0, 159, 160, 319, 320, 480].map((i) => heard[i]),
    [1000, 1000, 0, 0, -2000, 0],
  );
  assert.throws(() => readRecording(recorded.path, "0".repeat(64)));

  const said = readFileSync(join(library, "sent.pcm"));
  const pcm = new Int16Array(
    said.buffer.slice(said.byteOffset, said.byteOffset + said.length),
  );
  assert.equal(toneMs(pcm, SEAT_TONE.hz), 100);
  // 5 frames of it, and silence in all the others.
  let audible = 0;
  for (let at = 0; at < pcm.length; at += 160)
    if (pcm.subarray(at, at + 160).some((sample) => sample !== 0)) audible++;
  assert.equal(audible, 5);
});

test("without a directory the seat UA answers and keeps nothing", async (t) => {
  const { seat } = startSeat(t);
  await seat.until("ringing");
  seat.answer();
  await seat.until("answered");
  assert.deepEqual(await seat.close(), { code: 0 });
  assert.equal(seat.seen("recorded"), false);
});
