import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { executeCase } from "./execution.mjs";
import { compileCase, indexPlaybackAssets } from "./timeline.mjs";
import { executeAndVerifyCase } from "./verification.mjs";

const caseId = "VA-C10";
const callIdHash = "call-a";
const invite = { type: "sip_invite", callIdHash, atMs: 1 };

// Same offline clip identifiers as execution-nested-source-failure.test.mjs.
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

function driver(run, failures = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  const remove = signal.removeEventListener.bind(signal);
  const cleanup = [];
  const alarms = [];
  const sent = [];
  let observer;
  let now = 0;
  let nextFailure;
  let reads = 0;
  let playbackReads = 0;

  function clean(name) {
    cleanup.push(name);
    if (failures[name]) throw failures[name];
  }
  signal.removeEventListener = (...args) => {
    remove(...args);
    clean("remove");
  };
  const done = run({
    caseId,
    callIdHash,
    playbackIndex,
    signal,
    timeoutMs: 10,
    clock: {
      now() {
        reads++;
        if (nextFailure) {
          const error = nextFailure;
          nextFailure = undefined;
          throw error;
        }
        return now;
      },
      at(deadline, wake) {
        alarms.push({ deadline, wake });
        return () => clean("disarm");
      },
    },
    source: {
      subscribe(callbacks) {
        observer = callbacks;
        return () => clean("unsubscribe");
      },
      currentPlayback() {
        playbackReads++;
        return null;
      },
    },
    send(command) {
      sent.push(command);
    },
  });
  assert.equal(reads, 1);
  assert.equal(alarms[0].deadline, 10);
  assert.equal(getEventListeners(signal, "abort").length, 1);

  return {
    done,
    observer,
    event(input, deliveryMs = input.atMs, failure) {
      now = deliveryMs;
      nextFailure = failure;
      assert.doesNotThrow(() => observer.event(input));
    },
    assertStopped(expectedReads) {
      function check() {
        assert.equal(reads, expectedReads);
        assert.equal(playbackReads, 0);
        assert.deepEqual(sent, []);
        assert.deepEqual(getEventListeners(signal, "abort"), []);
        assert.deepEqual(cleanup, ["remove", "disarm", "unsubscribe"]);
      }
      check();
      observer.event(invite);
      observer.playback();
      observer.end();
      observer.error();
      controller.abort();
      for (const alarm of alarms) alarm.wake();
      check();
    },
  };
}

for (const run of [executeCase, executeAndVerifyCase]) {
  for (const failCleanup of [false, true]) {
    test(
      `C10 ${run.name} post-subscribe clock failure, cleanup throws=${failCleanup}`,
      { timeout: 2000 },
      async () => {
        const failure = Object.freeze(new Error("event clock failed"));
        const d = driver(
          run,
          failCleanup
            ? {
                remove: new Error("remove"),
                disarm: new Error("disarm"),
                unsubscribe: new Error("unsubscribe"),
              }
            : {},
        );
        // Arm only after subscribe returns. No end, abort or alarm can rescue
        // a pending promise before we check the exact rejection and cleanup.
        d.event(invite, 1, failure);
        await assert.rejects(d.done, (error) => error === failure);
        d.assertStopped(2);
      },
    );
  }
}
