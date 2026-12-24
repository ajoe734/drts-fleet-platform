import assert from "node:assert/strict";
import test from "node:test";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { createCallSource } from "../scenario/call-source.mjs";
import { executeCase } from "../scenario/execution.mjs";
import { formalReply } from "../scenario/formal-wire.mjs";
import {
  compileCase,
  createMonotonicClock,
  indexPlaybackAssets,
} from "../scenario/timeline.mjs";
import { FAULT_KINDS, scheduleFaults } from "./fault-policy.mjs";
import { scenarioFaultEvents } from "./fault-scenario-source.mjs";

// Offline only. The clock and the observations are stand-ins. executeCase,
// createCallSource and scheduleFaults are the formal ones.

const hashId = createCorrelationHasher(Buffer.alloc(32, 7));
const callIdHash = hashId("call", "call-1");
const sessionIdHash = hashId("session", "session-1");
const channelIdHash = hashId("channel", "channel-1");
const greeting = hashId("playback", "greeting");
const readback = hashId("playback", "readback");

const plan = {
  seed: "seed",
  callIdHash,
  sessionIdHash,
  channelIdHash,
  generation: 3,
  operationRef: "operation",
  startedAtMs: 0,
  triggerTimeoutMs: 3000,
  recoveryTimeoutMs: 50,
  cleanupTimeoutMs: 10,
  faults: ["barge_in", "echo"],
  handoff: null,
};
const connection = {
  atMs: 6,
  callIdHash,
  sessionIdHash,
  generation: 3,
  channelIdHash,
};

function testClock() {
  const { now, advance } = createMonotonicClock();
  const alarms = new Set();
  return {
    now,
    at(deadline, wake) {
      const alarm = { deadline, wake };
      alarms.add(alarm);
      return () => alarms.delete(alarm);
    },
    to(atMs) {
      for (;;) {
        const [due] = [...alarms]
          .filter(({ deadline }) => deadline <= atMs)
          .sort((a, b) => a.deadline - b.deadline);
        if (!due) break;
        alarms.delete(due);
        advance(due.deadline - now());
        due.wake();
      }
      advance(atMs - now());
    },
  };
}

// The wiring the README describes: note each notification, then pass it on.
function recorded(source, clock, id, playbacks) {
  return {
    ...source,
    subscribe: (callbacks) =>
      source.subscribe({
        ...callbacks,
        playback() {
          playbacks.push({
            receivedAtMs: clock.now(),
            playback: structuredClone(source.currentPlayback(id)),
          });
          callbacks.playback();
        },
      }),
  };
}

// Stand-in clip identifiers, not corpus evidence.
const testIndex = (caseId) =>
  indexPlaybackAssets(
    compileCase(caseId)
      .steps.filter((step) => step.turn_id)
      .map(({ turn_id }) => ({
        case_id: caseId,
        turn_id,
        partition: "dev_tuning",
        source_type: "synthetic_tts",
        utterance_id: `test-${turn_id}`,
        original: { sha256: `original-${turn_id}` },
        transcoded: { sha256: `ulaw-${turn_id}` },
      })),
  );

/** VA-C04 with a greeting before the readback that the caller interrupts. */
async function recordCase() {
  const clock = testClock();
  const playbacks = [];
  let observer;
  let live = null;
  const source = {
    subscribe(callbacks) {
      observer = callbacks;
      return () => {};
    },
    currentPlayback: () => live,
  };
  const done = executeCase({
    caseId: "VA-C04",
    playbackIndex: testIndex("VA-C04"),
    callIdHash,
    clock,
    source: recorded(source, clock, callIdHash, playbacks),
    timeoutMs: 5000,
    send() {},
  });
  const event = (type, atMs, fields) => {
    clock.to(atMs);
    observer.event({ callIdHash, type, atMs, ...fields });
  };
  const heard = (atMs, phase, playbackIdHash, startedAtMs, fields) => {
    clock.to(atMs);
    live = {
      callIdHash,
      atMs,
      phase,
      startedAtMs,
      playbackIdHash,
      playbackGeneration: 1,
      ...fields,
    };
    observer.playback();
  };
  event("sip_invite", 1);
  event("sip_answer", 2, { status: 200 });
  event("bridge_join", 3, { bridgeIdHash: "bridge" });
  event("rtp_first_frame", 4, { direction: "in" });
  event("session_ready", 5, { sessionIdHash });
  heard(30, "playing", greeting, 20);
  heard(60, "playing", greeting, 20);
  heard(200, "completed", greeting, 20);
  const interrupted = { eventRef: "evt_c04_rb_start", turnId: "utt_c04_01" };
  heard(1000, "playing", readback, 900, interrupted);
  heard(2050, "playing", readback, 900, interrupted);
  return { result: await done, playbacks };
}

const { result, playbacks: log } = await recordCase();
const END = 2050;

const convert = (playbacks = log, options = {}) =>
  scenarioFaultEvents(
    { ...plan, ...options.plan },
    { playbacks, connections: options.connections ?? [connection] },
    options.nowMs ?? END,
  );
const schedule = (events, options = {}) =>
  scheduleFaults({ ...plan, ...options.plan }, events, options.nowMs ?? END);
/** A log entry delivered when it was observed, as an uncongested loop would. */
const playing = (atMs, startedAtMs, playbackIdHash, fields) => ({
  receivedAtMs: atMs,
  playback: {
    callIdHash,
    atMs,
    phase: "playing",
    startedAtMs,
    playbackIdHash,
    playbackGeneration: 1,
    ...fields,
  },
});
/** Nothing was converted, and the formal schedule therefore keeps waiting. */
function assertRefused({ events, refused }, reasons) {
  assert.deepEqual(events, []);
  assert.deepEqual(
    refused.map(({ reason }) => reason),
    reasons,
  );
  assert.ok(schedule(events).every(({ status }) => status === "waiting"));
}

test("executeCase's playbacks trigger barge_in and echo through the formal schedule", () => {
  assert.equal(result.reason, "steps_complete");
  assert.equal(result.commands[0].playbackIdHash, readback);
  assert.deepEqual(
    log.map(({ receivedAtMs, playback }) => [receivedAtMs, playback.phase]),
    [
      [30, "playing"],
      [60, "playing"],
      [200, "completed"],
      [1000, "playing"],
      [2050, "playing"],
    ],
  );

  const { events, refused, unsupported } = convert();
  assert.deepEqual([refused, unsupported], [[], []]);
  // Five notifications, two playbacks, each at its real start.
  assert.deepEqual(
    events.map(({ type, atMs, playbackIdHash }) => [
      type,
      atMs,
      playbackIdHash,
    ]),
    [
      ["assistant_audio_started", 20, greeting],
      ["assistant_audio_started", 900, readback],
    ],
  );
  // Each seed selects a different playback for each fault.
  for (const [seed, occurrences] of [
    ["seed-1", { barge_in: 1, echo: 2 }],
    ["seed-3", { barge_in: 2, echo: 1 }],
  ]) {
    const triggers = schedule(events, { plan: { mediaWindow: 2, seed } });
    assert.equal(triggers.length, 2);
    for (const trigger of triggers) {
      const event = events[occurrences[trigger.kind] - 1];
      assert.equal(trigger.status, "triggered");
      assert.equal(trigger.triggerId, event.eventId);
      assert.equal(trigger.triggeredAtMs, event.atMs);
      assert.equal(trigger.playbackIdHash, event.playbackIdHash);
      assert.equal(trigger.playbackGeneration, 1);
      assert.equal(trigger.channelIdHash, channelIdHash);
    }
  }
});

test("the formal call source's interrupted readback triggers both faults", async () => {
  const CALL = "scenario-call@127.0.0.1";
  const CARRIER = "1766480000.1";
  const SESSION = "voice-session-1";
  const clock = testClock();
  const playbacks = [];
  const line = createCallSource({
    caseId: "VA-C04",
    playbackIndex: testIndex("VA-C04"),
    callId: CALL,
    hashId,
    clock,
    wallNow: () => clock.now(),
    ua: { dial() {}, play() {}, hangup() {} },
  });
  const done = executeCase({
    caseId: "VA-C04",
    playbackIndex: testIndex("VA-C04"),
    callIdHash: line.callIdHash,
    source: recorded(line.source, clock, line.callIdHash, playbacks),
    send: line.send,
    clock,
    timeoutMs: 5000,
  });
  // The API side sees the connection generation in the Worker's own request.
  let reply;
  let seen;
  const post = line.observeFetch(async (_url, { body }) => {
    const { trustedContext } = JSON.parse(body);
    if (trustedContext)
      seen = {
        atMs: clock.now(),
        generation: trustedContext.providerConnectionGeneration,
      };
    return reply;
  });
  const api = (path, body, data) => {
    reply = formalReply(data);
    return post(`https://api.test/api/callcenter/voice/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  };
  const ua = (type, fields) =>
    line.observeUa({ type, atMs: clock.now(), ...fields });
  const channel = { id: CARRIER };

  ua("calling", { callId: CALL });
  line.observeAri(
    JSON.stringify({
      type: "StasisStart",
      channel: { ...channel, protocol_id: CALL },
    }),
  );
  ua("answered", { status: 200 });
  line.observeAri(
    JSON.stringify({
      type: "ChannelEnteredBridge",
      channel,
      bridge: { id: "bridge-1" },
    }),
  );
  ua("rtp", { direction: "ua_to_pbx_rtp" });
  await api(
    "pbx/admissions",
    { providerCallId: CARRIER },
    { sessionId: SESSION },
  );
  line.observeProvider({
    event_type: "provider_connected",
    provider: "openai",
    connection_sha256: "provider-connection",
  });
  clock.to(10);
  await api(
    `sessions/${SESSION}/tool-executions`,
    {
      toolCall: { name: "present_confirmation", args: { proposal_ref: "p1" } },
      trustedContext: {
        providerCallId: "wire-1",
        providerConnectionGeneration: 1,
      },
    },
    {
      outcome: "ok",
      data: {
        confirmation_id: "confirmation-1",
        readback_playback_id: "readback-1",
        proposal_ref: "p1",
        proposal_version: 1,
        expires_at: new Date(60_000).toISOString(),
      },
    },
  );
  clock.to(50);
  ua("speech_started", { id: 1 });

  const recording = line.recording();
  const of = (type) => recording.find((event) => event.type === type);
  const observed = {
    ...seen,
    callIdHash: of("session_ready").callIdHash,
    sessionIdHash: of("session_ready").sessionIdHash,
    channelIdHash: of("bridge_join").callerChannelIdHash,
  };
  const pinned = {
    ...plan,
    callIdHash: hashId("call", CALL),
    sessionIdHash: hashId("session", SESSION),
    channelIdHash: hashId("channel", CARRIER),
    generation: 1,
  };
  const triggersNow = () =>
    scheduleFaults(
      pinned,
      scenarioFaultEvents(
        pinned,
        { playbacks, connections: [observed] },
        clock.now(),
      ).events,
      clock.now(),
    );

  clock.to(1199);
  assert.ok(triggersNow().every(({ status }) => status === "waiting"));
  clock.to(1200);
  const { reason, commands } = await done;
  assert.equal(reason, "steps_complete");
  assert.equal(commands[0].playbackIdHash, hashId("playback", "readback-1"));
  assert.equal(commands[0].atMs, 1200);
  for (const trigger of triggersNow()) {
    assert.equal(trigger.status, "triggered");
    assert.equal(trigger.triggeredAtMs, 50);
    assert.equal(trigger.playbackIdHash, commands[0].playbackIdHash);
    assert.equal(trigger.channelIdHash, pinned.channelIdHash);
  }
});

test("a playback cannot trigger before it was delivered, and replays agree", () => {
  const options = { plan: { mediaWindow: 2, seed: "seed-1" } };
  const chosen = new Map();
  for (let nowMs = 0; nowMs <= END; nowMs++) {
    // The live caller has only heard this much. A replay holds the full log.
    const heard = log.filter(({ receivedAtMs }) => receivedAtMs <= nowMs);
    const { events, refused } = convert(heard, { nowMs });
    assert.deepEqual(convert(log, { nowMs }).events, events);
    assert.deepEqual(refused, []);
    assert.equal(events.length, nowMs < 30 ? 0 : nowMs < 1000 ? 1 : 2);
    for (const trigger of schedule(events, { ...options, nowMs })) {
      if (trigger.status === "triggered" && !chosen.has(trigger.kind))
        chosen.set(trigger.kind, { nowMs, trigger });
      else if (chosen.has(trigger.kind))
        assert.deepEqual(trigger, chosen.get(trigger.kind).trigger);
    }
  }
  assert.deepEqual(
    [...chosen.values()].map(({ nowMs, trigger }) => [
      nowMs,
      trigger.triggeredAtMs,
    ]),
    [
      [30, 20],
      [1000, 900],
    ],
  );
  // A callback that ran late counts from its delivery, not its own timestamp.
  const [first] = log;
  const late = [{ ...first, receivedAtMs: 45 }];
  assert.deepEqual(convert(late, { nowMs: 44 }).events, []);
  assert.equal(convert(late, { nowMs: 45 }).events[0].atMs, 20);
});

test("a playback first heard of after the trigger deadline leaves the timeout standing", () => {
  const options = { plan: { triggerTimeoutMs: 40 } };
  const at = (receivedAtMs) => [{ ...log[0], receivedAtMs }];
  assert.equal(convert(at(39), options).events.length, 1);
  const { events, refused } = convert(at(40), options);
  assert.deepEqual(events, []);
  assert.deepEqual(refused, [{ index: 0, reason: "trigger_deadline_passed" }]);
  assert.ok(
    schedule(events, options).every(({ status }) => status === "timeout"),
  );
});

test("only a playing observation is a start", () => {
  for (const phase of ["completed", "cancelled"]) {
    const end = playing(60, 20, greeting, { phase });
    assertRefused(convert([end]), []);
    // Once ended, a late playing snapshot cannot start it.
    assertRefused(convert([end, playing(70, 20, greeting)]), [
      "playback_ended",
    ]);
    // Neither the end nor a redelivery adds to a start that was observed.
    const start = playing(30, 20, greeting);
    const { events, refused } = convert([
      start,
      end,
      playing(70, 20, greeting),
    ]);
    assert.deepEqual(events, convert([start]).events);
    assert.deepEqual(refused, []);
  }
  // Arming a readback raises the generation its end is reported with.
  const armed = playing(60, 20, greeting, {
    phase: "completed",
    playbackGeneration: 2,
  });
  assert.equal(convert([playing(30, 20, greeting), armed]).events.length, 1);
  // No playback at that moment, as currentPlayback may answer.
  assertRefused(convert([{ receivedAtMs: 30, playback: null }]), []);
});

test("session, connection generation and channel come from their own observation only", () => {
  const start = [playing(30, 20, greeting)];
  assertRefused(convert(start, { connections: [] }), ["missing_connection"]);
  for (const key of Object.keys(connection)) {
    const connections = [{ ...connection, [key]: undefined }];
    assert.throws(() => convert(start, { connections }), {
      name: "TypeError",
      message: "invalid_connection",
    });
  }
  const other = "f".repeat(64);
  for (const [change, reason] of [
    [{ callIdHash: other }, "missing_connection"],
    [{ sessionIdHash: other }, "session_mismatch"],
    [{ generation: 2 }, "generation_mismatch"],
    [{ channelIdHash: other }, "channel_mismatch"],
    // Observed after the playback began, so it cannot vouch for it.
    [{ atMs: 21 }, "missing_connection"],
  ])
    assertRefused(
      convert(start, { connections: [{ ...connection, ...change }] }),
      [reason],
    );
  // Without a pinned channel the event still carries the observed one.
  const [event] = convert(start, {
    plan: { channelIdHash: undefined },
    connections: [{ ...connection, channelIdHash: other }],
  }).events;
  assert.equal(event.channelIdHash, other);
});

test("a playback belongs to the connection that carried its start", () => {
  const connections = [connection, { ...connection, atMs: 500, generation: 4 }];
  const { events, refused } = convert(log, { connections });
  assert.deepEqual(
    events.map(({ playbackIdHash }) => playbackIdHash),
    [greeting],
  );
  assert.deepEqual(refused, [{ index: 3, reason: "generation_mismatch" }]);
  for (const [rows, message] of [
    [[...connections, { ...connection, atMs: 600 }], "generation_regression"],
    [connections.toReversed(), "clock_regression"],
  ])
    assert.throws(() => convert(log, { connections: rows }), {
      name: "RangeError",
      message,
    });
});

test("another call and an older playback generation never trigger", () => {
  assertRefused(
    convert([playing(30, 20, greeting, { callIdHash: "f".repeat(64) })]),
    ["call_mismatch"],
  );
  for (const phase of ["playing", "completed"]) {
    const newer = playing(30, 20, greeting, { phase, playbackGeneration: 2 });
    const { events, refused } = convert([newer, playing(950, 900, readback)]);
    assert.ok(events.every((event) => event.playbackIdHash === greeting));
    assert.deepEqual(refused, [
      { index: 1, reason: "stale_playback_generation" },
    ]);
  }
});

test("contradictory, backdated or malformed playbacks are rejected", () => {
  const start = playing(30, 20, greeting);
  for (const again of [
    playing(40, 21, greeting),
    playing(40, 20, greeting, { playbackGeneration: 2 }),
    playing(40, 20, readback),
  ])
    assert.throws(() => convert([start, again]), {
      message: "conflicting_playback",
    });
  for (const again of [
    playing(40, 19, readback),
    playing(29, 25, readback),
    { ...playing(29, 25, readback), receivedAtMs: 40 },
  ])
    assert.throws(() => convert([start, again]), {
      name: "RangeError",
      message: "clock_regression",
    });
  assert.throws(
    () => convert([{ ...start, receivedAtMs: 45 }, playing(40, 35, readback)]),
    { name: "RangeError", message: "clock_regression" },
  );
  for (const malformed of [
    null,
    start.playback,
    { ...start, receivedAtMs: 29 },
    playing(30, 31, greeting),
    playing(30, undefined, greeting),
    playing(30, 20, "playback-1"),
    playing(30, 20, greeting, { playbackGeneration: 0 }),
    playing(30, 20, greeting, { phase: "started" }),
  ])
    assert.throws(() => convert([malformed]), {
      name: "TypeError",
      message: "invalid_playback",
    });
});

test("eventId names the playback, so a changed copy conflicts in the schedule", () => {
  const [event] = convert().events;
  const [resent] = convert([playing(500, 20, greeting)]).events;
  assert.deepEqual(resent, event);
  // Two conversions cannot see each other. The schedule still catches this.
  const [moved] = convert([playing(500, 21, greeting)]).events;
  assert.equal(moved.eventId, event.eventId);
  assert.throws(() => schedule([event, moved]), /conflicting_event/);
  const ids = [
    event,
    convert().events[1],
    convert([playing(30, 20, greeting)], {
      plan: { generation: 4 },
      connections: [{ ...connection, generation: 4 }],
    }).events[0],
  ].map(({ eventId }) => eventId);
  assert.equal(new Set(ids).size, ids.length);
});

test("tool and RTP faults are reported as unsupported and never triggered", () => {
  const tool = { reason: "tool_correlation_required" };
  const rtp = { reason: "rtp_frame_required" };
  // Everything scheduleFaults needs to accept tool faults in the plan.
  const all = {
    faults: FAULT_KINDS,
    connectionIdHash: "1".repeat(64),
    providerTurnIdHash: "2".repeat(64),
    apiTurnIdHash: "3".repeat(64),
    itemIdHash: "4".repeat(64),
    toolCallIdHash: "5".repeat(64),
    playbackIdHash: greeting,
    turnId: "turn",
    taskRef: "task",
    receiptId: "receipt",
    confirmationId: "confirmation",
    proposalVersion: 1,
    playbackGeneration: 1,
  };
  const { events, unsupported } = convert(log, { plan: all });
  assert.deepEqual(unsupported, [
    { kind: "hangup", ...tool },
    { kind: "rtp_loss", ...rtp },
    { kind: "rtp_jitter", ...rtp },
    { kind: "rtp_reorder", ...rtp },
    { kind: "provider_disconnect", ...tool },
    { kind: "api_timeout", ...tool },
    { kind: "worker_restart", ...tool },
  ]);
  assert.deepEqual(events, convert().events);
  assert.deepEqual(
    schedule(events, { plan: all })
      .filter(({ status }) => status === "triggered")
      .map(({ kind }) => kind)
      .sort(),
    ["barge_in", "echo"],
  );
  assert.throws(() => convert(log, { plan: { faults: ["unknown"] } }), {
    message: "invalid_fault_plan",
  });
});
