import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { executeCase } from "./execution.mjs";
import {
  REJECTIONS,
  compileAllCases,
  compileCase,
  indexPlaybackAssets,
} from "./timeline.mjs";
import { VERIFICATION_REASONS, executeAndVerifyCase } from "./verification.mjs";

const caseId = "VA-C10";
const callIdHash = "call-a";
const invite = { type: "sip_invite", callIdHash, atMs: 1 };
const ready = [
  invite,
  { type: "sip_answer", callIdHash, atMs: 2, status: 200 },
  { type: "bridge_join", callIdHash, atMs: 3, bridgeIdHash: "bridge" },
  { type: "rtp_first_frame", callIdHash, atMs: 4, direction: "in" },
  { type: "session_ready", callIdHash, atMs: 5, sessionIdHash: "session" },
];
const readback = {
  type: "proposal_presented",
  callIdHash,
  atMs: 14,
  eventRef: "evt_c10_rb",
  proposalIdHash: "p",
  proposalVersion: 1,
  playbackGeneration: 1,
  playbackIdHash: "readback",
  expiresMs: 100,
};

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

function driver(run, failures = {}, input = { caseId, playbackIndex }) {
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
  const options = {
    ...input,
    callIdHash,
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
        const alarm = { deadline, wake, disarms: 0 };
        alarms.push(alarm);
        return () => {
          alarm.disarms++;
          clean("disarm");
        };
      },
    },
    source: {
      subscribe(callbacks) {
        observer = callbacks;
        return () => clean("unsubscribe");
      },
      currentPlayback() {
        playbackReads++;
        return {
          ...readback,
          atMs: now,
          phase: "completed",
          turnId: "utt_c10_01",
        };
      },
    },
    send(command) {
      sent.push(command);
    },
  };
  const done =
    run === executeCase
      ? run(options)
      : run(options, { tools: false, proposal: { proposalIdHash: "p" } });
  assert.equal(reads, 1);
  assert.equal(alarms[0].deadline, 10);
  assert.equal(getEventListeners(signal, "abort").length, 1);

  function assertCleanup(deadlines = [10], turns = []) {
    assert.equal(playbackReads, turns.length);
    assert.deepEqual(
      sent.map(({ media }) => media.turn_id),
      turns,
    );
    assert.deepEqual(getEventListeners(signal, "abort"), []);
    assert.deepEqual(
      alarms.map(({ deadline, disarms }) => [deadline, disarms]),
      deadlines.map((deadline) => [deadline, 1]),
    );
    assert.deepEqual(cleanup, [
      ...deadlines.slice(1).map(() => "disarm"),
      "remove",
      "disarm",
      "unsubscribe",
    ]);
  }

  return {
    done,
    observer,
    get reads() {
      return reads;
    },
    event(input, deliveryMs = input.atMs, failure) {
      now = deliveryMs;
      nextFailure = failure;
      const before = reads;
      const accepted = observer.event(input);
      assert.equal(reads, before + 1);
      return accepted;
    },
    assertCleanup,
    assertStopped(deadlines, turns) {
      const stoppedReads = reads;
      assertCleanup(deadlines, turns);
      observer.event(invite);
      observer.playback();
      observer.end();
      observer.error();
      controller.abort();
      for (const alarm of alarms) alarm.wake();
      assert.equal(reads, stoppedReads);
      assertCleanup(deadlines, turns);
    },
  };
}

const assetRoot = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const manifest = JSON.parse(
  readFileSync(new URL("manifest.json", assetRoot), "utf8"),
);
const { playbackAssets } = await validateCorpus(manifest, { assetRoot });
const realIndex = indexPlaybackAssets(playbackAssets);
const plans = compileAllCases(realIndex);
// Cases with missing material stop before subscribe (see execution.test.mjs).
const subscribable = plans.filter((plan) => plan.gaps.length === 0);

for (const run of [executeCase, executeAndVerifyCase]) {
  test(
    `86-case manifest: ${run.name} rejects on the first invite clock failure alone`,
    { timeout: 2000 },
    async () => {
      assert.equal(plans.length, 86);
      assert.equal(subscribable.length, 39);
      for (const { case_id: id } of subscribable) {
        const d = driver(run, {}, { caseId: id, playbackIndex: realIndex });
        const failure = new Error(`${id} invite clock failed`);
        assert.doesNotThrow(() => d.event(invite, invite.atMs, failure), id);
        await assert.rejects(d.done, (error) => error === failure, id);
        assert.equal(d.reads, 2, id);
        d.assertCleanup();
      }
    },
  );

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
        assert.doesNotThrow(() => d.event(invite, 1, failure));
        await assert.rejects(d.done, (error) => error === failure);
        assert.equal(d.reads, 2);
        d.assertStopped();
      },
    );
  }

  for (const failCleanup of [false, true]) {
    test(`C10 ${run.name} ordinary invite, unsubscribe throws=${failCleanup}`, async () => {
      const unsubscribe = new Error("unsubscribe");
      const d = driver(run, failCleanup ? { unsubscribe } : {});
      assert.equal(d.event(invite), true);
      d.observer.end();
      if (failCleanup)
        await assert.rejects(d.done, (error) => error === unsubscribe);
      else {
        const result = await d.done;
        const execution = result.execution ?? result;
        assert.equal(execution.reason, "missing_event");
        assert.equal(execution.state.calls[callIdHash].stage, "invited");
        if (run === executeAndVerifyCase)
          assert.deepEqual(result.recordedEvents, [invite]);
      }
      d.assertStopped();
    });
  }

  // Session ready at 5 ms starts a second wait with deadline 15 ms. The
  // source timestamp alone cannot distinguish these three deliveries.
  for (const deliveryMs of [14, 15, 16]) {
    test(`C10 ${run.name} readback at 14 delivered at ${deliveryMs} ms`, async () => {
      const d = driver(run);
      for (const event of ready) d.event(event);
      const timely = deliveryMs === 14;
      assert.equal(d.event(readback, deliveryMs), timely ? true : undefined);
      d.observer.playback();
      if (timely) d.observer.end();
      const result = await d.done;
      const execution = result.execution ?? result;
      assert.equal(
        execution.reason,
        timely ? "missing_event" : "event_timeout",
      );
      assert.equal(
        execution.state.waits[1].status,
        timely ? "observed" : "timeout",
      );
      assert.deepEqual(execution.rejections, []);
      if (run === executeAndVerifyCase) {
        assert.deepEqual(result.recordedEvents, [...ready, readback]);
        assert.deepEqual(execution.recordedEvidence, result.recordedEvents);
        assert.equal(result.verification.passed, timely);
        assert.equal(
          result.verification.proposal.presentedVersions.length,
          timely ? 1 : 0,
        );
        if (!timely)
          assert.ok(
            result.verification.reasons.includes(
              VERIFICATION_REASONS.MISSING_PROPOSAL_READBACK,
            ),
          );
      }
      if (timely) d.assertStopped([10, 15, 24, 24], ["utt_c10_01"]);
      else d.assertStopped([10, 15]);
    });
  }
}

test("C10 raw diagnostics retain foreign, rejected and stopped events without scoring them", async () => {
  const d = driver(executeAndVerifyCase);
  for (const event of ready) d.event(event);
  const foreign = { ...readback, callIdHash: "other", atMs: 7 };
  const stale = { ...readback, atMs: 6 };
  assert.equal(d.event(foreign), undefined);
  assert.equal(d.event(stale, 7), false);
  assert.equal(d.event(readback), true);
  d.observer.end();
  // Same turn, before finally disarms the alarm. The tap must still detect
  // injection, but neither callback can reopen the wait or read the clock.
  const injected = { ...readback, syntheticSuccess: true };
  const stoppedReads = d.reads;
  assert.equal(d.observer.event(readback), undefined);
  assert.equal(d.observer.event(injected), undefined);
  assert.equal(d.reads, stoppedReads);
  const { execution, recordedEvents, verification } = await d.done;
  assert.deepEqual(recordedEvents, [
    ...ready,
    foreign,
    stale,
    readback,
    readback,
    injected,
  ]);
  assert.deepEqual(execution.recordedEvidence, recordedEvents);
  assert.deepEqual(execution.rejections, [
    { accepted: false, code: REJECTIONS.NON_MONOTONIC_CLOCK, event: stale },
  ]);
  assert.deepEqual(
    verification.proposal.presentedVersions.map((v) => v.sourceIndex),
    [7],
  );
  assert.equal(verification.passed, false);
  assert.ok(
    verification.reasons.includes(
      VERIFICATION_REASONS.FORBIDDEN_SUCCESS_INJECTION,
    ),
  );
  d.assertStopped([10, 15, 24]);
});
