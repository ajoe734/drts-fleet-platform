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

// Same offline clip identifiers as execution-reentrant-failure.test.mjs.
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

function driver({ run = executeCase, failures = {}, onSend } = {}) {
  const time = createMonotonicClock();
  const controller = new AbortController();
  const sent = [];
  const alarms = [];
  let observer;
  let live;
  let playbackReads = 0;
  let removes = 0;
  let unsubscribes = 0;
  const { signal } = controller;
  const remove = signal.removeEventListener.bind(signal);
  signal.removeEventListener = (...args) => {
    removes++;
    if (failures.remove) throw failures.remove;
    remove(...args);
  };
  const done = run({
    caseId,
    playbackIndex,
    callIdHash,
    signal,
    timeoutMs: 2000,
    clock: {
      now: time.now,
      at(deadline, wake) {
        const alarm = { wake, attempts: 0 };
        alarms.push(alarm);
        return () => {
          alarm.attempts++;
          // Let session_ready and proposal_presented reach the first send.
          if (sent.length && failures.disarm) throw failures.disarm;
        };
      },
    },
    source: {
      subscribe(callbacks) {
        observer = callbacks;
        return () => {
          unsubscribes++;
          if (failures.unsubscribe) throw failures.unsubscribe;
        };
      },
      currentPlayback() {
        playbackReads++;
        return live;
      },
    },
    send(command) {
      sent.push(command);
      onSend?.(observer, controller);
    },
  });

  function event(type, fields) {
    time.advance(1);
    observer.event({ type, callIdHash, atMs: time.now(), ...fields });
  }
  function audio(turnId, playbackIdHash) {
    time.advance(1);
    live = {
      ...readback,
      callIdHash,
      atMs: time.now(),
      turnId,
      playbackIdHash,
      phase: "completed",
    };
    observer.playback();
  }
  event("sip_invite");
  event("sip_answer", { status: 200 });
  event("bridge_join", { bridgeIdHash: "bridge" });
  event("rtp_first_frame", { direction: "in" });
  event("session_ready", { sessionIdHash: "session" });
  event("proposal_presented", readback);
  audio("utt_c10_01", "readback");
  assert.equal(sent[0].media.turn_id, "utt_c10_01");

  return {
    done,
    audio,
    get unsubscribes() {
      return unsubscribes;
    },
    assertStopped(commands = 1) {
      if (!failures.remove)
        assert.deepEqual(getEventListeners(signal, "abort"), []);
      audio("utt_c10_02", "late-clarification");
      event("sip_bye");
      observer.end();
      observer.error();
      controller.abort();
      for (const alarm of alarms) alarm.wake();
      assert.equal(playbackReads, commands);
      assert.equal(sent.length, commands);
      // Two event waits precede the media waits for these commands.
      assert.deepEqual(
        {
          removes,
          disarms: alarms.map((alarm) => alarm.attempts),
          unsubscribes,
        },
        { removes: 1, disarms: Array(commands + 2).fill(1), unsubscribes: 1 },
      );
    },
  };
}

for (const run of [executeCase, executeAndVerifyCase]) {
  test(`C10 ${run.name} preserves receiver failure and unsubscribes when disarm throws`, async () => {
    const receiver = new Error("receiver failed");
    const disarm = new Error("disarm failed");
    const d = driver({
      run,
      failures: { disarm },
      onSend() {
        throw receiver;
      },
    });
    await assert.rejects(d.done, (error) => {
      assert.deepEqual(
        {
          receiver: error === receiver,
          disarm: error === disarm,
          unsubscribes: d.unsubscribes,
        },
        { receiver: true, disarm: false, unsubscribes: 1 },
      );
      return true;
    });
    d.assertStopped();
  });
}

const cleanupCases = [
  ["remove"],
  ["disarm"],
  ["unsubscribe"],
  ["remove", "disarm"],
  ["remove", "unsubscribe"],
  ["disarm", "unsubscribe"],
  ["remove", "disarm", "unsubscribe"],
];

for (const names of cleanupCases) {
  test(`C10 end reports cleanup failures in order: ${names.join(", ")}`, async () => {
    const failures = Object.fromEntries(
      names.map((name) => [name, new Error(name)]),
    );
    const d = driver({ failures, onSend: (observer) => observer.end() });
    await assert.rejects(d.done, (error) => {
      if (names.length === 1) assert.equal(error, failures[names[0]]);
      else {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, names.length);
        names.forEach((name, i) =>
          assert.equal(error.errors[i], failures[name]),
        );
      }
      return true;
    });
    d.assertStopped();
  });
}

test("C10 a failed disarm during advance is not retried in finally", async () => {
  const disarm = new Error("advance failed");
  const d = driver({ failures: { disarm } });
  await assert.rejects(d.done, (error) => error === disarm);
  d.assertStopped();
});

test("C10 subscribe failure keeps its identity when the initial alarm fails to disarm", async () => {
  const failure = new Error("subscribe failed");
  const { signal } = new AbortController();
  let attempts = 0;
  const done = executeCase({
    caseId,
    playbackIndex,
    callIdHash,
    signal,
    timeoutMs: 2000,
    clock: {
      now: () => 0,
      at: () => () => {
        attempts++;
        throw new Error("disarm failed");
      },
    },
    source: {
      subscribe() {
        throw failure;
      },
    },
  });
  await assert.rejects(done, (error) => error === failure);
  assert.equal(attempts, 1);
  assert.deepEqual(getEventListeners(signal, "abort"), []);
});

for (const run of [executeCase, executeAndVerifyCase]) {
  test(`C10 ${run.name} preserves receiver failure after abort and three cleanup errors`, async () => {
    const receiver = Object.freeze(new Error("receiver failed"));
    const d = driver({
      run,
      failures: {
        remove: new Error("remove"),
        disarm: new Error("disarm"),
        unsubscribe: new Error("unsubscribe"),
      },
      onSend(observer, controller) {
        controller.abort();
        throw receiver;
      },
    });
    await assert.rejects(d.done, (error) => error === receiver);
    d.assertStopped();
  });

  for (const fail of [false, true]) {
    test(`C10 ${run.name} steps_complete with cleanup failure=${fail}`, async () => {
      const unsubscribe = new Error("unsubscribe failed");
      const d = driver({ run, failures: fail ? { unsubscribe } : {} });
      d.audio("utt_c10_02", "clarification");
      d.audio("utt_c10_03", "final");
      if (fail) await assert.rejects(d.done, (error) => error === unsubscribe);
      else {
        const result = await d.done;
        assert.equal((result.execution ?? result).reason, "steps_complete");
      }
      d.assertStopped(3);
    });

    test(`C10 ${run.name} cancellation with cleanup failure=${fail}`, async () => {
      const disarm = new Error("disarm failed");
      const d = driver({
        run,
        failures: fail ? { disarm } : {},
        onSend: (observer, controller) => controller.abort(),
      });
      if (fail) await assert.rejects(d.done, (error) => error === disarm);
      else {
        const result = await d.done;
        assert.equal((result.execution ?? result).reason, "cancelled");
      }
      d.assertStopped();
    });
  }
}
