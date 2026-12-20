import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { executeCase } from "./execution.mjs";
import {
  compileCase,
  createMonotonicClock,
  indexPlaybackAssets,
} from "./timeline.mjs";

const caseId = "VA-C10";
const callIdHash = "call-a";
const readback = {
  eventRef: "evt_c10_rb",
  proposalIdHash: "p",
  proposalVersion: 1,
  playbackGeneration: 1,
  playbackIdHash: "readback",
  expiresMs: 100,
};

// As in execution.test.mjs, stand-in clip identifiers only exercise the driver.
const playbackIndex = indexPlaybackAssets(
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

function driver(onSend) {
  const time = createMonotonicClock();
  const controller = new AbortController();
  const sent = [];
  let observer;
  let live;
  let alarm;
  let unsubscribed = 0;
  const done = executeCase({
    caseId,
    playbackIndex,
    callIdHash,
    signal: controller.signal,
    timeoutMs: 2000,
    clock: {
      now: time.now,
      at(deadline, wake) {
        assert.equal(alarm, undefined);
        alarm = { deadline, wake };
        return () => {
          if (alarm?.wake === wake) alarm = undefined;
        };
      },
    },
    source: {
      subscribe(callbacks) {
        observer = callbacks;
        return () => unsubscribed++;
      },
      currentPlayback(id) {
        assert.equal(id, callIdHash);
        return live;
      },
    },
    send(command) {
      sent.push(command);
      onSend?.(command);
    },
  });
  function event(type, atMs, fields) {
    time.advance(atMs - time.now());
    observer.event({ type, callIdHash, atMs, ...fields });
  }
  function audio(atMs, fields) {
    time.advance(atMs - time.now());
    live = {
      ...readback,
      callIdHash,
      atMs,
      turnId: "utt_c10_02",
      playbackIdHash: "clarification",
      phase: "completed",
      ...fields,
    };
    observer.playback();
  }
  event("sip_invite", 1);
  event("sip_answer", 2, { status: 200 });
  event("bridge_join", 3, { bridgeIdHash: "bridge" });
  event("rtp_first_frame", 4, { direction: "in" });
  event("session_ready", 5, { sessionIdHash: "session" });
  event("proposal_presented", 6, readback);
  return {
    observer,
    controller,
    sent,
    audio,
    first() {
      audio(7, { ...readback, turnId: "utt_c10_01" });
    },
    async end() {
      observer.end();
      const result = await done;
      assert.equal(unsubscribed, 1);
      assert.equal(alarm, undefined);
      assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
      assert.deepEqual(result.commands, sent);
      assert.deepEqual(result.rejections, []);
      return result;
    },
  };
}

for (const mode of ["none", "outside", "inside"]) {
  test(`C10 clarification cancellation: ${mode} send`, async (t) => {
    const d = driver(() => {
      if (mode === "inside" && d.sent.length === 1)
        d.audio(8, { phase: "cancelled" });
    });
    d.first();
    if (mode === "outside") d.audio(8, { phase: "cancelled" });
    d.audio(9);
    const { reason, commands, mediaWaits, gaps } = await d.end();
    const plays = commands.map((c) => [
      c.media.turn_id,
      c.playbackIdHash,
      c.atMs,
    ]);
    const waits = mediaWaits.map((w) => [
      w.startedAtMs,
      w.endedAtMs,
      w.lastObserved?.atMs ?? null,
    ]);
    t.diagnostic(JSON.stringify({ mode, reason, plays, waits }));
    const allowed = mode === "none";
    assert.equal(reason, "missing_event");
    assert.equal(plays.length, allowed ? 2 : 1);
    assert.deepEqual(plays[0], ["utt_c10_01", "readback", 7]);
    if (allowed) assert.deepEqual(plays[1], ["utt_c10_02", "clarification", 9]);
    assert.deepEqual(waits[0], [6, 7, 7]);
    assert.deepEqual(
      waits[1],
      {
        none: [7, 9, 9],
        outside: [7, 9, 8],
        inside: [8, 9, null],
      }[mode],
    );
    assert.equal(gaps[0].turn_id, allowed ? "utt_c10_03" : "utt_c10_02");
  });
}

test("C10 a newer generation during send fences a different, older playback", async () => {
  const d = driver(() => {
    if (d.sent.length !== 1) return;
    d.audio(8, {
      phase: "playing",
      playbackIdHash: "new",
      playbackGeneration: 2,
    });
    d.observer.playback();
  });
  d.first();
  d.audio(9);
  const result = await d.end();
  assert.equal(result.commands.length, 1);
  assert.equal(result.reason, "missing_event");
  assert.equal(result.mediaWaits[0].lastObserved.playbackIdHash, "readback");
  assert.equal(result.mediaWaits[1].lastObserved, null);
});
