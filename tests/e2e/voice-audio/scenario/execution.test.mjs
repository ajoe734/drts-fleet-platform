import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { fixtureFor } from "../evidence/format.mjs";
import { executeCase } from "./execution.mjs";
import { scenariosOf } from "./scenario-segments.mjs";
import {
  compileCase,
  createMonotonicClock,
  indexPlaybackAssets,
} from "./timeline.mjs";

const callIdHash = "call-a";

// Deliberately not corpus evidence. Only these isolated adapter tests supply
// stand-in clip identifiers, whether or not the corpus covers the case.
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
  source.scenario = options.scenario;
  const done = executeCase({
    caseId,
    scenario: options.scenario,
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

test("the source learns in the same turn that the run has stopped", async () => {
  const run = driver();
  run.ready();
  assert.equal(run.observer.running(), true);
  run.controller.abort();
  // The subscription ends only later. A clip sent in between has to be refused.
  assert.equal(run.observer.running(), false);
  assert.equal((await run.done).reason, "cancelled");
  run.closed();
});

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

test("an answered leg still needs the bound ACK, which cannot attest to two-way speech", async () => {
  const d = takeover();
  d.event("handoff_media_ack", 10, ack);
  d.event("handoff_connected", 12, leg);
  d.event("handoff_media_ack", 13, { ...ack, callIdHash: "other" });
  for (const key of ["leaseIdHash", "ownerIdHash", "agentChannelIdHash"])
    d.event("handoff_media_ack", 14, { ...ack, [key]: "other" });
  d.event("handoff_media_ack", 99, ack);
  const result = await d.done;
  assert.equal(result.state.handoffs.attempt.mediaAckAtMs, 99);
  assert.equal(result.state.waits.at(-1).status, "observed");
  assert.deepEqual(
    result.rejections.map((r) => r.code),
    ["handoff_not_connected", ...Array(3).fill("handoff_binding_mismatch")],
  );
  assert.deepEqual(result.gaps, [
    { reason: "unsupported_event_ref", step: 3, event_ref: "evt_h08_two_way" },
  ]);
  d.closed();
});

test("withdrawal or BYE between answer and ACK stops the case", async () => {
  for (const type of ["handoff_withdrawn", "sip_bye"]) {
    const d = takeover();
    d.event("handoff_connected", 50, leg);
    d.event(type, 60, lease);
    d.event("handoff_media_ack", 70, ack);
    const result = await d.done;
    assert.equal(result.reason, type === "sip_bye" ? "call_ended" : type);
    assert.equal(result.state.handoffs.attempt.mediaAckAtMs, null);
    d.closed();
  }
});

test("no answer expires on the lease even if the source goes silent", async () => {
  const d = takeover();
  d.expire();
  d.event("handoff_connected", 101, leg);
  const result = await d.done;
  assert.equal(result.reason, "no_answer");
  assert.equal(result.state.handoffs.attempt.expiredAtMs, 100);
  assert.equal(result.state.handoffs.attempt.answeredAtMs, null);
  d.closed();
});

test("an old, already decided or unversioned playback cannot release a reply", async () => {
  for (const invalidation of [
    ["proposal_presented", { ...first, proposalVersion: 2 }],
    [
      "proposal_presented",
      { ...first, proposalIdHash: "new", playbackGeneration: 2 },
    ],
    ["confirmation_decided", { ...first, decision: "correct" }],
    ["sip_bye", {}],
  ]) {
    const d = driver();
    d.ready();
    d.event("proposal_presented", 6, first);
    d.event(invalidation[0], 7, invalidation[1]);
    d.audio(8, "utt_c03_01", first);
    assert.equal(
      (await d.done).reason,
      invalidation[0] === "sip_bye" ? "call_ended" : "stale_generation",
    );
    assert.deepEqual(d.sent, []);
    d.closed();
  }
  const d = driver();
  d.ready();
  d.event("proposal_presented", 6, { ...first, playbackGeneration: undefined });
  d.audio(8, "utt_c03_01", first);
  assert.equal((await d.done).reason, "missing_playback_generation");
  assert.deepEqual(d.sent, []);
});

test("proposal TTL fences the media choice, including expiry inside the source read", async () => {
  for (const mode of ["alarm", "late", "during_read"]) {
    const d = driver("VA-C03", {
      onRead(time) {
        if (mode === "during_read") time.advance(1);
      },
    });
    d.ready();
    d.event("proposal_presented", 6, first);
    if (mode === "alarm") d.expire();
    d.audio(mode === "during_read" ? 99 : 100, "utt_c03_01", first);
    const result = await d.done;
    assert.equal(result.reason, "expired_proposal");
    assert.equal(result.state.calls[callIdHash].proposals.p.expiredAtMs, 100);
    assert.deepEqual(d.sent, []);
    d.closed();
  }
});

test("media wait is bounded from entry, even after irrelevant or repeated callbacks", async () => {
  const d = driver("VA-C03", { timeoutMs: 10 });
  d.ready();
  d.event("proposal_presented", 6, first);
  d.audio(12, "utt_c03_01", { ...first, phase: "playing" });
  d.event("proposal_presented", 15, first);
  d.expire();
  d.audio(17, "utt_c03_01", first);
  const result = await d.done;
  assert.equal(result.reason, "event_timeout");
  assert.equal(result.mediaWaits[0].endedAtMs, 16);
  assert.equal(result.mediaWaits[0].lastObserved.atMs, 12);
  assert.deepEqual(d.sent, []);
  d.closed();
});

test("silence, a delayed readiness event, and a premature session event never open playback", async () => {
  for (const mode of ["silent", "late", "premature"]) {
    const d = driver("VA-L07", { timeoutMs: 10 });
    if (mode === "late") {
      d.to(10);
      d.observer.event({
        type: "session_ready",
        atMs: 9,
        callIdHash,
        sessionIdHash: "s",
      });
    } else {
      if (mode === "premature")
        d.event("session_ready", 1, { sessionIdHash: "s" });
      d.expire();
    }
    d.audio(11, "utt_l07_01");
    const result = await d.done;
    assert.equal(result.reason, "event_timeout");
    assert.equal(result.state.waits[0].endedAtMs, 10);
    assert.deepEqual(d.sent, []);
    d.closed();
  }
});

test("abort before subscribing, while waiting or inside send is terminal", async () => {
  assert.equal(
    (
      await executeCase({
        caseId: "VA-C03",
        playbackIndex: testIndex("VA-C03"),
        signal: AbortSignal.abort(),
      })
    ).reason,
    "cancelled",
  );
  for (const when of ["waiting", "sending"]) {
    const d = driver("VA-C03", {
      onSend(obs, controller) {
        controller.abort();
        obs.playback();
      },
    });
    d.ready();
    d.event("proposal_presented", 6, first);
    const queued = d.alarm.wake;
    if (when === "waiting") d.controller.abort();
    d.audio(7, "utt_c03_01", first);
    d.observer.playback();
    queued();
    assert.equal((await d.done).reason, "cancelled");
    assert.equal(d.sent.length, when === "waiting" ? 0 : 1);
    d.closed();
  }
});

test("source completion during subscribe and receiver exceptions both detach", async () => {
  const ended = driver("VA-C03", {
    replay(obs) {
      obs.end();
    },
  });
  assert.equal((await ended.done).reason, "missing_event");
  ended.closed();
  const d = driver("VA-L07", {
    onSend() {
      throw new Error("receiver failed");
    },
  });
  d.ready();
  d.audio(8, "utt_l07_01");
  await assert.rejects(d.done, /receiver failed/);
  d.observer.playback();
  assert.equal(d.sent.length, 1);
  d.closed();
});

test("a clarification requires its observed reference and a matching branch", async () => {
  const d = driver("VA-L06");
  d.ready();
  d.audio(6, "utt_l06_01");
  d.observer.playback();
  d.audio(7, "utt_l06_02", { eventRef: "unrelated" });
  d.audio(8, "unsupported", { eventRef: "evt_l06_clarify" });
  assert.equal((await d.done).reason, "unavailable_branch");
  assert.equal(d.sent.length, 1);
});

const playing = {
  phase: "playing",
  eventRef: "evt_c04_rb_start",
  startedAtMs: 10,
};

test("C04 interrupts only at the specified observed position of active readback audio", async () => {
  const d = driver("VA-C04");
  d.ready();
  d.audio(1159, "utt_c04_01", playing);
  d.audio(1160, "utt_c04_01", { ...playing, eventRef: "other" });
  assert.equal(d.sent.length, 0);
  d.audio(1160, "utt_c04_01", playing);
  const result = await d.done;
  assert.equal(result.reason, "steps_complete");
  assert.equal(d.sent[0].media.barge_in_offset_ms, 1150);
  assert.deepEqual(result.state.calls[callIdHash].proposals, {});
  d.closed();
});

test("finished or superseded assistant playback cannot be interrupted by a stale snapshot", async () => {
  for (const stale of [
    { phase: "completed" },
    { playbackGeneration: 2, playbackIdHash: "new", phase: "playing" },
  ]) {
    const d = driver("VA-C04");
    d.ready();
    d.audio(1159, "utt_c04_01", { ...playing, ...stale });
    d.audio(1160, "utt_c04_01", playing);
    d.observer.end();
    assert.equal((await d.done).reason, "missing_event");
    assert.equal(d.sent.length, 0);
    d.closed();
  }
});

const assetRoot = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const manifest = JSON.parse(
  readFileSync(new URL("manifest.json", assetRoot), "utf8"),
);
const { playbackAssets } = await validateCorpus(manifest, { assetRoot });
const realIndex = indexPlaybackAssets(playbackAssets);

test("R05 uses actual indexed speech only after the tool observation, with no invented receipt", async () => {
  const d = driver("VA-R05", { index: realIndex });
  d.ready();
  const tool = {
    toolCallIdHash: "t",
    operationIdHash: "op",
    eventRef: "evt_r05_accepted",
  };
  d.event("tool_call_completed", 6, tool);
  d.audio(7, "utt_r05_01", { phase: "playing", startedAtMs: 6 });
  assert.deepEqual(d.sent, []);
  d.event("tool_call_started", 8, { toolCallIdHash: "t" });
  d.event("tool_call_completed", 9, tool);
  d.audio(11, "utt_r05_01", { phase: "playing", startedAtMs: 10 });
  d.observer.playback();
  d.observer.end();
  const result = await d.done;
  assert.equal(d.sent.length, 1);
  assert.deepEqual(
    d.sent[0].media,
    compileCase("VA-R05", realIndex).media_plan[0],
  );
  assert.equal(result.reason, "missing_event");
  assert.deepEqual(result.gaps[0].target, {
    type: "receipt_committed",
    eventRef: "evt_r05_final",
    operationIdHash: "op",
    callIdHash,
  });
  assert.deepEqual(result.state.calls[callIdHash].receipts, {});
  d.closed();
});

test("all 86 genuine inputs retain material gaps and stop without observations", async () => {
  const ids = loadCaseMap().cases.map((c) => c.case_id);
  assert.equal(ids.length, 86);
  const missing = new Set();
  let blocked = 0;
  const table = [];
  const calls = [];
  const turns = (rows) => rows.map((r) => r.turn_id).join(", ") || "—";
  for (const [id, scenario] of ids.flatMap((id) => [
    [id],
    ...(scenariosOf(fixtureFor(id))?.ids ?? []).map((name) => [id, name]),
  ])) {
    const row = fixtureFor(id);
    const before = structuredClone(row);
    const plan = compileCase(id, realIndex, { scenario });
    const d = driver(id, { index: realIndex, scenario });
    if (d.observer) d.observer.end();
    const result = await d.done;
    assert.equal(result.case_id, id);
    assert.deepEqual(d.sent, [], id);
    assert.deepEqual(row, before, id);
    if (plan.gaps.length) {
      const unchosen = scenario === undefined && scenariosOf(row) !== null;
      assert.equal(
        result.reason,
        unchosen ? "scenario_required" : "missing_material",
        id,
      );
      assert.equal(d.observer, undefined, id);
      assert.deepEqual(result.gaps, plan.gaps, id);
      for (const { turn_id } of result.gaps) if (turn_id) missing.add(turn_id);
      blocked++;
    } else {
      assert.equal(result.reason, "missing_event", id);
      assert.equal(result.gaps[0].target.type, "session_ready", id);
      d.closed();
    }
    const cells = [
      turns(plan.media_plan),
      turns(plan.gaps.filter(({ turn_id }) => turn_id)),
      result.reason,
      String(result.commands.length),
    ];
    if (scenario === undefined)
      table.push([id, String(plan.steps.length), ...cells]);
    else calls.push([id, scenario, String(plan.steps.length), ...cells]);
  }
  // 32 cases lack a recording, and four need to be told which call to make.
  assert.equal(blocked, 36);
  assert.equal(missing.size, 44);
  // The published per-case table is the gap list the original card consumes.
  const [, section] = readFileSync(
    new URL("execution.md", import.meta.url),
    "utf8",
  ).split("## 86 案實際素材及空觀測執行結果\n");
  const documented = section
    .split("\n#")[0]
    .split("\n")
    .filter((line) => line.startsWith("| VA-"))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
  // The second table has a column for the call.
  const wide = (cells) => cells.length === 7;
  assert.deepEqual(
    documented.filter((cells) => !wide(cells)),
    table,
  );
  assert.deepEqual(documented.filter(wide), calls);
});

// Its two turns are two calls. Only the second one has a recording.
test("G09 does not dial for its shuttle call while the taxi call has no recording", async () => {
  const plan = compileCase("VA-G09", realIndex);
  assert.deepEqual(
    plan.media_plan.map(({ turn_id }) => turn_id),
    ["utt_g09_02"],
  );
  const d = driver("VA-G09", {
    index: realIndex,
    replay: () => assert.fail("a source was subscribed"),
  });
  const result = await d.done;
  assert.equal(result.reason, "missing_material");
  assert.deepEqual(
    result.gaps.map(({ step, turn_id }) => [step, turn_id]),
    [[1, "utt_g09_01"]],
  );
  assert.deepEqual([result.commands, d.sent], [[], []]);
});

for (const [id, ...turns] of [
  ["VA-L01", "utt_l01_01", "utt_l01_02", "utt_l01_03"],
  ["VA-L05", "utt_l05_01", "utt_l05_02", "utt_l05_03", "utt_l05_04"],
  ["VA-L06", "utt_l06_01", "utt_l06_02"],
  ["VA-L07", "utt_l07_01"],
  ["VA-L08", "utt_l08_01", "utt_l08_02"],
  ["VA-C01", "utt_c01_01"],
  ["VA-C02", "utt_c02_01", "utt_c02_02"],
  ["VA-C03", "utt_c03_01", "utt_c03_02"],
  ["VA-C04", "utt_c04_01"],
  ["VA-C05", "utt_c05_01"],
  ["VA-C09", "utt_c09_01"],
  ["VA-C11", "utt_c11_01", "utt_c11_02"],
  ["VA-H03", "utt_h03_01"],
  ["VA-H04", "utt_h04_01", "utt_h04_02"],
  ["VA-H05", "utt_h05_01"],
  ["VA-H08", "utt_h08_01"],
  ["VA-S02", "utt_s02_01", "utt_s02_02"],
]) {
  test(`${id} has every caller turn in the real manifest and still waits for observations`, async () => {
    const plan = compileCase(id, realIndex);
    assert.deepEqual(plan.gaps, []);
    assert.deepEqual(
      plan.media_plan.map((media) => media.turn_id),
      turns,
    );
    const d = driver(id, { index: realIndex });
    d.observer.end();
    const result = await d.done;
    assert.equal(result.reason, "missing_event");
    assert.equal(result.gaps[0].target.type, "session_ready");
    assert.deepEqual(result.commands, []);
    assert.deepEqual(d.sent, []);
    d.closed();
  });
}

test("C10 follow-up speech after a clarification still respects the original proposal expiry", async () => {
  for (const atMs of [99, 100]) {
    const d = driver("VA-C10");
    d.ready();
    const readback = { ...first, eventRef: "evt_c10_rb" };
    d.event("proposal_presented", 6, readback);
    d.audio(7, "utt_c10_01", readback);
    d.audio(atMs, "utt_c10_02", {
      ...readback,
      playbackIdHash: "clarification",
    });
    d.observer.end();
    const result = await d.done;
    assert.equal(d.sent.length, atMs < 100 ? 2 : 1);
    assert.equal(
      result.reason,
      atMs < 100 ? "missing_event" : "expired_proposal",
    );
    d.closed();
  }
});

// The question of C10 has a recording. The reply within the 120 seconds has
// none, and the recorded reply after them belongs to another call.
test("C10 does not dial while the reply within its 120 seconds has no recording", async () => {
  const plan = compileCase("VA-C10", realIndex);
  assert.equal(plan.readiness, "blocked");
  assert.deepEqual(
    plan.media_plan.map(({ turn_id }) => turn_id),
    ["utt_c10_01", "utt_c10_03"],
  );
  const d = driver("VA-C10", {
    index: realIndex,
    replay: () => assert.fail("a source was subscribed"),
  });
  const result = await d.done;
  assert.equal(result.reason, "missing_material");
  assert.deepEqual(result.gaps, [
    {
      step: 3,
      turn_id: "utt_c10_02",
      reason: "no_playback_asset_for_case_turn",
    },
  ]);
  assert.deepEqual([result.commands, d.sent], [[], []]);
});

/** The registered C10 clips, and a stand-in for the reply that has none. */
const c10Index = () => {
  const index = new Map(realIndex);
  for (const [key, assets] of testIndex("VA-C10"))
    if (assets[0].turn_id === "utt_c10_02") index.set(key, assets);
  return index;
};
const C10_TTL_MS = 120_000;
const c10Readback = {
  ...first,
  eventRef: "evt_c10_rb",
  expiresMs: 6 + C10_TTL_MS,
};
const answered = { ...c10Readback, playbackIdHash: "policy-answer" };
/** C10 until the caller has asked about the luggage. */
function askedC10() {
  const d = driver("VA-C10", {
    index: c10Index(),
    timeoutMs: C10_TTL_MS * 2,
  });
  d.ready();
  d.event("proposal_presented", 6, c10Readback);
  d.audio(7, "utt_c10_01", c10Readback);
  assert.equal(d.sent.length, 1);
  return d;
}

test("C10 asks with the registered clip, once, after the whole readback", async () => {
  const d = driver("VA-C10", { index: c10Index() });
  d.ready();
  d.audio(6, "utt_c10_01", c10Readback);
  assert.deepEqual(d.sent, [], "before the offer was read back");
  d.event("proposal_presented", 7, c10Readback);
  for (const [at, fields] of [
    [8, { phase: "playing" }],
    [9, { playbackIdHash: "other-clip" }],
    [10, { proposalIdHash: "other" }],
    [11, { proposalVersion: 2 }],
  ]) {
    d.audio(at, "utt_c10_01", { ...c10Readback, ...fields });
    assert.deepEqual(d.sent, [], JSON.stringify(fields));
  }
  d.audio(12, "utt_c10_01", c10Readback);
  d.audio(13, "utt_c10_01", c10Readback);
  d.observer.end();
  const result = await d.done;
  assert.equal(d.sent.length, 1);

  const row = manifest.utterances.find(
    ({ turn_id }) => turn_id === "utt_c10_01",
  );
  const pcmu = readFileSync(new URL(row.transcoded.location, assetRoot));
  assert.equal(
    d.sent[0].media.transcoded_sha256,
    createHash("sha256").update(pcmu).digest("hex"),
  );
  // Nothing that the caller side gets says what the case expects.
  assert.deepEqual(d.sent[0], {
    type: "play",
    case_id: "VA-C10",
    callIdHash,
    sessionIdHash: "session",
    playbackGeneration: 1,
    playbackIdHash: "pb1",
    atMs: 12,
    media: {
      step: 2,
      turn_id: "utt_c10_01",
      barge_in_offset_ms: null,
      utterance_id: row.utterance_id,
      source_type: "synthetic_tts",
      partition: "dev_tuning",
      original_sha256: row.original.sha256,
      transcoded_sha256: row.transcoded.sha256,
      overlays: [],
    },
  });
  // The question decided nothing and ordered nothing.
  const call = result.state.calls[callIdHash];
  assert.equal(call.proposals.p.decided, false);
  assert.deepEqual(call.receipts, {});
  assert.equal(result.reason, "missing_event");
  assert.deepEqual(result.gaps, [
    { reason: "missing_event", step: 3, turn_id: "utt_c10_02" },
  ]);
  d.closed();
});

test("a C10 order cannot come from the luggage question", async () => {
  // No confirmation at all: the receipt is refused, and the run stays open.
  const bare = askedC10();
  bare.event("receipt_committed", 20, {
    operationIdHash: "op",
    receiptIdHash: "receipt",
    proposalIdHash: "p",
    proposalVersion: 1,
  });
  bare.observer.end();
  const refused = await bare.done;
  assert.deepEqual(
    refused.rejections.map(({ code }) => code),
    ["receipt_without_confirmed_proposal"],
  );
  assert.deepEqual(refused.state.calls[callIdHash].receipts, {});
  assert.equal(refused.reason, "missing_event");

  // The assistant took the question for a yes: the run ends there.
  for (const decision of ["confirm", "reject", "correct"]) {
    const d = askedC10();
    d.event("confirmation_decided", 20, { ...c10Readback, decision });
    d.observer.end();
    const result = await d.done;
    assert.equal(result.reason, "stale_generation", decision);
    assert.deepEqual(
      d.sent.map(({ media }) => media.turn_id),
      ["utt_c10_01"],
      decision,
    );
    d.closed();
  }
});

test("the C10 reply keeps the 120 seconds of its readback across the question", async () => {
  const expiresMs = c10Readback.expiresMs;
  for (const atMs of [expiresMs - 1, expiresMs]) {
    const d = askedC10();
    d.event("tool_call_started", 20, {
      toolCallIdHash: "search",
      name: "search_service_knowledge",
    });
    d.event("tool_call_completed", 30, {
      toolCallIdHash: "search",
      outcome: "ok",
    });
    assert.equal(d.sent.length, 1, "the lookup releases nothing");
    d.audio(atMs, "utt_c10_02", answered);
    d.observer.end();
    const result = await d.done;
    const inTime = atMs < expiresMs;
    assert.equal(d.sent.length, inTime ? 2 : 1);
    assert.equal(result.reason, inTime ? "missing_event" : "expired_proposal");
    d.closed();
  }
});

test("a C10 offer that changed after the question needs a new readback", async () => {
  for (const changed of [
    { proposalVersion: 2 },
    { proposalIdHash: "p2" },
    { proposalVersion: 2, expiresMs: c10Readback.expiresMs * 2 },
  ]) {
    const d = askedC10();
    const next = {
      ...c10Readback,
      playbackGeneration: 2,
      playbackIdHash: "pb2",
      ...changed,
    };
    d.event("proposal_presented", 20, next);
    // Neither the old offer nor the new one can be accepted "like before".
    for (const [at, readback] of [
      [21, answered],
      [22, next],
    ])
      d.audio(at, "utt_c10_02", readback);
    d.observer.end();
    const result = await d.done;
    assert.equal(result.reason, "stale_generation");
    assert.equal(d.sent.length, 1, JSON.stringify(changed));
    d.closed();
  }
});

test("a playback already cancelled or presented as complete cannot be used for C04", async () => {
  for (const cause of ["cancelled", "presented"]) {
    const d = driver("VA-C04");
    d.ready();
    if (cause === "cancelled")
      d.audio(1150, "utt_c04_01", {
        ...playing,
        phase: "cancelled",
        playbackIdHash: "pb1",
      });
    else d.event("proposal_presented", 1150, { ...first, expiresMs: 2000 });
    d.audio(1160, "utt_c04_01", { ...playing, playbackIdHash: "pb1" });
    d.observer.end();
    assert.equal((await d.done).reason, "missing_event");
    assert.deepEqual(d.sent, []);
  }
});

test("invalid wait budgets cannot start a subscription", async () => {
  for (const timeoutMs of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const d = driver("VA-C03", { timeoutMs });
    await assert.rejects(d.done, TypeError);
    assert.equal(d.observer, undefined);
  }
});

test("a delayed BYE behind the observed clock cannot leave the caller free to speak", async () => {
  const d = driver();
  d.ready();
  d.event("proposal_presented", 6, first);
  d.audio(10, "utt_c03_01", { ...first, phase: "playing" });
  d.observer.event({ type: "sip_bye", atMs: 9, callIdHash });
  d.audio(11, "utt_c03_01", first);
  d.observer.end();
  const result = await d.done;
  assert.equal(d.sent.length, 0);
  assert.equal(result.reason, "non_monotonic_clock");
  assert.equal(result.rejections.at(-1).code, "non_monotonic_clock");
  d.closed();
});

test("abort records the actual stop time, even in a silent media wait", async () => {
  const d = driver();
  d.ready();
  d.event("proposal_presented", 6, first);
  d.to(45);
  d.controller.abort();
  const result = await d.done;
  assert.equal(result.reason, "cancelled");
  assert.equal(result.mediaWaits[0].endedAtMs, 45);
  assert.deepEqual(result.commands, []);
  d.closed();
});
