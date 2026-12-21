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

// Same offline stand-in clip identifiers as execution-cleanup-failure.test.mjs.
// These identifiers and any deliberate `{ type: "tick", atMs, callIdHash }`
// inputs are invalid offline test probes only and must never be counted as
// real events, audio evidence, or hosted results.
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

function harness({
  run = executeCase,
  failures = {},
  shouldFailDisarm = () => true,
  onSubscribe,
  onCurrentPlayback,
  onSend,
} = {}) {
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

  function emit(callbacks, type, fields = {}) {
    time.advance(1);
    callbacks.event({ type, callIdHash, atMs: time.now(), ...fields });
  }
  function emitSetup(callbacks) {
    emit(callbacks, "sip_invite");
    emit(callbacks, "sip_answer", { status: 200 });
    emit(callbacks, "bridge_join", { bridgeIdHash: "bridge" });
    emit(callbacks, "rtp_first_frame", { direction: "in" });
    emit(callbacks, "session_ready", { sessionIdHash: "session" });
  }

  const done = run({
    caseId,
    playbackIndex,
    callIdHash,
    signal,
    timeoutMs: 2000,
    clock: {
      now: time.now,
      at(deadline, wake) {
        const alarm = { deadline, wake, attempts: 0 };
        alarms.push(alarm);
        return () => {
          alarm.attempts++;
          if (failures.disarm && shouldFailDisarm(alarms.length))
            throw failures.disarm;
        };
      },
    },
    source: {
      subscribe(callbacks) {
        observer = callbacks;
        onSubscribe?.(callbacks, {
          time,
          emit: (type, fields) => emit(callbacks, type, fields),
          emitSetup: () => emitSetup(callbacks),
        });
        return () => {
          unsubscribes++;
          if (failures.unsubscribe) throw failures.unsubscribe;
        };
      },
      currentPlayback(id) {
        assert.equal(id, callIdHash);
        playbackReads++;
        if (onCurrentPlayback) return onCurrentPlayback();
        return live;
      },
    },
    send(command) {
      sent.push(command);
      onSend?.(observer, controller, command);
    },
  });

  function event(type, fields = {}) {
    emit(observer, type, fields);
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

  return {
    done,
    event,
    audio,
    controller,
    alarms,
    assertDetachedAndLateNoop({
      removes: expectedRemoves = 1,
      disarms = [1],
      unsubscribes: expectedUnsubscribes = 0,
      commands = 0,
      playbackReads: expectedPlaybackReads = 0,
    } = {}) {
      if (!failures.remove)
        assert.deepEqual(getEventListeners(signal, "abort"), []);
      time.advance(1);
      const lateAt = time.now();
      observer?.event({ type: "sip_invite", atMs: lateAt, callIdHash });
      observer?.event({ type: "tick", atMs: lateAt, callIdHash });
      observer?.playback();
      observer?.end();
      observer?.error();
      controller.abort();
      for (const alarm of alarms) alarm.wake();
      assert.deepEqual(
        {
          removes,
          disarms: alarms.map((alarm) => alarm.attempts),
          unsubscribes,
          commands: sent.length,
          playbackReads,
        },
        {
          removes: expectedRemoves,
          disarms,
          unsubscribes: expectedUnsubscribes,
          commands,
          playbackReads: expectedPlaybackReads,
        },
      );
    },
  };
}

for (const run of [executeCase, executeAndVerifyCase]) {
  // 1. Combined sync callback failure + subscribe throw (core bug repro).
  for (const [label, makeFailures] of [
    ["no cleanup errors", () => ({})],
    ["disarm throws", () => ({ disarm: new Error("disarm failed") })],
    [
      "remove and disarm throw",
      () => ({
        remove: new Error("remove failed"),
        disarm: new Error("disarm failed"),
      }),
    ],
  ]) {
    test(`C10 ${run.name} subscribe failure after invalid sync tick (${label}) has no unhandled rejection`, async () => {
      const subscribeFailure = new Error("subscribe failed");
      const h = harness({
        run,
        failures: makeFailures(),
        onSubscribe({ event }) {
          // Deliberately invalid offline input to fail the guarded callback synchronously.
          event({ type: "tick", atMs: 0, callIdHash });
          throw subscribeFailure;
        },
      });
      await assert.rejects(h.done, (error) => error === subscribeFailure);
      h.assertDetachedAndLateNoop({ disarms: [1], unsubscribes: 0 });
    });
  }

  test(`C10 ${run.name} invalid sync tick stops subsequent playback before subscribe throws`, async () => {
    const subscribeFailure = new Error("subscribe failed");
    const h = harness({
      run,
      failures: { disarm: new Error("disarm failed") },
      onSubscribe({ event, playback }) {
        event({ type: "tick", atMs: 0, callIdHash });
        playback();
        throw subscribeFailure;
      },
    });
    await assert.rejects(h.done, (error) => error === subscribeFailure);
    h.assertDetachedAndLateNoop({
      disarms: [1],
      unsubscribes: 0,
      playbackReads: 0,
    });
  });

  test(`C10 ${run.name} valid setup then invalid sync tick before subscribe throws cleans both alarms`, async () => {
    const subscribeFailure = new Error("subscribe failed");
    const h = harness({
      run,
      failures: { disarm: new Error("disarm failed") },
      // Let session_ready advance to the second alarm before failing disarm.
      shouldFailDisarm: (count) => count > 1,
      onSubscribe({ event }, { emitSetup, time }) {
        emitSetup();
        event({ type: "tick", atMs: time.now(), callIdHash });
        throw subscribeFailure;
      },
    });
    await assert.rejects(h.done, (error) => error === subscribeFailure);
    h.assertDetachedAndLateNoop({ disarms: [1, 1], unsubscribes: 0 });
  });

  test(`C10 ${run.name} sync playback read failure before subscribe throws preserves subscribe error`, async () => {
    const callbackFailure = new Error("playback read failed");
    const subscribeFailure = new Error("subscribe failed");
    const h = harness({
      run,
      failures: { disarm: new Error("disarm failed") },
      onCurrentPlayback() {
        throw callbackFailure;
      },
      onSubscribe({ playback }) {
        playback();
        throw subscribeFailure;
      },
    });
    await assert.rejects(h.done, (error) => error === subscribeFailure);
    h.assertDetachedAndLateNoop({
      disarms: [1],
      unsubscribes: 0,
      playbackReads: 1,
    });
  });

  // 2. Standalone subscribe error.
  for (const [label, makeFailures] of [
    ["no cleanup errors", () => ({})],
    ["disarm throws", () => ({ disarm: new Error("disarm failed") })],
  ]) {
    test(`C10 ${run.name} standalone subscribe failure (${label})`, async () => {
      const subscribeFailure = new Error("subscribe failed");
      const h = harness({
        run,
        failures: makeFailures(),
        onSubscribe() {
          throw subscribeFailure;
        },
      });
      await assert.rejects(h.done, (error) => error === subscribeFailure);
      h.assertDetachedAndLateNoop({ disarms: [1], unsubscribes: 0 });
    });
  }

  // 3. Standalone synchronous callback error during subscribe (subscribe returns normally).
  for (const [label, makeFailures] of [
    ["no cleanup errors", () => ({})],
    ["disarm throws", () => ({ disarm: new Error("disarm failed") })],
    [
      "unsubscribe throws",
      () => ({ unsubscribe: new Error("unsubscribe failed") }),
    ],
    [
      "all cleanups throw",
      () => ({
        remove: new Error("remove failed"),
        disarm: new Error("disarm failed"),
        unsubscribe: new Error("unsubscribe failed"),
      }),
    ],
  ]) {
    test(`C10 ${run.name} standalone invalid sync tick during subscribe (${label}) propagates TypeError and cleans once`, async () => {
      const h = harness({
        run,
        failures: makeFailures(),
        onSubscribe({ event }) {
          event({ type: "tick", atMs: 0, callIdHash });
        },
      });
      await assert.rejects(
        h.done,
        (error) =>
          error instanceof TypeError &&
          error.message === "Expected an observed timeline event",
      );
      h.assertDetachedAndLateNoop({ disarms: [1], unsubscribes: 1 });
    });
  }

  test(`C10 ${run.name} standalone sync playback read failure during subscribe preserves frozen error`, async () => {
    const callbackFailure = Object.freeze(new Error("playback read failed"));
    const h = harness({
      run,
      failures: {
        remove: new Error("remove failed"),
        disarm: new Error("disarm failed"),
        unsubscribe: new Error("unsubscribe failed"),
      },
      onCurrentPlayback() {
        throw callbackFailure;
      },
      onSubscribe({ playback }) {
        playback();
      },
    });
    await assert.rejects(h.done, (error) => error === callbackFailure);
    h.assertDetachedAndLateNoop({
      disarms: [1],
      unsubscribes: 1,
      playbackReads: 1,
    });
  });

  // 4. Valid synchronous events during subscribe.
  test(`C10 ${run.name} valid sync setup inside subscribe continues to steps_complete`, async () => {
    const h = harness({
      run,
      onSubscribe(_, { emitSetup }) {
        emitSetup();
      },
    });
    h.event("proposal_presented", readback);
    h.audio("utt_c10_01", "readback");
    h.audio("utt_c10_02", "clarification");
    h.audio("utt_c10_03", "final");
    const res = await h.done;
    assert.equal((res.execution ?? res).reason, "steps_complete");
    if (run === executeAndVerifyCase) assert.ok(res.recordedEvents.length >= 6);
    h.assertDetachedAndLateNoop({
      disarms: [1, 1, 1, 1, 1],
      unsubscribes: 1,
      commands: 3,
      playbackReads: 3,
    });
  });

  for (const [terminal, expectedReason, expectedDisarms] of [
    ["sip_bye", "call_ended", [1, 1]],
    ["end", "missing_event", [1]],
  ]) {
    test(`C10 ${run.name} valid sync ${terminal} inside subscribe settles cleanly`, async () => {
      const h = harness({
        run,
        onSubscribe(callbacks, { emit, emitSetup }) {
          if (terminal === "sip_bye") {
            emitSetup();
            emit("sip_bye");
          } else callbacks.end();
        },
      });
      const res = await h.done;
      assert.equal((res.execution ?? res).reason, expectedReason);
      h.assertDetachedAndLateNoop({
        disarms: expectedDisarms,
        unsubscribes: 1,
      });
    });

    test(`C10 ${run.name} valid sync ${terminal} inside subscribe surfaces single unsubscribe failure`, async () => {
      const unsubscribeFailure = new Error("unsubscribe failed");
      const h = harness({
        run,
        failures: { unsubscribe: unsubscribeFailure },
        onSubscribe(callbacks, { emit, emitSetup }) {
          if (terminal === "sip_bye") {
            emitSetup();
            emit("sip_bye");
          } else callbacks.end();
        },
      });
      await assert.rejects(h.done, (error) => error === unsubscribeFailure);
      h.assertDetachedAndLateNoop({
        disarms: expectedDisarms,
        unsubscribes: 1,
      });
    });

    test(`C10 ${run.name} valid sync ${terminal} inside subscribe aggregates cleanup failures in order`, async () => {
      const failures = {
        remove: new Error("remove failed"),
        disarm: new Error("disarm failed"),
        unsubscribe: new Error("unsubscribe failed"),
      };
      const h = harness({
        run,
        failures,
        // Let session_ready advance to the second alarm before failing disarm.
        shouldFailDisarm: (count) =>
          terminal === "sip_bye" ? count > 1 : true,
        onSubscribe(callbacks, { emit, emitSetup }) {
          if (terminal === "sip_bye") {
            emitSetup();
            emit("sip_bye");
          } else callbacks.end();
        },
      });
      await assert.rejects(h.done, (error) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors, [
          failures.remove,
          failures.disarm,
          failures.unsubscribe,
        ]);
        return true;
      });
      h.assertDetachedAndLateNoop({
        disarms: expectedDisarms,
        unsubscribes: 1,
      });
    });
  }

  test(`C10 ${run.name} valid sync end before subscribe throws preserves subscribe error`, async () => {
    const subscribeFailure = new Error("subscribe failed");
    const h = harness({
      run,
      failures: { disarm: new Error("disarm failed") },
      onSubscribe({ end }) {
        end();
        throw subscribeFailure;
      },
    });
    await assert.rejects(h.done, (error) => error === subscribeFailure);
    h.assertDetachedAndLateNoop({ disarms: [1], unsubscribes: 0 });
  });
}
