import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  LATE_AI,
  SEAT_TONE,
  decodeUlaw,
  judgeTwoWay,
  tone,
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
  assert.equal(
    verdict.seat_heard.recording_sha256,
    evidence.seatHeard.sha256,
  );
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
});

test("two-way audio without the media ACK is not a connected handoff", () => {
  for (const acknowledgedAtMs of [undefined, null, Number.NaN])
    assert.ok(
      refused(connect({ acknowledgedAtMs }), [
        "no_media_ack",
      ]),
    );
});
