import assert from "node:assert/strict";
import { test } from "node:test";
import { executeCase } from "./execution.mjs";
import {
  compileCase,
  createMonotonicClock,
  indexPlaybackAssets,
} from "./timeline.mjs";

const callIdHash = "call-a";

// Deliberately not corpus evidence. Only these isolated adapter tests supply
// stand-in clip identifiers for cases whose actual speech is missing.
function testIndex(caseId) {
  return indexPlaybackAssets(
    compileCase(caseId)
      .steps.filter((step) => step.turn_id)
      .map(({ turn_id }) => ({
        case_id: caseId,
        turn_id,
        partition: "dev_tuning",
        source_type: "synthetic_tts",
        utterance_id: "test-" + turn_id,
        original: { sha256: "test-original-" + turn_id },
        transcoded: { sha256: "test-transcoded-" + turn_id },
      })),
  );
}

function driver(caseId = "VA-C03", options = {}) {
  const time = createMonotonicClock();
  const controller = new AbortController();
  const sent = [];
  let observer;
  let live;
  let alarm;
  let unsubscribed = 0;
  const clock = {
    now: time.now,
    at(deadline, wake) {
      assert.equal(alarm, undefined);
      alarm = { deadline, wake };
      return () => {
        if (alarm?.wake === wake) alarm = undefined;
      };
    },
  };
  const source = {
    subscribe(callbacks) {
      observer = callbacks;
      options.replay?.(callbacks);
      return () => unsubscribed++;
    },
    currentPlayback(id) {
      assert.equal(id, callIdHash);
      options.onRead?.(time);
      return live;
    },
  };
  const done = executeCase({
    caseId,
    playbackIndex: options.index ?? testIndex(caseId),
    callIdHash,
    clock,
    source,
    timeoutMs: options.timeoutMs ?? 2000,
    signal: controller.signal,
    send(command) {
      sent.push(command);
      options.onSend?.(observer, controller);
    },
  });
  function to(atMs) {
    time.advance(atMs - time.now());
  }
  function event(type, atMs, fields) {
    to(atMs);
    observer.event({ callIdHash, type, atMs, ...fields });
  }
  function ready() {
    event("sip_invite", 1);
    event("sip_answer", 2, { status: 200 });
    event("bridge_join", 3, { bridgeIdHash: "bridge" });
    event("rtp_first_frame", 4, { direction: "in" });
    event("session_ready", 5, { sessionIdHash: "session" });
  }
  function audio(atMs, turnId, fields) {
    to(atMs);
    live = {
      callIdHash,
      atMs,
      turnId,
      phase: "completed",
      playbackIdHash: "audio-" + turnId,
      playbackGeneration: 1,
      ...fields,
    };
    observer.playback();
  }
  return {
    done,
    event,
    ready,
    audio,
    sent,
    to,
    controller,
    get observer() {
      return observer;
    },
    get alarm() {
      return alarm;
    },
    expire() {
      to(alarm.deadline);
      alarm.wake();
    },
    closed() {
      assert.equal(unsubscribed, 1);
      assert.equal(alarm, undefined);
    },
  };
}

const first = {
  eventRef: "evt_c03_rb1",
  proposalIdHash: "p",
  proposalVersion: 1,
  playbackGeneration: 1,
  playbackIdHash: "pb1",
  expiresMs: 100,
};

test("no choice, session readiness or unrelated call can replace the completed readback", async () => {
  const d = driver();
  d.ready();
  d.audio(6, "utt_c03_01", first);
  d.event("proposal_presented", 7, { ...first, callIdHash: "other" });
  d.audio(8, "utt_c03_01", first);
  d.observer.end();
  const result = await d.done;
  assert.equal(result.reason, "missing_event");
  assert.deepEqual(result.gaps, [
    {
      reason: "missing_event",
      target: {
        type: "proposal_presented",
        callIdHash,
        eventRef: first.eventRef,
      },
    },
  ]);
  assert.deepEqual(d.sent, []);
  d.closed();
});

test("duplicate and reentrant callbacks dispatch once, correction needs the next readback", async () => {
  const d = driver("VA-C03", { onSend: (obs) => obs.playback() });
  d.ready();
  d.event("proposal_presented", 6, first);
  d.event("proposal_presented", 7, first);
  d.audio(8, "utt_c03_01", first);
  d.observer.playback();
  d.event("confirmation_decided", 9, { ...first, decision: "correct" });
  d.event("proposal_presented", 10, { ...first, eventRef: "evt_c03_rb2" });
  d.audio(11, "utt_c03_02", first);
  assert.equal(d.sent.length, 1);

  const second = {
    ...first,
    eventRef: "evt_c03_rb2",
    proposalVersion: 2,
    playbackIdHash: "pb2",
    playbackGeneration: 2,
  };
  d.event("proposal_presented", 12, second);
  for (const mismatch of [
    { callIdHash: "other" },
    { playbackGeneration: 1 },
    { playbackIdHash: "old" },
    { proposalVersion: 1 },
    { proposalIdHash: "other" },
    { phase: "playing" },
  ])
    d.audio(13, "utt_c03_02", { ...second, ...mismatch });
  assert.equal(d.sent.length, 1);
  d.audio(14, "utt_c03_02", second);
  d.observer.playback();
  const result = await d.done;
  assert.equal(result.reason, "steps_complete");
  assert.deepEqual(
    d.sent.map((c) => c.media.turn_id),
    ["utt_c03_01", "utt_c03_02"],
  );
  assert.deepEqual(d.sent, result.commands);
  assert.deepEqual(
    result.rejections.map((r) => r.code),
    ["stale_generation", "stale_generation"],
  );
  assert.equal(result.state.calls[callIdHash].proposals.p.lastVersion, 2);
  assert.deepEqual(
    result.mediaWaits.map((w) => [w.startedAtMs, w.endedAtMs]),
    [
      [6, 8],
      [12, 14],
    ],
  );
  d.closed();
});

const lease = {
  attemptIdHash: "attempt",
  leaseIdHash: "lease",
  ownerIdHash: "owner",
};
const leg = { ...lease, agentChannelIdHash: "leg" };
const ack = { ...leg, eventRef: "evt_h08_takeover" };

function takeover() {
  const d = driver("VA-H08");
  d.ready();
  d.audio(6, "utt_h08_01");
  d.event("handoff_requested", 7, {
    ...lease,
    queueIdHash: "q",
    deadlineMs: 100,
  });
  return d;
}

test("ACK exactly at the lease deadline times out even before the alarm callback", async () => {
  const d = takeover();
  d.event("handoff_connected", 50, leg);
  d.event("handoff_media_ack", 100, ack);
  const result = await d.done;
  assert.equal(result.reason, "event_timeout");
  assert.equal(result.state.handoffs.attempt.state, "expired");
  const wait = result.state.waits.at(-1);
  assert.equal(wait.status, "timeout");
  assert.equal(wait.lastObserved.type, "handoff_connected");
  assert.equal(wait.endedAtMs, 100);
  assert.equal(d.sent.length, 1);
  d.closed();
});
