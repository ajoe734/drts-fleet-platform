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
import { nativeBoundary, standInVoiceApi } from "./isolated-seat.mjs";
import {
  AI_TONE,
  CALLER_STAYS_MS,
  LATE_AI,
  SEAT_TONE,
  bindConnection,
  bridgeMembers,
  byesOf,
  compareWithCases,
  decodeUlaw,
  findClip,
  judgeFailedHandoff,
  judgeHangup,
  judgeTwoWay,
  keepRecording,
  readRecording,
  rtpOf,
  seatLegsOf,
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
  const [early, late] = [0.2, 0.7].map((part) => Math.floor(pcm.length * part));
  const heard = Int16Array.from([
    ...pcm.subarray(0, early),
    ...pcm.subarray(early + 160, late),
    ...new Int16Array(160),
    ...pcm.subarray(late),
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

// ---- a handoff that failed --------------------------------------------------

const heardTone = (what) => {
  const pcm = toneOf(what);
  return { pcm, sha256: digest(pcm) };
};
const at = (fromMs, what) => packets(toneOf(what), fromMs);
const SILENT = { hz: 0, ms: 1_000 };
const report = (action, atMs, reason = null, accepted = true) => ({
  action,
  accepted,
  atMs,
  attempt: 1,
  reason,
});
const ENDED_LEG = {
  invitedAtMs: 10_000,
  rangAtMs: 10_010,
  answeredAtMs: null,
  endedAtMs: 30_000,
  ended: "cancelled",
};
const PHASE = (fromMs) => ({
  ai_said: { requestedAtMs: fromMs },
  caller_heard: [heardTone(AI_TONE)],
});
const CALLER_BYE = { atMs: 60_000, from: "caller", to: "pbx", answered: true };

/** What a clean call on each path leaves. Each mutation below breaks one part. */
const CLEAN = {
  no_answer: () => ({
    path: "no_answer",
    legs: [{ ...ENDED_LEG }],
    conduct: {
      reports: [
        report("pbx-dial-origin", 9_990),
        report("pbx-dial-failure", 30_001, "no_answer"),
      ],
      statuses: [
        { atMs: 9_000, status: "ringing" },
        { atMs: 30_001, status: "queued" },
      ],
      seatChannels: [{ id: "seat-1", from_ms: 9_980, to_ms: 30_000 }],
      relayBrokenAtMs: null,
      withdrawal: null,
    },
    failure: {
      in_call: {
        channels: [
          { name: "PJSIP/spike-endpoint-1", caller: true },
          { name: "WebSocket/1", caller: false },
        ],
        bridges: [2],
      },
      with_ai: {
        ...PHASE(31_000),
        ai_heard: { pcm: CLIP.pcm, sha256: CLIP.sha256 },
      },
    },
    seatHeard: null,
    clip: CLIP,
    wire: { toSeat: [], fromSeat: [], toCaller: at(31_050, AI_TONE) },
    byes: [{ ...CALLER_BYE }],
    remaining: { channels: 0, bridges: 0 },
  }),
  second_attempt() {
    const evidence = CLEAN.no_answer();
    const { conduct, failure } = evidence;
    evidence.path = "second_attempt";
    failure.over_at_ms = 35_000;
    failure.late = {
      at_ms: 40_100,
      replies: [{ status: 409 }, { status: 409 }],
    };
    evidence.legs.push({
      invitedAtMs: 40_000,
      rangAtMs: 40_010,
      answeredAtMs: 42_000,
      endedAtMs: 60_010,
      ended: "pbx_bye",
    });
    conduct.reports.push(
      report("pbx-dial-origin", 39_990),
      report("pbx-takeover", 42_010),
      report("pbx-completion", 42_100),
      report("pbx-media-ack", 42_200),
    );
    conduct.statuses.push({ atMs: 42_200, status: "connected" });
    conduct.seatChannels.push({ id: "seat-2", from_ms: 39_980, to_ms: 60_010 });
    evidence.wire.toSeat = at(43_000, SEAT_TONE);
    // The caller may hear the seat now. That belongs to the second attempt.
    evidence.wire.toCaller.push(...at(45_000, SEAT_TONE));
    return evidence;
  },
  relay_lost() {
    const evidence = CLEAN.no_answer();
    const { in_call, with_ai } = evidence.failure;
    evidence.path = "relay_lost";
    Object.assign(evidence.legs[0], {
      answeredAtMs: 11_000,
      endedAtMs: 11_400,
      ended: "pbx_bye",
    });
    Object.assign(evidence.conduct, {
      reports: [
        report("pbx-dial-origin", 9_990),
        report("pbx-takeover", 11_020),
        report("pbx-completion-prepare", 11_200),
        report("pbx-completion", 11_210),
        report("pbx-owner/verify", 11_250),
        report("pbx-drop", 11_410, "agent"),
      ],
      statuses: [
        { atMs: 9_000, status: "ringing" },
        { atMs: 11_020, status: "connecting" },
        { atMs: 11_410, status: "recovering" },
      ],
      relayBrokenAtMs: 11_220,
    });
    evidence.failure = {
      in_call,
      late_ai: {
        ...LATE_AI,
        requestedAtMs: 11_230,
        quietUntilMs: 17_000,
        transmitted: 0,
        discarded: 1,
      },
      caller_heard: [],
      with_ai: { ...with_ai, ...PHASE(17_100) },
    };
    const silence = new Int16Array(8_000);
    evidence.seatHeard = { pcm: silence, sha256: digest(silence) };
    Object.assign(evidence.wire, {
      toSeat: packets(silence, 11_300),
      fromSeat: at(11_010, SEAT_TONE),
      toCaller: [
        ...at(10_120, AI_TONE), // Until 11 020, when the takeover began.
        ...packets(silence, 12_000),
        ...at(17_150, AI_TONE), // The caller is with the AI again.
      ],
    });
    return evidence;
  },
  withdrawn() {
    const evidence = CLEAN.no_answer();
    evidence.path = "withdrawn";
    evidence.legs[0].endedAtMs = 13_000;
    Object.assign(evidence.conduct, {
      reports: [report("pbx-dial-origin", 9_990)],
      statuses: [
        { atMs: 9_000, status: "ringing" },
        { atMs: 12_000, status: "cancelled" },
      ],
      seatChannels: [{ id: "seat-1", from_ms: 9_980, to_ms: 13_000 }],
      withdrawal: {
        accepted: true,
        queueStatus: "bridging",
        seat_answered_before: false,
        seat_ended_before: false,
        at_ms: 12_000,
      },
    });
    evidence.failure.with_ai.ai_said.requestedAtMs = 12_500;
    evidence.failure.with_ai_afterwards = PHASE(31_000);
    evidence.wire.toCaller.push(...at(12_550, AI_TONE));
    return evidence;
  },
  withdrawn_answered() {
    const evidence = CLEAN.withdrawn();
    const { seatHeard, wire } = CLEAN.relay_lost();
    evidence.path = "withdrawn_answered";
    Object.assign(evidence.legs[0], {
      answeredAtMs: 12_050,
      endedAtMs: 12_100,
      ended: "pbx_bye",
    });
    evidence.conduct.reports.push(report("pbx-takeover", 12_060, null, false));
    evidence.seatHeard = seatHeard;
    Object.assign(evidence.wire, {
      toSeat: wire.toSeat,
      fromSeat: wire.fromSeat,
    });
    return evidence;
  },
};
const effectsOf = (caseId) =>
  JSON.parse(
    readFileSync(
      new URL(
        "../../../fixtures/voice-customer-service/cases-86.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ).cases.find(({ case_id }) => case_id === caseId).expected_effects;

test("a handoff that failed cleanly passes on each path", () => {
  for (const [path, clean] of Object.entries(CLEAN)) {
    const verdict = judgeFailedHandoff(clean());
    assert.deepEqual([path, verdict.reasons], [path, []]);
    assert.equal(verdict.passed, true);
  }
  // A seat that picked up after the withdrawal can lose its call before it speaks.
  const speechless = CLEAN.withdrawn_answered();
  speechless.wire.fromSeat = [];
  const { reasons, seat_spoke } = judgeFailedHandoff(speechless);
  assert.deepEqual([reasons, seat_spoke], [[], false]);
  // Once the AI is back, it may say what it likes.
  const later = CLEAN.relay_lost();
  later.wire.toCaller.push(...at(18_200, { hz: 300, ms: 200 }));
  assert.deepEqual(judgeFailedHandoff(later).reasons, []);
  // The old attempt may still say that it failed. The API refuses it.
  const outdated = CLEAN.withdrawn();
  outdated.conduct.reports.push(
    report("pbx-dial-failure", 13_001, "no_answer", false),
  );
  assert.deepEqual(judgeFailedHandoff(outdated).reasons, []);
  const { withdrawal_to_leg_end_seconds, seat_legs } = judgeFailedHandoff(
    CLEAN.withdrawn(),
  );
  assert.equal(withdrawal_to_leg_end_seconds, 1);
  assert.equal(seat_legs[0].rang_seconds, 2.99);
  assert.equal(
    judgeFailedHandoff(CLEAN.relay_lost()).broken_relay_to_leg_end_seconds,
    0.18,
  );
});

const add = (list, ...more) => list.push(...more);
const BROKEN = [
  // The three that the task names.
  [
    "no_answer",
    "the same failure is reported twice",
    ({ conduct }) =>
      add(conduct.reports, report("pbx-dial-failure", 30_002, "no_answer")),
    ["failure_not_reported_once"],
  ],
  [
    "withdrawn_answered",
    "the old seat leg is kept",
    ({ legs, failure }) => {
      Object.assign(legs[0], { endedAtMs: null, ended: null });
      add(failure.in_call.channels, { name: "PJSIP/seat-2", caller: false });
    },
    ["seat_leg_remains", "seat_got_no_bye"],
  ],
  [
    "relay_lost",
    "an ACK follows the failure",
    ({ conduct }) =>
      add(conduct.reports, report("pbx-media-ack", 11_500, null, false)),
    ["media_ack_after_failure"],
  ],
  // The seat.
  [
    "no_answer",
    "the seat is never called",
    (evidence) => (evidence.legs = []),
    [
      "wrong_number_of_seat_legs",
      "seat_leg_remains",
      "seat_not_withdrawn_while_ringing",
    ],
  ],
  [
    "no_answer",
    "the seat is called twice",
    ({ legs }) =>
      add(legs, { ...ENDED_LEG, invitedAtMs: 31_000, endedAtMs: 32_000 }),
    ["wrong_number_of_seat_legs"],
  ],
  [
    "second_attempt",
    "the first leg is still there when the second one begins",
    ({ legs }) => (legs[0].endedAtMs = 40_001),
    ["more_than_one_seat_leg"],
  ],
  [
    "second_attempt",
    "the PBX still holds the first channel, though its SIP leg is over",
    ({ conduct }) => (conduct.seatChannels[0].to_ms = null),
    ["more_than_one_seat_leg"],
  ],
  [
    "no_answer",
    "the seat's channel is still in the PBX",
    ({ failure }) =>
      add(failure.in_call.channels, { name: "PJSIP/seat-2", caller: false }),
    ["seat_leg_remains"],
  ],
  [
    "no_answer",
    "the seat picked up",
    ({ legs }) => (legs[0].answeredAtMs = 20_000),
    ["seat_not_withdrawn_while_ringing"],
  ],
  [
    "no_answer",
    "the INVITE failed and nothing rang",
    ({ legs }) => (legs[0].rangAtMs = null),
    ["seat_not_withdrawn_while_ringing"],
  ],
  [
    "no_answer",
    "the call to the seat ended without a CANCEL",
    ({ legs }) => (legs[0].ended = "pbx_bye"),
    ["seat_not_withdrawn_while_ringing"],
  ],
  [
    "relay_lost",
    "the seat never picked up",
    ({ legs }) => (legs[0].answeredAtMs = null),
    ["seat_got_no_bye"],
  ],
  [
    "relay_lost",
    "the seat hung up itself",
    ({ legs }) => (legs[0].ended = "seat_bye"),
    ["seat_got_no_bye"],
  ],
  [
    "no_answer",
    "the seat got a packet",
    ({ wire }) => (wire.toSeat = packets(new Int16Array(160), 20_000)),
    ["seat_got_audio"],
  ],
  // The caller and the PBX.
  [
    "no_answer",
    "the PBX hung up on the caller",
    ({ byes }) => (byes[0] = { ...CALLER_BYE, from: "pbx", to: "caller" }),
    ["caller_did_not_stay"],
  ],
  [
    "no_answer",
    "the PBX and the caller hung up on each other",
    ({ byes }) => add(byes, { ...CALLER_BYE, from: "pbx", to: "caller" }),
    ["caller_did_not_stay"],
  ],
  [
    "no_answer",
    "the caller was cut off without a BYE",
    ({ byes }) => byes.pop(),
    ["caller_did_not_stay"],
  ],
  [
    "no_answer",
    "the caller's channel is gone",
    ({ failure }) => (failure.in_call.channels[0].caller = false),
    ["caller_did_not_stay"],
  ],
  [
    "relay_lost",
    "the relay stays",
    ({ failure }) =>
      add(failure.in_call.channels, { name: "WebSocket/2", caller: false }),
    ["relay_or_bridge_remains"],
  ],
  [
    "relay_lost",
    "the seat's bridge stays",
    ({ failure }) => add(failure.in_call.bridges, 0),
    ["relay_or_bridge_remains"],
  ],
  [
    "no_answer",
    "a channel outlives the call",
    ({ remaining }) => (remaining.channels = 1),
    ["pbx_resources_remain"],
  ],
  [
    "no_answer",
    "a bridge outlives the call",
    ({ remaining }) => (remaining.bridges = 1),
    ["pbx_resources_remain"],
  ],
  // What the Worker told the API.
  [
    "no_answer",
    "the failure is not reported",
    ({ conduct }) => conduct.reports.pop(),
    ["failure_not_reported"],
  ],
  [
    "no_answer",
    "the report is refused",
    ({ conduct }) => (conduct.reports[1].accepted = false),
    ["failure_not_reported_once"],
  ],
  [
    "no_answer",
    "the report names another reason",
    ({ conduct }) => (conduct.reports[1].reason = "busy"),
    ["failure_not_reported_once"],
  ],
  [
    "no_answer",
    "a connected seat is reported as lost too",
    ({ conduct }) => add(conduct.reports, report("pbx-drop", 30_002, "agent")),
    ["failure_not_reported_once"],
  ],
  [
    "no_answer",
    "a takeover without an answer",
    ({ conduct }) =>
      add(conduct.reports, report("pbx-takeover", 20_000, null, false)),
    ["takeover_without_answer"],
  ],
  [
    "relay_lost",
    "it is published as connected for a moment",
    ({ conduct }) =>
      add(conduct.statuses, { atMs: 11_300, status: "connected" }),
    ["published_as_connected"],
  ],
  [
    "no_answer",
    "it is published as connecting while the seat only rings",
    ({ conduct }) =>
      conduct.statuses.splice(1, 0, { atMs: 9_990, status: "connecting" }),
    ["connecting_before_takeover"],
  ],
  [
    "relay_lost",
    "it is published as connecting before the seat has taken over",
    ({ conduct }) => (conduct.statuses[1].atMs = 11_019),
    ["connecting_before_takeover"],
  ],
  [
    "relay_lost",
    "the bridge was never completed",
    ({ conduct }) => conduct.reports.splice(3, 1),
    ["bridge_was_not_prepared", "fault_not_injected"],
  ],
  [
    "relay_lost",
    "the fault came before the completion",
    ({ conduct }) => (conduct.relayBrokenAtMs = 11_150),
    ["fault_not_injected"],
  ],
  [
    "relay_lost",
    "the bridge was completed without its first half",
    ({ conduct }) => conduct.reports.splice(2, 1),
    ["bridge_was_not_prepared"],
  ],
  [
    "relay_lost",
    "the loss is reported twice",
    ({ conduct }) => add(conduct.reports, report("pbx-drop", 11_420, "agent")),
    ["failure_not_reported_once"],
  ],
  [
    "relay_lost",
    "the report of the loss is refused",
    ({ conduct }) => (conduct.reports.at(-1).accepted = false),
    ["failure_not_reported_once"],
  ],
  [
    "relay_lost",
    "the loss is reported as a failed call to the seat too",
    ({ conduct }) =>
      add(conduct.reports, report("pbx-dial-failure", 11_420, "agent_ended")),
    ["failure_not_reported_once"],
  ],
  [
    "relay_lost",
    "the loss is reported for the caller",
    ({ conduct }) => (conduct.reports.at(-1).reason = "caller"),
    ["failure_not_reported_once"],
  ],
  // Who heard whom.
  [
    "relay_lost",
    "the seat never spoke, so its silence proves nothing",
    ({ wire }) => (wire.fromSeat = []),
    ["seat_did_not_speak"],
  ],
  [
    "relay_lost",
    "the seat's recording holds the AI",
    (evidence) => (evidence.seatHeard = heardTone(AI_TONE)),
    ["seat_heard_somebody"],
  ],
  [
    "relay_lost",
    "the seat was sent the caller's words",
    ({ wire }) => add(wire.toSeat, ...packets(CLIP.pcm, 11_300)),
    ["seat_heard_somebody"],
  ],
  [
    "withdrawn_answered",
    "the caller was sent the seat's words",
    ({ wire }) => add(wire.toCaller, ...at(14_010, { ...SEAT_TONE, ms: 100 })),
    ["caller_heard_seat"],
  ],
  [
    "relay_lost",
    "the caller's recording holds the seat",
    ({ failure }) => add(failure.caller_heard, heardTone(SEAT_TONE)),
    ["caller_heard_seat"],
  ],
  [
    "relay_lost",
    "the AI goes on after the takeover",
    ({ wire }) => add(wire.toCaller, ...at(11_020, { ...AI_TONE, ms: 400 })),
    ["ai_audio_after_takeover", "sound_in_quiet_window"],
  ],
  [
    "relay_lost",
    "what the AI was saying goes on once it is back",
    ({ wire }) => add(wire.toCaller, ...at(16_900, { ...AI_TONE, ms: 40 })),
    ["ai_audio_after_takeover", "sound_in_quiet_window"],
  ],
  [
    "relay_lost",
    "the AI was already silent when the takeover began",
    ({ wire }) =>
      (wire.toCaller = wire.toCaller.filter(({ atMs }) => atMs > 11_500)),
    ["ai_was_not_speaking"],
  ],
  [
    "relay_lost",
    "the AI had stopped half a second before the takeover",
    ({ wire }) =>
      (wire.toCaller = wire.toCaller.filter(
        ({ atMs }) => atMs < 10_520 || atMs > 11_500,
      )),
    ["ai_was_not_speaking"],
  ],
  [
    "relay_lost",
    "the AI began only after the takeover",
    ({ wire }) =>
      (wire.toCaller = [
        ...at(11_030, { ...AI_TONE, ms: 200 }),
        ...wire.toCaller.filter(({ atMs }) => atMs > 11_500),
      ]),
    ["ai_was_not_speaking"],
  ],
  [
    "relay_lost",
    "nobody waited until the AI audio would have been over",
    ({ failure }) => (failure.late_ai.quietUntilMs = 12_129),
    ["late_ai_not_sent"],
  ],
  [
    "relay_lost",
    "the AI audio came before the fault",
    ({ failure }) => (failure.late_ai.requestedAtMs = 11_219),
    ["late_ai_not_sent"],
  ],
  [
    "relay_lost",
    "the AI audio came only after the seat was given up",
    ({ failure }) => (failure.late_ai.requestedAtMs = 11_411),
    ["late_ai_not_sent"],
  ],
  [
    "relay_lost",
    "no AI audio was tried during the takeover",
    ({ failure }) => delete failure.late_ai,
    ["late_ai_not_sent", "sound_in_quiet_window"],
  ],
  [
    "relay_lost",
    "AI audio is heard after the failure",
    ({ failure }) => add(failure.caller_heard, heardTone(LATE_AI)),
    ["caller_heard_late_ai"],
  ],
  [
    "relay_lost",
    "something else is sent while the AI audio is due",
    ({ wire }) => add(wire.toCaller, ...at(12_500, { hz: 300, ms: 200 })),
    ["sound_in_quiet_window"],
  ],
  [
    "relay_lost",
    "the caller is left in silence after the failure",
    ({ failure, wire }) => {
      failure.with_ai.caller_heard = [];
      wire.toCaller = wire.toCaller.filter(({ atMs }) => atMs < 17_000);
    },
    ["caller_did_not_hear_ai", "no_ai_packets"],
  ],
  [
    "relay_lost",
    "the AI does not hear the caller again",
    ({ failure }) => (failure.with_ai.ai_heard = heardTone(SILENT)),
    ["ai_did_not_hear_caller"],
  ],
  [
    "no_answer",
    "the caller hears nothing of the AI",
    ({ failure }) => (failure.with_ai.caller_heard = []),
    ["caller_did_not_hear_ai"],
  ],
  [
    "withdrawn",
    "the caller hears nothing of the AI once the seat is gone",
    ({ failure }) => (failure.with_ai_afterwards.caller_heard = []),
    ["caller_did_not_hear_ai"],
  ],
  [
    "no_answer",
    "no packet carries the AI",
    ({ wire }) => (wire.toCaller = []),
    ["no_ai_packets"],
  ],
  [
    "withdrawn",
    "the caller hears nothing of the AI, neither time",
    ({ failure }) => {
      failure.with_ai.caller_heard = [];
      failure.with_ai_afterwards.caller_heard = [];
    },
    ["caller_did_not_hear_ai"],
  ],
  [
    "withdrawn",
    "the AI's packets are all from before the seat was gone",
    ({ wire }) =>
      (wire.toCaller = wire.toCaller.filter(({ atMs }) => atMs < 30_000)),
    ["no_ai_packets"],
  ],
  [
    "withdrawn",
    "the AI's packets are all from after the seat was gone",
    ({ wire }) =>
      (wire.toCaller = wire.toCaller.filter(({ atMs }) => atMs > 30_000)),
    ["no_ai_packets"],
  ],
  [
    "no_answer",
    "the AI hears something else than the caller's words",
    ({ failure }) => (failure.with_ai.ai_heard = heardTone(SEAT_TONE)),
    ["ai_did_not_hear_caller"],
  ],
  [
    "withdrawn",
    "the AI's line was not recorded",
    ({ failure }) => delete failure.with_ai.ai_heard,
    ["ai_did_not_hear_caller"],
  ],
  // The withdrawal.
  [
    "withdrawn",
    "the withdrawal was refused",
    ({ conduct }) => (conduct.withdrawal.accepted = false),
    ["not_withdrawn_while_ringing"],
  ],
  [
    "withdrawn",
    "the seat had picked up before",
    ({ conduct }) => (conduct.withdrawal.seat_answered_before = true),
    ["not_withdrawn_while_ringing"],
  ],
  [
    "withdrawn",
    "the seat had stopped ringing before",
    ({ conduct }) => (conduct.withdrawal.seat_ended_before = true),
    ["not_withdrawn_while_ringing"],
  ],
  [
    "withdrawn_answered",
    "the takeover is accepted",
    ({ conduct }) => (conduct.reports[1].accepted = true),
    ["takeover_after_withdrawal"],
  ],
  [
    "withdrawn",
    "the old attempt's failure still counts",
    ({ conduct }) =>
      add(conduct.reports, report("pbx-dial-failure", 13_001, "no_answer")),
    ["failure_accepted_after_withdrawal"],
  ],
  [
    "withdrawn",
    "the seat rings on although nobody waits any more",
    ({ legs }) => (legs[0].endedAtMs = 17_010),
    ["seat_rang_on_after_withdrawal"],
  ],
  [
    "withdrawn",
    "it goes back to the queue",
    ({ conduct }) => add(conduct.statuses, { atMs: 30_001, status: "queued" }),
    ["not_published_as_cancelled"],
  ],
  // The first attempt during the second one.
  [
    "second_attempt",
    "nothing of the first attempt came late",
    ({ failure }) => delete failure.late,
    ["late_report_not_sent", "late_report_counted"],
  ],
  [
    "second_attempt",
    "it came only after the seat had picked up",
    ({ failure }) => (failure.late.at_ms = 42_000),
    ["late_report_not_sent"],
  ],
  [
    "second_attempt",
    "only one of the two requests came late",
    ({ failure }) => failure.late.replies.pop(),
    ["late_report_not_sent"],
  ],
  [
    "second_attempt",
    "a late report is accepted",
    ({ failure }) => (failure.late.replies[1].status = 201),
    ["late_report_counted"],
  ],
  [
    "second_attempt",
    "the late event starts a takeover while the seat still rings",
    ({ conduct }) => (conduct.reports[3].atMs = 41_000),
    ["late_report_counted"],
  ],
];
for (const [path, name, change, reasons] of BROKEN)
  test(`${path}: ${name}`, () => {
    const evidence = CLEAN[path]();
    change(evidence);
    const verdict = judgeFailedHandoff(evidence);
    assert.deepEqual(verdict.reasons, reasons);
    assert.equal(verdict.passed, false);
  });

test("each expectation is quoted from cases-86.json, and a difference is not hidden", () => {
  const compare = (path, change = () => {}, connected) => {
    const evidence = CLEAN[path]();
    change(evidence);
    return compareWithCases({
      ...evidence,
      verdict: judgeFailedHandoff(evidence),
      effectsOf,
      connected,
    });
  };
  const seen = (rows) =>
    rows.map(({ case_id, effect, met }) => `${case_id}.${effect}: ${met}`);
  const connected = {
    passed: true,
    bridge_attempt: 2,
    audio: { passed: true, reasons: [] },
  };
  for (const [path, rows] of [
    [
      "no_answer",
      [
        "VA-H01.domain_and_db_receipt: true",
        "VA-H01.media_and_handoff: true",
        "VA-H04.media_and_handoff: true",
      ],
    ],
    [
      "second_attempt",
      [
        "VA-H08.tool_and_session: true",
        "VA-H08.dialogue_and_audio: true",
        "VA-H08.domain_and_db_receipt: null",
      ],
    ],
    [
      "relay_lost",
      [
        "VA-H07.dialogue_and_audio: true",
        "VA-H07.dialogue_and_audio: null",
        "VA-H07.dialogue_and_audio: true",
        "VA-H07.tool_and_session: true",
        "VA-H07.tool_and_session: true",
        "VA-H07.domain_and_db_receipt: null",
        "VA-H07.media_and_handoff: true",
      ],
    ],
    [
      "withdrawn",
      [
        "VA-H05.tool_and_session: null",
        "VA-H05.media_and_handoff: true",
        "VA-H06.media_and_handoff: true",
      ],
    ],
  ]) {
    const found = compare(path, undefined, connected);
    assert.deepEqual(seen(found), rows);
    for (const { case_id, effect, expected } of found) {
      assert.ok(expected.length > 0);
      assert.equal(expected, effectsOf(case_id)[effect]);
    }
  }
  // It follows from what happened: other facts give another row.
  const [early] = compare("no_answer", ({ conduct }) =>
    conduct.statuses.splice(1, 0, { atMs: 9_990, status: "connecting" }),
  );
  assert.equal(early.met, false);
  const forgotten = compare("relay_lost", ({ conduct, failure }) => {
    conduct.statuses.at(-1).status = "queued";
    failure.with_ai.caller_heard = [];
  });
  assert.deepEqual(
    forgotten.map(({ met }) => met),
    [false, null, true, false, true, null, true],
  );
  const unchanged = compare("relay_lost", ({ conduct }) =>
    conduct.statuses.pop(),
  );
  assert.equal(unchanged[3].met, false);
  assert.deepEqual(
    compare("withdrawn", ({ legs }) => (legs[0].endedAtMs = 30_000)).map(
      ({ met }) => met,
    ),
    [null, false, false],
  );
  assert.deepEqual(
    compare("withdrawn_answered", ({ conduct }) => {
      conduct.reports.at(-1).accepted = true;
    }).map(({ met }) => met),
    [null, false, false],
  );
});

test("each call to the seat is read from its own SIP dialog", () => {
  const PORTS = { pbx: 15060, caller: 15061, seat: 15071 };
  const rows = [
    [1, 15060, 15071, "INVITE", "", "a", "INVITE"],
    [1.1, 15060, 15071, "INVITE", "", "a", "INVITE"], // Sent again.
    [1.2, 15071, 15060, "", "180", "a", "INVITE"],
    [21, 15060, 15071, "CANCEL", "", "a", "CANCEL"],
    [21.01, 15071, 15060, "", "200", "a", "CANCEL"],
    [21.02, 15071, 15060, "", "487", "a", "INVITE"],
    [30, 15060, 15071, "INVITE", "", "b", "INVITE"],
    [30.1, 15071, 15060, "", "180", "b", "INVITE"],
    [32, 15071, 15060, "", "200", "b", "INVITE"],
    [40, 15060, 15071, "BYE", "", "b", "BYE"],
    [40.05, 15071, 15060, "", "100", "b", "BYE"], // Not yet over.
    [40.1, 15071, 15060, "", "200", "b", "BYE"],
    [50, 15060, 15071, "INVITE", "", "c", "INVITE"],
    [51, 15071, 15060, "", "200", "c", "INVITE"],
    [52, 15071, 15060, "BYE", "", "c", "BYE"],
    [53, 15060, 15071, "OPTIONS", "", "d", "OPTIONS"],
    [60, 15071, 15060, "INVITE", "", "e", "INVITE"], // The PBX did not call it.
  ].map((row) => row.map(String));
  assert.deepEqual(
    seatLegsOf(rows, PORTS, (epochMs) => epochMs),
    [
      {
        invitedAtMs: 1_000,
        rangAtMs: 1_200,
        answeredAtMs: null,
        endedAtMs: 21_020,
        ended: "cancelled",
      },
      {
        invitedAtMs: 30_000,
        rangAtMs: 30_100,
        answeredAtMs: 32_000,
        endedAtMs: 40_100,
        ended: "pbx_bye",
      },
      // Nobody confirmed the end of this one.
      {
        invitedAtMs: 50_000,
        rangAtMs: null,
        answeredAtMs: 51_000,
        endedAtMs: null,
        ended: "seat_bye",
      },
    ],
  );
});

/** Sends what the Worker sends, with the proofs of any attempt. */
function workerOf(api) {
  const send = (path, body, lease = api.session.lease, method = "POST") => {
    const { status, reply } = api.handle(
      `http://voice-api.stand-in/api/callcenter/voice/sessions/s-1/${path}`,
      {
        method,
        headers: {
          authorization: "Bearer worker",
          "x-drts-voice-capability": `Bearer stand-in-capability-${lease}`,
        },
        body: JSON.stringify(body),
      },
    );
    return status < 300 ? reply : status;
  };
  const about = (action, body, lease) =>
    send(`handoffs/h-1/${action}`, body, lease);
  return {
    about,
    reserve: (agentChannelId) =>
      send("pbx-handoff-reservation", {
        carrierChannelId: "caller-1",
        agentChannelId,
      }).reservation,
    recover: () =>
      send("pbx-handoff-recovery", { carrierChannelId: "caller-1" }).binding,
    leave: () =>
      send("pbx-handoff-carrier-close", {
        carrierLegId: "stand-in-caller-leg",
      }),
    origin: (reservation, lease) =>
      about(
        "pbx-dial-origin",
        {
          agentId: reservation.agentId,
          expectedBridgeAttempt: reservation.expectedBridgeAttempt,
          expectedSessionVersion: reservation.expectedSessionVersion,
          proof: {
            carrierChannelId: "caller-1",
            agentChannelId: reservation.agentChannelId,
            endpointName: "seat",
          },
        },
        lease,
      ),
    fail: (reservation, reason = "no_answer", evidence = {}) =>
      about("pbx-dial-failure", {
        ...evidence,
        agentId: reservation.agentId,
        expectedBridgeAttempt: reservation.expectedBridgeAttempt,
        carrierChannelId: "caller-1",
        reason,
      }),
    proof: ({ agentId, expectedBridgeAttempt, agentChannelId }) => ({
      agentId,
      expectedBridgeAttempt,
      expectedSessionVersion: api.session.version,
      proof: {
        carrierChannelId: "caller-1",
        agentChannelId,
        endpointName: "seat",
        relayChannelId: `relay-of-${agentChannelId}`,
        bridgeId: `bridge-of-${agentChannelId}`,
      },
    }),
  };
}
const waitingApi = () => {
  const api = standInVoiceApi("s-1", "h-1");
  api.handoffRequested();
  return { api, worker: workerOf(api) };
};

test("the stand-in gives a second attempt, and then refuses the first one", () => {
  const { api, worker } = waitingApi();
  const first = worker.reserve("seat-1");
  assert.equal(first.expectedBridgeAttempt, 1);
  assert.deepEqual(worker.origin(first), { recorded: true });
  // Nothing more to reserve while the first attempt is on.
  assert.equal(worker.reserve("seat-x"), null);
  assert.deepEqual(worker.fail(first), { status: "unanswered" });
  // The API takes a repeated report without a second effect. It is counted.
  assert.deepEqual(worker.fail(first), { status: "unanswered" });
  assert.deepEqual(api.failures, ["no_answer", "no_answer"]);
  assert.equal(worker.fail(first, "busy"), 409);
  // Nobody is dialed until an operator claims the caller again.
  assert.equal(worker.reserve("seat-x"), null);
  api.claim();
  const second = worker.reserve("seat-2");
  assert.equal(second.expectedBridgeAttempt, 2);

  assert.equal(worker.origin(first), 409);
  assert.equal(worker.fail(first), 409);
  assert.deepEqual(worker.origin(second), { recorded: true });
  assert.equal(worker.origin(second, api.session.lease + 1), 409);
  assert.equal(
    worker.about("pbx-takeover", { agentId: second.agentId }).reboundLeaseEpoch,
    2,
  );
  assert.equal(
    worker.about("pbx-completion-prepare", worker.proof(first)),
    409,
  );
  const proof = worker.proof(second);
  // A completion needs its own preparation.
  assert.equal(worker.about("pbx-completion", proof), 409);
  assert.deepEqual(worker.about("pbx-completion-prepare", proof), {
    prepared: true,
  });
  assert.equal(worker.about("pbx-media-ack", { mediaAckVersion: 1 }), 409);
  assert.equal(worker.about("pbx-completion", proof).leaseEpoch, 3);
  assert.notEqual(api.statuses.at(-1).status, "connected");
  assert.equal(worker.about("pbx-completion", worker.proof(first)), 409);
  // The lease of the time before the completion is over.
  assert.equal(worker.about("pbx-media-ack", { mediaAckVersion: 1 }, 2), 409);
  const { handoff } = worker.about("pbx-media-ack", { mediaAckVersion: 1 });
  assert.equal(handoff.bridgeAttempts, 2);
  assert.equal(api.statuses.at(-1).status, "connected");
});

test("the stand-in names an attempt that was left behind, so that it can be given up", () => {
  const { worker } = waitingApi();
  assert.equal(worker.recover(), null);
  const reservation = worker.reserve("seat-1");
  assert.equal(worker.recover(), null);
  worker.origin(reservation);
  const { state, sessionVersion, proof, expectedBridgeAttempt } =
    worker.recover();
  assert.deepEqual(
    [state, proof.agentChannelId, expectedBridgeAttempt],
    ["originated", "seat-1", 1],
  );
  const originated = { proof, sessionVersion };
  const another = { proof: { ...proof, agentChannelId: "seat-2" } };
  // Only its own record gives it up, and nobody knows why it ended.
  for (const [reason, evidence] of [
    ["no_answer", { originated }],
    ["agent_ended", { originated: { ...originated, ...another } }],
    ["agent_ended", { originated: { ...originated, sessionVersion: 1 } }],
  ])
    assert.equal(worker.fail(reservation, reason, evidence), 409);
  assert.deepEqual(worker.fail(reservation, "agent_ended", { originated }), {
    status: "unanswered",
  });
  assert.equal(worker.recover(), null);
});

test("the stand-in takes a withdrawal until the takeover, and nothing after it", () => {
  const { api, worker } = waitingApi();
  const reservation = worker.reserve("seat-1");
  worker.origin(reservation);
  // The phone of the seat rings. Nobody has taken over yet.
  assert.equal(api.statuses.at(-1).status, "ringing");
  assert.deepEqual(api.withdraw(), {
    accepted: true,
    queueStatus: "bridging",
  });
  assert.equal(api.statuses.at(-1).status, "cancelled");
  for (const [action, body] of [
    ["pbx-takeover", { agentId: reservation.agentId }],
    ["pbx-completion-prepare", worker.proof(reservation)],
    ["pbx-completion", worker.proof(reservation)],
    ["pbx-media-ack", { mediaAckVersion: 1 }],
  ])
    assert.equal(worker.about(action, body), 409, action);
  assert.equal(worker.fail(reservation), 409);
  assert.equal(api.session.owner, "ai");
  assert.deepEqual(worker.leave(), { sessionClosed: false });

  const other = waitingApi();
  const { agentId } = other.worker.reserve("seat-1");
  other.worker.about("pbx-takeover", { agentId });
  assert.equal(other.api.withdraw().accepted, false);
  assert.equal(other.api.statuses.at(-1).status, "connecting");
});

test("the stand-in lets only the claimed attempt take over", () => {
  const { api, worker } = waitingApi();
  const reservation = worker.reserve("seat-1");
  worker.origin(reservation);
  const { agentId } = reservation;
  assert.equal(worker.about("pbx-takeover", { agentId: "agent-2" }), 409);
  worker.fail(reservation);
  // It is over. Only a new claim can start another one.
  assert.equal(worker.about("pbx-takeover", { agentId }), 409);
  assert.equal(api.session.owner, "ai");
  assert.equal(worker.leave().sessionClosed, true);
  assert.equal(worker.about("pbx-takeover", { agentId }), 409);
  assert.equal(api.withdraw().accepted, false);
});

/** A caller whom the seat has taken over, up to the step before the ACK. */
function takenOver() {
  const { api, worker } = waitingApi();
  const reservation = worker.reserve("seat-1");
  worker.origin(reservation);
  worker.about("pbx-takeover", { agentId: reservation.agentId });
  const proof = worker.proof(reservation);
  worker.about("pbx-completion-prepare", proof);
  return { api, worker, reservation, proof };
}
const stateOf = ({ item, session, statuses }) => [
  item.status,
  statuses.at(-1).status,
  session.owner,
  session.dialog,
  session.lease,
];

test("the stand-in gives the caller back to the AI when the seat was never heard", () => {
  const { api, worker, proof } = takenOver();
  worker.about("pbx-completion", proof);
  const drop = { ...proof, leg: "agent" };
  assert.deepEqual(worker.about("pbx-drop", drop), {
    redispatched: true,
    sessionClosed: false,
  });
  assert.equal(worker.about("pbx-drop", drop), 409);
  assert.equal(worker.about("pbx-media-ack", { mediaAckVersion: 1 }), 409);
  assert.equal(api.item.agent, null);
  assert.deepEqual(stateOf(api), [
    "queued",
    "recovering",
    "ai",
    "handoff_wait",
    4,
  ]);
  assert.equal(
    api.statuses.some(({ status }) => status === "connected"),
    false,
  );
  // The caller who waits can still leave, once.
  assert.deepEqual(worker.leave(), { sessionClosed: true });
  assert.deepEqual(worker.leave(), { sessionClosed: false });

  // The same before the completion: the prepared bridge is given up.
  const early = takenOver();
  const prepared = {
    proof: early.proof.proof,
    sessionVersion: early.api.session.version,
  };
  assert.deepEqual(
    early.worker.fail(early.reservation, "agent_ended", { prepared }),
    { status: "unanswered" },
  );
  assert.deepEqual(stateOf(early.api), [
    "unanswered",
    "recovering",
    "ai",
    "handoff_wait",
    3,
  ]);
  // With the AI again, the caller can also withdraw.
  assert.equal(early.api.withdraw().accepted, true);
});

test("the stand-in puts a caller who had heard the seat back into the queue", () => {
  const { api, worker, proof } = takenOver();
  worker.about("pbx-completion", proof);
  worker.about("pbx-media-ack", { mediaAckVersion: 1 });
  const drop = { ...proof, leg: "agent" };
  assert.equal(worker.about("pbx-drop", drop).redispatched, true);
  assert.deepEqual(stateOf(api), [
    "queued",
    "queued",
    "coordinator",
    "handoff_pending",
    4,
  ]);
  assert.equal(api.item.mediaAckAt, null);
  assert.equal(api.withdraw().accepted, false);
});

test("a kept recording is read back as it was, and never written over", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "kept-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const kept = keepRecording(directory, "ai-heard.wav", CLIP.pcm);
  assert.deepEqual(readRecording(kept.path, kept.sha256), CLIP.pcm);
  assert.throws(() => keepRecording(directory, "ai-heard.wav", CLIP.pcm));
});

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
calls, ports, over, sent = [], [], [], open(os.environ["FAKE_SENT"], "wb")
CALLS = int(os.environ["FAKE_CALLS"])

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
    def hangup(self, _):
        self.state = PJSIP_INV_STATE_DISCONNECTED
        over.extend(ports)

class Endpoint:
    def __getattr__(self, _): return MagicMock()
    def libVersion(self): return SimpleNamespace(full="2.17")
    def codecEnum2(self): return [SimpleNamespace(codecId="PCMU/8000/1")]
    def libHandleEvents(self, _):
        # The PBX calls again once the call before has ended, and the id is the same.
        if not calls or (len(calls) < CALLS and not calls[-1].isActive() and accounts[0].call is None):
            return accounts[0].onIncomingCall(SimpleNamespace(callId=7))
        calls[-1].onCallState(None)
        if ports and calls[-1].isActive() and getattr(ports[-1], "started", False) and ports[-1] not in over:
            frame = SimpleNamespace(type=0, size=320, buf=Buffer(b""))
            ports[-1].onFrameRequested(frame)
            sent.write(frame.buf.data)
            kind, value = HEARD.pop(0) if HEARD else (1, 0)
            data = struct.pack("<160h", *[value] * 160)
            ports[-1].onFrameReceived(SimpleNamespace(type=kind, size=320, buf=Buffer(data)))
    def libDestroy(self): print("library noise", flush=True); sent.close()
`;

function startSeat(t, directory, calls = 1) {
  const library = mkdtempSync(join(tmpdir(), "seat-ua-"));
  t.after(() => rmSync(library, { recursive: true, force: true }));
  writeFileSync(join(library, "pjsua2.py"), PJSUA2);
  if (directory) mkdirSync(join(library, directory));
  const variables = {
    PYTHONPATH: library,
    FAKE_SENT: join(library, "sent.pcm"),
    FAKE_CALLS: String(calls),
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

test("the seat UA takes one call after the other, and greets at once when told to", async (t) => {
  const { seat, library } = startSeat(t, "kept", 2);
  await seat.until("ringing");
  seat.answer({ hz: SEAT_TONE.hz, ms: 100 });
  // Nobody asked it to play: the tone came with the answer.
  await seat.until("played");
  seat.hangup();
  await seat.until("ringing", 10_000, 2);
  seat.answer();
  await seat.until("answered", 10_000, 2);
  seat.play({ hz: SEAT_TONE.hz, ms: 100 });
  await seat.until("played", 10_000, 2);
  seat.hangup();
  await seat.until("ended", 10_000, 2);
  // It has just stopped ringing for good. Picking up late is no mistake.
  seat.answer();
  assert.deepEqual(await seat.close(), { code: 0 });
  const once = ["ringing", "answered", "played", "recorded", "ended"];
  assert.deepEqual(
    seat.frames.map(({ type }) => type),
    ["listening", ...once, ...once],
  );
  const kept = seat.frames.filter(({ type }) => type === "recorded");
  assert.deepEqual(
    kept.map(({ path, call }) => [path, call]),
    [
      [join(library, "kept", "seat-heard.wav"), 1],
      [join(library, "kept", "seat-heard-2.wav"), 2],
    ],
  );
  for (const { path, sha256 } of kept) readRecording(path, sha256);
});

test("without a directory the seat UA answers and keeps nothing", async (t) => {
  const { seat } = startSeat(t);
  await seat.until("ringing");
  seat.answer();
  await seat.until("answered");
  assert.deepEqual(await seat.close(), { code: 0 });
  assert.equal(seat.seen("recorded"), false);
});
