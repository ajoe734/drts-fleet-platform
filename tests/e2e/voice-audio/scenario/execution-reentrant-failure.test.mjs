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

// As in execution-reentrant-cancellation.test.mjs, stand-in clip identifiers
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

function driver(onSend, { verify = false } = {}) {
  const time = createMonotonicClock();
  const controller = new AbortController();
  const sent = [];
  let observer;
  let live;
  let alarm;
  let savedWake;
  let unsubscribed = 0;
  const options = {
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
        savedWake = wake;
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
  };
  const done = verify ? executeAndVerifyCase(options) : executeCase(options);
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
    done,
    event,
    audio,
    first() {
      audio(7, { ...readback, turnId: "utt_c10_01" });
    },
    assertDetachedAndLateNoop() {
      assert.equal(unsubscribed, 1);
      assert.equal(alarm, undefined);
      assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
      const lateAudioAt = Math.max(9, time.now() + 1);
      audio(lateAudioAt);
      observer.playback();
      event("sip_bye", lateAudioAt + 1);
      observer.end();
      observer.error();
      controller.abort();
      savedWake?.();
      assert.equal(sent.length, 1);
      assert.equal(unsubscribed, 1);
      assert.equal(alarm, undefined);
      assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
    },
  };
}

function triggerTerminal(d, kind) {
  if (kind === "abort") d.controller.abort();
  else if (kind === "end") d.observer.end();
  else if (kind === "error") d.observer.error();
  else if (kind === "expired_proposal") d.audio(readback.expiresMs);
  else if (kind === "sip_bye") d.event("sip_bye", 8);
}

for (const kind of ["abort", "end", "error"]) {
  test(`C10 synchronous ${kind} inside send does not mask receiver exception`, async () => {
    const failure = new Error("receiver failed");
    const d = driver(() => {
      triggerTerminal(d, kind);
      d.observer.playback();
      throw failure;
    });
    d.first();
    await assert.rejects(d.done, (err) => err === failure);
    assert.equal(d.sent.length, 1);
    assert.equal(d.sent[0].media.turn_id, "utt_c10_01");
    assert.equal(d.sent[0].playbackIdHash, "readback");
    d.assertDetachedAndLateNoop();
  });
}

for (const kind of ["expired_proposal", "sip_bye"]) {
  test(`C10 synchronous ${kind} inside send does not mask receiver exception`, async () => {
    const failure = new Error("receiver failed");
    const d = driver(() => {
      triggerTerminal(d, kind);
      d.observer.playback();
      throw failure;
    });
    d.first();
    await assert.rejects(d.done, (err) => err === failure);
    assert.equal(d.sent.length, 1);
    assert.equal(d.sent[0].media.turn_id, "utt_c10_01");
    assert.equal(d.sent[0].playbackIdHash, "readback");
    d.assertDetachedAndLateNoop();
  });
}

test("C10 standalone receiver exception inside send rejects and detaches", async () => {
  const failure = new Error("receiver failed");
  const d = driver(() => {
    throw failure;
  });
  d.first();
  await assert.rejects(d.done, (err) => err === failure);
  assert.equal(d.sent.length, 1);
  assert.equal(d.sent[0].media.turn_id, "utt_c10_01");
  assert.equal(d.sent[0].playbackIdHash, "readback");
  d.assertDetachedAndLateNoop();
});

for (const [kind, expectedReason, expectedGaps] of [
  ["abort", "cancelled", []],
  [
    "end",
    "missing_event",
    [{ reason: "missing_event", step: 2, turn_id: "utt_c10_01" }],
  ],
  ["error", "source_error", []],
]) {
  test(`C10 standalone synchronous ${kind} inside send settles after return without advancing`, async () => {
    const d = driver(() => {
      triggerTerminal(d, kind);
      d.observer.playback();
    });
    d.first();
    const result = await d.done;
    assert.equal(result.reason, expectedReason);
    assert.deepEqual(result.gaps, expectedGaps);
    assert.equal(result.commands.length, 1);
    assert.deepEqual(result.commands, d.sent);
    assert.deepEqual(result.rejections, []);
    assert.equal(result.mediaWaits.length, 1);
    assert.equal(result.mediaWaits[0].endedAtMs, 7);
    assert.equal(result.mediaWaits[0].lastObserved.playbackIdHash, "readback");
    d.assertDetachedAndLateNoop();
  });
}

for (const kind of ["abort", "end", "error", "throw_only"]) {
  test(`C10 executeAndVerifyCase propagates receiver exception (${kind})`, async () => {
    const failure = new Error("receiver failed");
    const d = driver(
      () => {
        if (kind !== "throw_only") {
          triggerTerminal(d, kind);
          d.observer.playback();
        }
        throw failure;
      },
      { verify: true },
    );
    d.first();
    await assert.rejects(d.done, (err) => err === failure);
    assert.equal(d.sent.length, 1);
    d.assertDetachedAndLateNoop();
  });
}
