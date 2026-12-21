import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { executeCase } from "./execution.mjs";
import {
  compileCase,
  createMonotonicClock,
  indexPlaybackAssets,
} from "./timeline.mjs";
import { executeAndVerifyCase } from "./verification.mjs";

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

// As in execution-reentrant-failure.test.mjs, stand-in clip identifiers
// only exercise the driver and do not represent audio or hosted evidence.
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

function driver(t, run, { nested, receiverFailure, failCleanup }) {
  const time = createMonotonicClock();
  const controller = new AbortController();
  const { signal } = controller;
  const remove = t.mock.method(signal, "removeEventListener");
  const sourceFailure = Object.freeze(new Error("playback read failed"));
  const sent = [];
  const alarms = [];
  let observer;
  let reads = 0;
  let unsubscribes = 0;
  let resumed = false;

  const done = run({
    caseId,
    playbackIndex,
    callIdHash,
    signal,
    timeoutMs: 2000,
    clock: {
      now: time.now,
      at(deadline, wake) {
        const alarm = { wake, disarms: 0 };
        alarms.push(alarm);
        return () => alarm.disarms++;
      },
    },
    source: {
      subscribe(callbacks) {
        observer = callbacks;
        return () => {
          unsubscribes++;
          if (failCleanup) throw new Error("unsubscribe failed");
        };
      },
      currentPlayback(id) {
        assert.equal(id, callIdHash);
        reads++;
        if (sent.length > 0) throw sourceFailure;
        return {
          ...readback,
          callIdHash,
          atMs: time.now(),
          turnId: "utt_c10_01",
          phase: "completed",
        };
      },
    },
    send(command) {
      sent.push(command);
      if (nested === "playback") observer.playback();
      if (nested === "invalid event") {
        // Only the executor may supply a tick.
        observer.event({ type: "tick", atMs: time.now(), callIdHash });
      }
      if (nested) {
        // The failed callback must stop further work even before send exits.
        observer.playback();
        observer.end();
      }
      resumed = true;
      if (receiverFailure) throw receiverFailure;
    },
  });

  function event(type, fields) {
    observer.event({ type, callIdHash, atMs: time.advance(1), ...fields });
  }
  event("sip_invite");
  event("sip_answer", { status: 200 });
  event("bridge_join", { bridgeIdHash: "bridge" });
  event("rtp_first_frame", { direction: "in" });
  event("session_ready", { sessionIdHash: "session" });
  event("proposal_presented", readback);
  time.advance(1);
  observer.playback();

  function assertStopped() {
    assert.equal(resumed, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].media.turn_id, "utt_c10_01");
    assert.equal(sent[0].playbackIdHash, "readback");
    assert.equal(reads, nested === "playback" ? 2 : 1);
    assert.equal(remove.mock.callCount(), 1);
    assert.deepEqual(getEventListeners(signal, "abort"), []);
    assert.deepEqual(
      alarms.map((alarm) => alarm.disarms),
      [1, 1, 1],
    );
    assert.equal(unsubscribes, 1);
  }
  return {
    done,
    sourceFailure,
    assertDetachedAndLateNoop() {
      assertStopped();
      observer.playback();
      event("sip_bye");
      observer.end();
      observer.error();
      controller.abort();
      for (const alarm of alarms) alarm.wake();
      assertStopped();
    },
  };
}

for (const run of [executeCase, executeAndVerifyCase]) {
  test(`C10 ${run.name} receiver throws without a nested callback`, async (t) => {
    const receiverFailure = new Error("receiver failed");
    const d = driver(t, run, { receiverFailure });
    await assert.rejects(d.done, (error) => error === receiverFailure);
    d.assertDetachedAndLateNoop();
  });

  for (const [nested, failCleanup] of [
    ["playback", false],
    ["playback", true],
    ["invalid event", false],
  ]) {
    const label = failCleanup ? `${nested} and unsubscribe` : nested;
    test(`C10 ${run.name} receiver throws after nested ${label} failure`, async (t) => {
      const receiverFailure = Object.freeze(new Error("receiver failed"));
      const d = driver(t, run, { nested, receiverFailure, failCleanup });
      await assert.rejects(d.done, (error) => {
        assert.equal(error, receiverFailure);
        return true;
      });
      d.assertDetachedAndLateNoop();
    });

    test(`C10 ${run.name} receiver returns after nested ${label} failure`, async (t) => {
      const d = driver(t, run, { nested, failCleanup });
      await assert.rejects(
        d.done,
        nested === "playback"
          ? (error) => error === d.sourceFailure
          : {
              name: "TypeError",
              message: "Expected an observed timeline event",
            },
      );
      d.assertDetachedAndLateNoop();
    });
  }
}
