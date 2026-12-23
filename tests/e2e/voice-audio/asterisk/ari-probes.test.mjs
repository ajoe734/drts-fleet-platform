import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setTimeout as realSleep } from "node:timers/promises";
import {
  artifactRef,
  digestBytes,
  EvidenceError,
  observedShape,
} from "../evidence/format.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { createAriProbes } from "./ari-probes.mjs";
import { NORMAL_CLEARING_CAUSE, runAsteriskLifecycle } from "./lifecycle.mjs";
import { PINS } from "./readiness.mjs";

const sha = (label) => digestBytes(Buffer.from(label));
const trace = (label) => artifactRef(sha(label));
const hashId = createCorrelationHasher(Buffer.alloc(32, 7));

const STARTED_AT = "2026-12-23T01:00:00.000Z";
const APP = "voice-worker";
const ENDPOINT = "carrier-trunk";
const CALLER = "1798000000.42";
const MEDIA = "5f0c1e7a-0d1b-4f55-9a53-6f4f5f1f7c11";
const BRIDGE = "bridge-session-7";
const CALL_ID = "a84b4c76e66710@192.0.2.10";
const NUMBER = "+886900000123";
const PASSWORD = "Basic dm9pY2U6c2VjcmV0";
const SECRETS = [CALLER, MEDIA, BRIDGE, CALL_ID, NUMBER, PASSWORD];

const ids = {
  callIdHash: hashId("call", CALL_ID),
  channelIdHash: hashId("channel", CALLER),
  bridgeIdHash: hashId("bridge", BRIDGE),
  externalMediaIdHash: hashId("channel", MEDIA),
};
const startedTimes = {
  channelStartedMs: 90,
  bridgeJoinedMs: 140,
  externalMediaStartedMs: 180,
};
const zeroCounts = {
  openChannels: 0,
  openBridges: 0,
  openExternalMedia: 0,
  openProviderSessions: 0,
  orphanedFixtures: 0,
  orphanedOffers: 0,
  orphanedRecordings: 0,
};
const OUTCOMES = ["completed", "interrupted"];
const EVENT_CODE = "ariProbes.events";
const TIME_CODE = "ariProbes.events.timestamp";
let nextRun = 1000;

// Moves only when nothing else can run, to the next timer.
function virtualClock() {
  let now = 0;
  let ticking = false;
  const timers = new Set();
  function tick() {
    const [next] = [...timers].sort((a, b) => a.at - b.at);
    if (!next) {
      ticking = false;
      return;
    }
    timers.delete(next);
    now = Math.max(now, next.at);
    next.run();
    setImmediate(tick);
  }
  function after(ms, run) {
    const timer = { at: now + ms, run };
    timers.add(timer);
    if (!ticking) {
      ticking = true;
      setImmediate(tick);
    }
    return () => timers.delete(timer);
  }
  return {
    now: () => now,
    after,
    sleep: (ms, { signal } = {}) =>
      new Promise((resolve, reject) => {
        const cancel = after(ms, resolve);
        signal?.addEventListener("abort", () => {
          cancel();
          reject(new Error("aborted"));
        });
      }),
  };
}

// The timestamp layout of Asterisk 22.6.0, "%FT%T.%q%z" in the PBX's own zone.
function stamp(atMs, zone = "+0000") {
  const sign = zone[0] === "-" ? -1 : 1;
  const minutes = sign * (zone.slice(1, 3) * 60 + Number(zone.slice(3)));
  const local = new Date(Date.parse(STARTED_AT) + atMs + minutes * 60_000);
  return local.toISOString().replace("Z", zone);
}

// A PBX with one production-order call on it. `onEvent` may change, drop or
// repeat an event, `delayMs` holds its delivery back, and `onRequest` may answer
// in place of the PBX. No option can move the PBX's own event times.
function createPbx(clock, options) {
  const channels = new Map();
  const bridges = new Map();
  const requests = [];
  let sink;
  const snapshot = ({ id, name, callId = "" }) => ({
    id,
    name,
    protocol_id: callId,
    state: "Up",
    caller: { name: "", number: NUMBER },
    connected: { name: "", number: "" },
  });
  function emit(type, fields) {
    const event = {
      type,
      timestamp: stamp(clock.now(), options.zone),
      ...fields,
      asterisk_id: "02:42:ac:11:00:02",
      application: APP,
    };
    const edited = options.onEvent ? options.onEvent(event) : event;
    for (const item of [edited].flat()) {
      if (item === undefined) continue;
      const frame = JSON.stringify(item);
      const delay = options.delayMs?.(item) ?? 0;
      if (delay > 0) clock.after(delay, () => sink.message(frame));
      else sink.message(frame);
    }
  }
  const pbx = {
    channels,
    requests,
    emit,
    subscribe(message, interrupted) {
      sink = { message, interrupted };
      options.onSubscribe?.();
    },
    interrupt: () => sink.interrupted(),
    raw: (frame) => sink.message(frame),
    startChannel(id, channelName, callId, args = []) {
      const channel = { id, name: channelName, callId, cause: 0 };
      channels.set(id, channel);
      emit("StasisStart", { args, channel: snapshot(channel) });
    },
    createBridge(id) {
      bridges.set(id, new Set());
      emit("BridgeCreated", { bridge: { id, channels: [] } });
    },
    join(bridgeId, channelId) {
      const members = bridges.get(bridgeId).add(channelId);
      emit("ChannelEnteredBridge", {
        bridge: { id: bridgeId, channels: [...members] },
        channel: snapshot(channels.get(channelId)),
      });
    },
    // BYE carries no `soft`. ARI DELETE sets it and replaces the cause.
    requestHangup(id, cause, soft = false) {
      const channel = channels.get(id);
      channel.cause = cause;
      emit("ChannelHangupRequest", {
        ...(soft ? { cause: 32, soft: true } : { cause }),
        channel: snapshot(channel),
      });
    },
    destroy(id) {
      const channel = channels.get(id);
      if (!channel) return;
      channels.delete(id);
      for (const members of bridges.values()) members.delete(id);
      emit("StasisEnd", { channel: snapshot(channel) });
      emit("ChannelDestroyed", {
        cause: channel.cause,
        cause_txt: channel.cause === 16 ? "Normal Clearing" : "Unknown",
        // The driver has let go of the dialog by now.
        channel: { ...snapshot(channel), protocol_id: "" },
      });
    },
    async request({ method, path }) {
      requests.push(`${method} ${path}`);
      await clock.sleep(1);
      const answer = () => {
        const [, kind, encoded] = path.split("/");
        const held = kind === "channels" ? channels : bridges;
        const body = (id) =>
          kind === "channels"
            ? snapshot(channels.get(id))
            : { id, channels: [...bridges.get(id)] };
        if (encoded === undefined) {
          return { status: 200, body: [...held.keys()].map(body) };
        }
        const id = decodeURIComponent(encoded);
        if (!held.has(id)) return { status: 404, body: { message: id } };
        if (method === "GET") return { status: 200, body: body(id) };
        if (kind === "channels") {
          pbx.requestHangup(id, NORMAL_CLEARING_CAUSE, true);
          clock.after(5, () => pbx.destroy(id));
        } else {
          clock.after(5, () => {
            if (bridges.delete(id)) emit("BridgeDestroyed", { bridge: { id } });
          });
        }
        return { status: 204 };
      };
      return options.onRequest
        ? options.onRequest({ method, path }, answer, clock)
        : answer();
    },
  };
  return pbx;
}

// Order of stasis-call-controller.ts: the caller joins the bridge, then
// ExternalMedia is created, enters Stasis and joins.
const productionOrder = [
  [
    90,
    (pbx) => pbx.startChannel(CALLER, `PJSIP/${ENDPOINT}-0000002a`, CALL_ID),
  ],
  [130, (pbx) => pbx.createBridge(BRIDGE)],
  [140, (pbx) => pbx.join(BRIDGE, CALLER)],
  [180, (pbx) => pbx.startChannel(MEDIA, `WebSocket/${MEDIA}/0x7f00`)],
  [190, (pbx) => pbx.join(BRIDGE, MEDIA)],
];

function createCall(outcome, options = {}) {
  const pid = nextRun++;
  const runNamespaceHash = sha(`ari-probes-${pid}`);
  const candidateSha = sha("candidate").slice(0, 40);
  const interrupted = outcome === "interrupted";
  const cause = interrupted ? 31 : NORMAL_CLEARING_CAUSE;
  const controller = new AbortController();
  const clock = virtualClock();
  const pbx = createPbx(clock, options);
  const artifacts = new Map();
  const outputs = {};
  const { probes: ariProbes } = createAriProbes({
    runNamespaceHash,
    startedAt: STARTED_AT,
    application: APP,
    callerEndpoint: ENDPOINT,
    request: pbx.request,
    subscribe: pbx.subscribe,
    clock: options.adapterClock?.(clock) ?? clock,
    hashId,
    storeArtifact: async (bytes) => {
      artifacts.set(digestBytes(bytes), bytes.toString());
    },
    counters: {
      openProviderSessions: () => 0,
      orphanedFixtures: async () => 0,
      orphanedOffers: () => 0,
      orphanedRecordings: async () => 0,
      ...options.counters,
    },
    ...options.config,
  });
  // Pass each probe through unchanged and keep what it returned.
  const recorded = Object.fromEntries(
    Object.entries(ariProbes).map(([probe, run]) => [
      probe,
      async (ctx) => (outputs[probe] = await run(ctx)),
    ]),
  );
  async function endCall() {
    await clock.sleep(2510 - clock.now());
    if (options.hangup) options.hangup(pbx, clock, cause);
    else {
      pbx.requestHangup(CALLER, cause);
      clock.after((options.callerEndMs ?? 2530) - 2510, () =>
        pbx.destroy(CALLER),
      );
    }
    await clock.sleep(10);
    return {
      sip: {
        callIdHash: options.uaCallIdHash ?? ids.callIdHash,
        source: "sip_ua",
        inviteMs: 80,
        answeredMs: 85,
        answerStatus: 200,
        endedMs: 2520,
        hangupCause: options.sipCause ?? cause,
        trace: trace("sip"),
      },
    };
  }
  const stream = (direction) => ({
    packets: 120,
    payloadBytes: 19200,
    lostPackets: 0,
    jitterUs: 450,
    ssrcHash: sha(direction),
  });
  const request = {
    isolation: {
      environment: "isolated_hosted",
      runNamespaceHash,
      candidateSha,
    },
    signal: controller.signal,
    build: {
      runNamespaceHash,
      sourceCommit: PINS.sourceCommit,
      asteriskVersion: PINS.asteriskVersion,
      pjprojectVersion: PINS.pjprojectVersion,
      srtpVersion: PINS.srtpVersion,
      requiredTimingModule: PINS.requiredTimingModule,
      preflightExitCode: 0,
    },
    readyTimeoutMs: 1000,
    driver: {
      spawn(identity) {
        const child = Object.assign(new EventEmitter(), identity, { pid });
        child.kill = (signal) =>
          options.exits !== false && child.emit("exit", null, signal);
        return child;
      },
      probePreStart: () => ({
        runNamespaceHash,
        coreVersion: PINS.asteriskVersion,
        moduleShow: [...PINS.requiredModules],
        timingTest: {
          module: PINS.requiredTimingModule,
          timeoutMs: 5000,
          waitedMs: 25,
          timedOut: false,
          completedAtMs: 20,
          result: "success",
        },
        pjsip: {
          transport: "transport",
          transportBound: true,
          endpoint: ENDPOINT,
          endpointLoaded: true,
        },
        dialplan: { context: "from-carrier", extension: "_X.", loaded: true },
      }),
    },
    ua: {
      async startCall() {
        for (const [atMs, step] of options.setup ?? productionOrder) {
          clock.after(atMs, () => step(pbx));
        }
        await clock.sleep(200);
        return { callIdHash: options.uaCallIdHash ?? ids.callIdHash };
      },
      hangupCall: endCall,
      abortCall: endCall,
    },
    async onCallActive() {
      await options.onActive?.(pbx, clock);
      if (interrupted) controller.abort("operator_interrupt");
    },
    probes: {
      ...recorded,
      probeRtpCounters: () => ({
        runNamespaceHash,
        callIdHash: options.uaCallIdHash ?? ids.callIdHash,
        channelIdHash: ids.channelIdHash,
        externalMediaIdHash: ids.externalMediaIdHash,
        uaToPbx: stream("ua"),
        pbxToUa: stream("pbx"),
        trace: trace("rtp"),
      }),
    },
  };
  return {
    request,
    controller,
    probes: ariProbes,
    pbx,
    clock,
    artifacts,
    outputs,
  };
}

function assertNoSecrets(...values) {
  const published = JSON.stringify(values);
  for (const secret of SECRETS) {
    assert.equal(published.includes(secret), false, "raw identifier published");
  }
}

// Every call in this file goes through here, so every case checks for leaks.
async function run(outcome, options = {}, edit) {
  const call = createCall(outcome, options);
  edit?.(call);
  const result = await runAsteriskLifecycle(call.request);
  assertNoSecrets(result, call.outputs, [...call.artifacts.values()]);
  return { ...call, result };
}

function assertPass({ result }) {
  assert.deepEqual(result.errors, []);
  assert.equal(result.reason, null);
  assert.equal(result.status, "pass");
  assert.equal(result.zeroOrphans, true);
  assert.deepEqual(result.orphanCheck.counts, zeroCounts);
}

// `error` is the fixed code the first failing probe reported. A contradiction
// in SIP or hangup evidence alone leaves a measured, bound cleanup standing.
function assertFail({ result }, reason, error, zeroOrphans = false) {
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, reason);
  assert.equal(result.zeroOrphans, zeroOrphans);
  assert.equal(result.orphanCheck?.zeroOrphans ?? false, zeroOrphans);
  if (error) assert.equal(result.errors[0].detail, error);
}

const timesOf = (call) => ({
  channelStartedMs: call.result.inCall.ari.channelStartedMs,
  bridgeJoinedMs: call.result.inCall.ari.bridgeJoinedMs,
  externalMediaStartedMs: call.result.inCall.ari.externalMediaStartedMs,
  channelEndedMs: call.result.inCall.ari.channelEndedMs,
  hangupMs: call.outputs.probeHangup.endedMs,
});
const allTimes = { ...startedTimes, channelEndedMs: 2530, hangupMs: 2510 };
const isOn = (event, type, id) =>
  event.type === type && (event.channel?.id ?? event.bridge?.id) === id;
const drop = (type, id) => (event) =>
  isOn(event, type, id) ? undefined : event;

for (const outcome of OUTCOMES) {
  const interrupted = outcome === "interrupted";
  const t = (label, body) => test(`${outcome}: ${label}`, body);

  t("the adapter's records pass the real lifecycle", async () => {
    const call = await run(outcome);
    assertPass(call);
    const { result, outputs, pbx, artifacts } = call;
    assert.equal(result.callOutcome, outcome);
    assert.deepEqual(outputs.probeInCall.ari, {
      ...ids,
      source: "asterisk_ari",
      ...startedTimes,
    });
    const { runNamespaceHash } = result;
    assert.deepEqual(outputs.probeHangup, {
      runNamespaceHash,
      callIdHash: ids.callIdHash,
      channelIdHash: ids.channelIdHash,
      cause: interrupted ? 31 : 16,
      causeText: interrupted ? "Unknown" : "Normal Clearing",
      initiatedBy: interrupted ? "abort" : "ua",
      endedMs: 2510,
    });
    const { timeline } = result.inCall.ari;
    assert.deepEqual(result.inCall.ari, {
      ...outputs.probeInCall.ari,
      channelEndedMs: 2530,
      timeline,
    });
    observedShape({ ari: result.inCall.ari }, "result.inCall");

    // Both artifacts resolve to stored bytes. The timeline holds hashed events.
    const stored = JSON.parse(artifacts.get(timeline.sha256));
    assert.equal(stored.startedAt, STARTED_AT);
    assert.deepEqual(
      stored.events
        .filter((event) => event.type === "ChannelDestroyed")
        .map((event) => event.channelIdHash),
      [ids.channelIdHash, ids.externalMediaIdHash],
    );
    assert.ok(artifacts.has(outputs.probePostHangup.cleanup.trace.sha256));

    // DELETE each resource and read it back before touching the next.
    const from = pbx.requests.findIndex((line) => line.startsWith("DELETE"));
    const teardown = pbx.requests.slice(from);
    const steps = [
      `/channels/${CALLER}`,
      `/channels/${MEDIA}`,
      `/bridges/${BRIDGE}`,
    ].flatMap((path) => [`DELETE ${path}`, `GET ${path}`]);
    assert.deepEqual(
      teardown
        .filter((line, index) => line !== teardown[index - 1])
        .slice(0, steps.length),
      steps,
    );
  });

  // --- Event time, never arrival time ---

  for (const [label, options] of [
    ["every event arrives 400 ms late", { delayMs: () => 400 }],
    ["the PBX clock is in +0800", { zone: "+0800" }],
    ["the PBX clock is in -0330", { zone: "-0330" }],
    [
      // Within each 300 ms, a later event arrives earlier.
      "events arrive in reverse",
      { delayMs: (event) => 2 * (300 - (Date.parse(event.timestamp) % 300)) },
    ],
    [
      "every event arrives twice, the copy later",
      {
        onEvent: (event) => [event, { ...event, repeated: true }],
        delayMs: (event) => (event.repeated ? 170 : 0),
      },
    ],
  ]) {
    t(`times do not change when ${label}`, async () => {
      const call = await run(outcome, options);
      assertPass(call);
      assert.deepEqual(timesOf(call), allTimes);
    });
  }

  t("the timeline digest does not depend on arrival order", async () => {
    const events = async (options) => {
      const call = await run(outcome, options);
      const { sha256 } = call.result.inCall.ari.timeline;
      return JSON.parse(call.artifacts.get(sha256)).events;
    };
    const startsLate = (event) => (event.type === "StasisStart" ? 60 : 0);
    assert.deepEqual(await events({ delayMs: startsLate }), await events());
  });

  t("a late read returns the same in-call record", async () => {
    const read = async (delay) => {
      const { request, probes, clock } = createCall(outcome);
      const ctx = { runNamespaceHash: request.isolation.runNamespaceHash };
      await request.ua.startCall();
      await clock.sleep(delay);
      return (await probes.probeInCall(ctx)).ari;
    };
    assert.deepEqual(await read(2000), await read(0));
  });

  for (const [type, id, probe] of [
    ["StasisStart", CALLER, "probe_in_call_failed"],
    ["ChannelEnteredBridge", CALLER, "probe_in_call_failed"],
    ["StasisStart", MEDIA, "probe_in_call_failed"],
    ["ChannelHangupRequest", CALLER, "probe_hangup_failed"],
    ["ChannelDestroyed", CALLER, "probe_hangup_failed"],
  ]) {
    const which = `${id === MEDIA ? "ExternalMedia" : "caller"} ${type}`;
    for (const [label, timestamp] of [
      ["no", undefined],
      ["an empty", ""],
      ["a numeric", 1798000000000],
      ["a date-only", "2026-12-23"],
      ["a zoneless", "2026-12-23T01:00:01.000"],
      ["an impossible", "2026-02-30T01:00:01.000+0000"],
    ]) {
      t(`fails a ${which} with ${label} timestamp`, async () => {
        const call = await run(outcome, {
          onEvent: (event) =>
            isOn(event, type, id) ? { ...event, timestamp } : event,
        });
        const cleaned = type === "ChannelHangupRequest";
        assertFail(call, probe, `${TIME_CODE}: invalid_timestamp`, cleaned);
      });
    }
  }

  // --- Only what has happened, on the right channel ---

  t(
    "an in-call record waits for ExternalMedia to join the bridge",
    async () => {
      const setup = productionOrder.map(([atMs, step], index) => [
        index < 3 ? atMs : atMs + 700,
        step,
      ]);
      const call = await run(outcome, { setup });
      assertPass(call);
      assert.equal(timesOf(call).externalMediaStartedMs, 880);
    },
  );

  for (const [label, type, id, code] of [
    ["caller start", "StasisStart", CALLER, "caller_start_missing"],
    [
      "bridge join",
      "ChannelEnteredBridge",
      CALLER,
      "caller_bridge_join_missing",
    ],
    ["ExternalMedia start", "StasisStart", MEDIA, "external_media_missing"],
    [
      "ExternalMedia bridge join",
      "ChannelEnteredBridge",
      MEDIA,
      "external_media_missing",
    ],
  ]) {
    t(`names a missing ${label} event`, async () => {
      const call = await run(outcome, { onEvent: drop(type, id) });
      assertFail(call, "probe_in_call_failed", `${EVENT_CODE}: ${code}`);
      assert.equal(call.result.inCall, null);
    });
  }

  t("a caller that is already gone has no in-call record", async () => {
    const call = await run(outcome, {
      setup: [...productionOrder, [195, (pbx) => pbx.destroy(CALLER)]],
      hangup() {},
    });
    assertFail(
      call,
      "probe_in_call_failed",
      "ariProbes.inCall: resource_not_up",
    );
  });

  t(
    "ExternalMedia outside the caller's bridge is not in the call",
    async () => {
      const call = await run(outcome, {
        onRequest({ method, path }, answer) {
          const response = answer();
          return method === "GET" && path === `/bridges/${BRIDGE}`
            ? { ...response, body: { id: BRIDGE, channels: [CALLER] } }
            : response;
        },
      });
      assertFail(
        call,
        "probe_in_call_failed",
        "ariProbes.inCall: bridge_membership_mismatch",
      );
    },
  );

  t("other channels' events never stand in for the caller's", async () => {
    const others = [
      ["agent-1", "PJSIP/agent-7-00000001"],
      ["trunk-b", `PJSIP/${ENDPOINT}-b-00000002`],
      ["snoop-1", `Snoop/${CALLER}-00000003`],
      ["stray-media", "WebSocket/other/0x7f01"],
    ];
    const call = await run(outcome, {
      setup: [
        ...others.map(([id, channelName]) => [
          40,
          (pbx) => pbx.startChannel(id, channelName, "other@192.0.2.99"),
        ]),
        ...productionOrder,
      ],
      onActive(pbx) {
        for (const [id] of others) {
          pbx.requestHangup(id, 41);
          pbx.destroy(id);
        }
      },
    });
    assertPass(call);
    assert.deepEqual(timesOf(call), allTimes);
    assert.equal(call.outputs.probeHangup.cause, interrupted ? 31 : 16);
  });

  t(
    "another channel left on the PBX is a residual, and is not deleted",
    async () => {
      const call = await run(outcome, {
        setup: [
          [40, (pbx) => pbx.startChannel("agent-1", "PJSIP/agent-7-00000001")],
          ...productionOrder,
        ],
      });
      assertFail(call, "orphan_resources_remaining");
      assert.deepEqual(call.result.orphanCheck.counts, {
        ...zeroCounts,
        openChannels: 1,
      });
      assert.ok(!call.pbx.requests.includes("DELETE /channels/agent-1"));
    },
  );

  t("StasisEnd is no substitute for the channel's own end", async () => {
    const call = await run(outcome, {
      onEvent: drop("ChannelDestroyed", CALLER),
    });
    assert.deepEqual(call.result.errors, []);
    assertFail(call, "missing_evidence");
    assert.equal(call.outputs.probeHangup, undefined);
    assert.equal(call.outputs.probeChannelEnd, undefined);
    assert.deepEqual(call.result.phases.inCall.reasons, [
      "missing_channel_end_evidence",
    ]);
  });

  t("a missing hangup request is missing evidence", async () => {
    const call = await run(outcome, {
      onEvent: drop("ChannelHangupRequest", CALLER),
    });
    assertFail(call, "missing_evidence", undefined, true);
    assert.deepEqual(call.result.correlation.hangup.reasons, [
      "missing_hangup_evidence",
    ]);
  });

  t("two different ends for one channel conflict", async () => {
    const call = await run(outcome, {
      onEvent: (event) =>
        isOn(event, "ChannelDestroyed", CALLER)
          ? [event, { ...event, cause: 41 }]
          : event,
    });
    assertFail(
      call,
      "probe_hangup_failed",
      `${EVENT_CODE}: conflicting_channel_end`,
    );
  });

  for (const [label, type, id] of [
    ["ExternalMedia's end", "ChannelDestroyed", MEDIA],
    ["the bridge's end", "BridgeDestroyed", BRIDGE],
  ]) {
    t(`a timeline without ${label} is not closed`, async () => {
      const call = await run(outcome, { onEvent: drop(type, id) });
      assert.deepEqual(call.result.errors, []);
      assertFail(call, "missing_evidence");
      assert.equal(call.outputs.probeChannelEnd, undefined);
    });
  }

  t("teardown lets a hangup under way keep its own cause", async () => {
    const call = await run(outcome, { callerEndMs: 3200 });
    assertPass(call);
    assert.equal(call.result.inCall.ari.channelEndedMs, 3200);
    assert.equal(call.outputs.probeHangup.cause, interrupted ? 31 : 16);
  });

  t(
    "a caller nobody hung up is ended by teardown and reported as such",
    async () => {
      const call = await run(outcome, { hangup() {}, sipCause: 16 });
      assert.equal(call.outputs.probeHangup.initiatedBy, "pbx");
      assert.equal(call.outputs.probeHangup.cause, 16);
      assert.equal(call.pbx.channels.size, 0);
      assertPass(call);
    },
  );

  for (const [label, delayMs] of [
    ["in order", undefined],
    ["the later one first", (event) => (event.cause === 32 ? 0 : 8)],
  ]) {
    t(
      `the first of two hangup requests counts, arriving ${label}`,
      async () => {
        const call = await run(outcome, {
          delayMs,
          hangup(pbx, clock, cause) {
            pbx.requestHangup(CALLER, cause);
            clock.after(4, () => {
              pbx.requestHangup(CALLER, cause, true);
              clock.after(16, () => pbx.destroy(CALLER));
            });
          },
        });
        assertPass(call);
        const { endedMs, initiatedBy } = call.outputs.probeHangup;
        assert.equal(endedMs, 2510);
        assert.equal(initiatedBy, interrupted ? "abort" : "ua");
      },
    );
  }

  // --- Bridge and ExternalMedia order ---

  // pbx_peer.py starts ExternalMedia first and then bridges both. The contract
  // rejects that order, and the adapter must not hide it.
  for (const [label, mediaMs, passes] of [
    ["before", 120, false],
    ["at the same ms as", 140, true],
  ]) {
    t(`ExternalMedia starting ${label} the caller's bridge join`, async () => {
      const [caller, bridge, join, media, mediaJoin] = productionOrder;
      const call = await run(outcome, {
        setup: [
          caller,
          [100, bridge[1]],
          [mediaMs, media[1]],
          join,
          [141, mediaJoin[1]],
        ],
      });
      const { bridgeJoinedMs, externalMediaStartedMs } =
        call.outputs.probeInCall.ari;
      assert.deepEqual(
        [bridgeJoinedMs, externalMediaStartedMs],
        [140, mediaMs],
      );
      if (passes) return assertPass(call);
      assertFail(call, "in_call_rejected");
      assert.match(
        call.result.phases.inCall.reasons[0],
        /not monotonically ordered/,
      );
    });
  }

  // --- SIP Call-ID ---

  t("a UA Call-ID the PBX never saw fails the lifecycle", async () => {
    const uaCallIdHash = hashId("call", "another-call@192.0.2.10");
    const call = await run(outcome, { uaCallIdHash });
    assertFail(call, "sip_correlation_failed", undefined, true);
    assert.equal(call.outputs.probeInCall.ari.callIdHash, ids.callIdHash);
    assert.equal(call.outputs.probeHangup.callIdHash, ids.callIdHash);
    assert.equal(call.outputs.probeChannelEnd.callIdHash, ids.callIdHash);
    assert.deepEqual(call.result.correlation.sip.reasons, [
      "sip_ari_call_id_mismatch",
    ]);
  });

  for (const [label, code, edit] of [
    [
      "an event without one",
      `${EVENT_CODE}: sip_call_id_missing`,
      {
        onEvent: (event) =>
          isOn(event, "StasisStart", CALLER)
            ? { ...event, channel: { ...event.channel, protocol_id: "" } }
            : event,
      },
    ],
    [
      "a readback that differs from the event",
      "ariProbes.inCall: sip_call_id_mismatch",
      {
        onRequest({ path }, answer) {
          const response = answer();
          return path === `/channels/${CALLER}` && response.status === 200
            ? { status: 200, body: { ...response.body, protocol_id: "x@y" } }
            : response;
        },
      },
    ],
  ]) {
    t(`rejects the PBX Call-ID of ${label}`, async () => {
      assertFail(await run(outcome, edit), "probe_in_call_failed", code);
    });
  }

  // --- Teardown and readback ---

  for (const [label, kind, id] of [
    ["caller", "channels", CALLER],
    ["ExternalMedia", "channels", MEDIA],
    ["bridge", "bridges", BRIDGE],
  ]) {
    const path = `/${kind}/${id}`;
    const isDelete = (line) => line.method === "DELETE" && line.path === path;
    // A readback fault starts with that resource's own DELETE.
    const afterDelete = (fault) => {
      let deleted = false;
      return {
        onRequest(line, answer) {
          deleted ||= isDelete(line);
          return deleted && line.method === "GET" && line.path === path
            ? fault(answer)
            : answer();
        },
      };
    };
    const onDelete = (fault) => ({
      onRequest: (line, answer) => (isDelete(line) ? fault() : answer()),
    });
    const never = () => new Promise(() => {});
    const refuse = () => {
      throw new Error(`connect ECONNREFUSED ${path} ${PASSWORD}`);
    };
    for (const [fault, options, code] of [
      [
        "DELETE answers 500",
        onDelete(() => ({ status: 500 })),
        `ariProbes.delete.${kind}: unexpected_status`,
      ],
      [
        "DELETE never answers",
        onDelete(never),
        "ariProbes.request.DELETE: timeout",
      ],
      [
        "DELETE is refused",
        onDelete(refuse),
        "ariProbes.request.DELETE: unavailable",
      ],
      [
        "the readback still finds it",
        afterDelete(() => ({ status: 200, body: { id, name: "PJSIP/x" } })),
        `ariProbes.delete.${kind}: not_released`,
      ],
      [
        "the readback answers 503",
        afterDelete(() => ({ status: 503 })),
        `ariProbes.get.${kind}: unexpected_status`,
      ],
      [
        "the readback names something else",
        afterDelete(() => ({ status: 200, body: { id: "other" } })),
        `ariProbes.get.${kind}: unexpected_body`,
      ],
      [
        "the readback never answers",
        afterDelete(never),
        "ariProbes.request.GET: timeout",
      ],
    ]) {
      t(`never reports zero orphans when ${label} ${fault}`, async () => {
        const call = await run(outcome, options);
        assertFail(call, "teardown_call_failed", code);
        const { counts } = call.result.orphanCheck;
        assert.ok(
          counts === null || Object.values(counts).some((count) => count > 0),
        );
        // One failure does not skip the other resources.
        assert.deepEqual(
          call.pbx.requests.filter((line) => line.startsWith("DELETE")),
          [
            `DELETE /channels/${CALLER}`,
            `DELETE /channels/${MEDIA}`,
            `DELETE /bridges/${BRIDGE}`,
          ],
        );
      });
    }
  }

  t("a resource that never goes away is counted and timed out", async () => {
    const call = await run(
      outcome,
      {
        onRequest({ method, path }, answer) {
          return method === "DELETE" && path === `/bridges/${BRIDGE}`
            ? { status: 204 }
            : answer();
        },
      },
      ({ request }) => delete request.probes.teardownCall,
    );
    // Without teardown nothing removes ExternalMedia or the bridge.
    assertFail(call, "orphan_resources_remaining");
    assert.deepEqual(call.outputs.probePostHangup.wait, {
      timeoutMs: 5000,
      waitedMs: 5000,
      timedOut: true,
      lastObserved: "openChannels=0 openBridges=1 openExternalMedia=1",
    });
  });

  t("zero counts read after the wait has ended are a timeout", async () => {
    const call = await run(outcome, {
      config: { waitTimeoutMs: 1000 },
      async onRequest({ path }, answer, clock) {
        if (path === "/channels") await clock.sleep(1500);
        return answer();
      },
    });
    assertFail(call, "orphan_resources_remaining");
    assert.deepEqual(call.result.orphanCheck.counts, zeroCounts);
    assert.deepEqual(call.outputs.probePostHangup.wait, {
      timeoutMs: 1000,
      waitedMs: 1000,
      timedOut: true,
      lastObserved: "openChannels=0 openBridges=0 openExternalMedia=0",
    });
  });

  // A real clock moves between any two readings. Judging the limit on one and
  // reporting another gave a settled wait of 1001 ms out of 1000. At this step
  // a single extra reading is enough to show it.
  for (const [readBackMs, settled] of [
    [999, true],
    [1000, false],
  ]) {
    t(
      `a clock that moves 0.6 ms per reading ${settled ? "settles" : "times out"} at ${readBackMs} of 1000 ms`,
      async () => {
        let readings = 0;
        const call = await run(outcome, {
          config: { waitTimeoutMs: 1000 },
          adapterClock: (clock) => ({
            ...clock,
            now: () => clock.now() + 0.6 * readings++,
          }),
          // The counts take five requests of 1 ms each. Only they list channels.
          async onRequest({ path }, answer, clock) {
            if (path === "/channels") await clock.sleep(readBackMs - 5);
            return answer();
          },
        });
        assert.deepEqual(call.outputs.probePostHangup.wait, {
          timeoutMs: 1000,
          waitedMs: 1000,
          timedOut: !settled,
          ...(settled
            ? { settledAtMs: 1000 }
            : {
                lastObserved:
                  "openChannels=0 openBridges=0 openExternalMedia=0",
              }),
        });
        if (settled) assertPass(call);
        else assertFail(call, "orphan_resources_remaining");
      },
    );
  }

  // --- Injected counters ---

  for (const counter of [
    "openProviderSessions",
    "orphanedFixtures",
    "orphanedOffers",
    "orphanedRecordings",
  ]) {
    const path = `ariProbes.counters.${counter}`;
    t(`refuses to start without a ${counter} reader`, () => {
      assert.throws(
        () => createCall(outcome, { counters: { [counter]: undefined } }),
        { name: "EvidenceError", message: `${path}: expected_function` },
      );
    });

    t(`reports a residual ${counter}`, async () => {
      const call = await run(outcome, { counters: { [counter]: () => 2 } });
      assertFail(call, "orphan_resources_remaining");
      assert.deepEqual(call.result.orphanCheck.counts, {
        ...zeroCounts,
        [counter]: 2,
      });
    });

    for (const [label, reader, code] of [
      ["returns nothing", () => undefined, "invalid_integer"],
      ["returns text", () => "0", "invalid_integer"],
      ["returns -1", () => -1, "invalid_integer"],
      [
        "throws",
        () => {
          throw new Error(`denied for ${PASSWORD}`);
        },
        "unavailable",
      ],
      ["hangs", () => new Promise(() => {}), "timeout"],
    ]) {
      t(`does not fill in zero when ${counter} ${label}`, async () => {
        const call = await run(outcome, { counters: { [counter]: reader } });
        assertFail(call, "probe_post_hangup_failed", `${path}: ${code}`);
        assert.equal(call.result.orphanCheck.counts, null);
      });
    }
  }

  // --- Event stream ---

  for (const [label, breakStream] of [
    ["closes", (pbx) => pbx.interrupt()],
    ["sends a frame that is not JSON", (pbx) => pbx.raw("{")],
    ["sends an event without a type", (pbx) => pbx.raw("{}")],
    [
      "is taken over by another WebSocket",
      (pbx) => pbx.emit("ApplicationReplaced", {}),
    ],
  ]) {
    t(
      `no event counts once the stream ${label} before the in-call probe`,
      async () => {
        const call = await run(outcome, {
          setup: [...productionOrder, [195, breakStream]],
        });
        assertFail(
          call,
          "probe_in_call_failed",
          `${EVENT_CODE}: event_stream_interrupted`,
        );
        assert.equal(call.pbx.channels.size, 0);
      },
    );

    t(`no end counts once the stream ${label} during the call`, async () => {
      const call = await run(outcome, { onActive: breakStream });
      assertFail(
        call,
        "probe_hangup_failed",
        `${EVENT_CODE}: event_stream_interrupted`,
      );
      assert.deepEqual(
        call.result.errors.map(({ code }) => code),
        ["probe_hangup_failed", "probe_channel_end_failed"],
      );
      assert.equal(call.pbx.channels.size, 0);
    });
  }

  // --- Run isolation ---

  t("a second caller from another run makes the call ambiguous", async () => {
    const call = await run(outcome, {
      setup: [
        [
          40,
          (pbx) =>
            pbx.startChannel("old", `PJSIP/${ENDPOINT}-00000001`, "old@x"),
        ],
        ...productionOrder,
      ],
    });
    assertFail(call, "probe_in_call_failed", `${EVENT_CODE}: ambiguous_call`);
  });

  t("events from before this run are rejected", async () => {
    const call = await run(outcome, {
      onEvent: (event) =>
        isOn(event, "StasisStart", CALLER)
          ? { ...event, timestamp: stamp(-1) }
          : event,
    });
    assertFail(
      call,
      "probe_in_call_failed",
      `${TIME_CODE}: event_before_execution`,
    );
  });

  t("events of another application are ignored", async () => {
    const call = await run(outcome, {
      onEvent: (event) =>
        event.type.startsWith("Stasis")
          ? { ...event, application: "other-worker" }
          : event,
    });
    assertFail(
      call,
      "probe_in_call_failed",
      `${EVENT_CODE}: caller_start_missing`,
    );
  });

  t("another run's probes are refused", async () => {
    const other = createCall(outcome);
    const call = await run(outcome, {}, ({ request }) => {
      const { probeRtpCounters } = request.probes;
      request.probes = { ...other.probes, probeRtpCounters };
    });
    assertFail(
      call,
      "probe_in_call_failed",
      "ariProbes.context.runNamespaceHash: run_mismatch",
    );
    assert.deepEqual(other.pbx.requests, []);
  });

  t("concurrent runs do not share events", async () => {
    const [clean, leaking] = await Promise.all([
      run(outcome),
      run(outcome, { counters: { orphanedOffers: () => 1 } }),
    ]);
    assertPass(clean);
    assertFail(leaking, "orphan_resources_remaining");
  });
}

// --- Cancellation before the call ---

const cancellations = {
  before_start: ({ controller }) => controller.abort(),
  before_ready: ({ request, controller }) => {
    request.driver.probePreStart = () => {
      controller.abort();
      return undefined;
    };
  },
  after_ready: ({ request }) => {
    request.signal = {
      aborted: false,
      addEventListener() {},
      removeEventListener() {
        this.aborted = true;
      },
    };
  },
};

for (const [phase, cancel] of Object.entries(cancellations)) {
  test(`cancelled ${phase}: measured counters attest zero orphans`, async () => {
    const { result, pbx } = await run("completed", {}, cancel);
    assert.equal(result.status, "cancelled");
    assert.equal(result.zeroOrphans, true);
    assert.deepEqual(result.orphanCheck.counts, zeroCounts);
    // The PBX process is gone or never ran, so there is no ARI to ask.
    assert.deepEqual(pbx.requests, []);
  });

  test(`cancelled ${phase}: a residual offer or a failed reader is not zero`, async () => {
    const residual = await run(
      "completed",
      { counters: { orphanedOffers: () => 1 } },
      cancel,
    );
    assertFail(residual, "post_cancel_orphans_detected");
    const unread = await run(
      "completed",
      { counters: { orphanedOffers: () => undefined } },
      cancel,
    );
    assertFail(
      unread,
      "post_cancel_probe_error",
      "post_cancel_probe_error: ariProbes.counters.orphanedOffers: invalid_integer",
    );
  });
}

for (const [label, onRequest, counts] of [
  ["counts a channel ARI still lists", undefined, { openChannels: 1 }],
  ["reports no counts when ARI is down", () => ({ status: 503 }), null],
]) {
  test(`cancelled with the PBX still running: ${label}`, async () => {
    const { result, pbx } = await run(
      "completed",
      { exits: false, onRequest },
      (call) => {
        cancellations.after_ready(call);
        call.request.stopTimeoutMs = 20;
        call.request.driver.stopGraceMs = 5;
        call.pbx.startChannel("left", "PJSIP/agent-7-00000001");
      },
    );
    assertFail({ result }, "runtime_stop_failed");
    assert.deepEqual(
      result.orphanCheck.counts,
      counts && { ...zeroCounts, ...counts },
    );
    assert.ok(pbx.requests.length > 0);
  });
}

// --- Construction ---

test("importing the module connects to nothing and reads no environment", async () => {
  const environment = process.env;
  const reads = [];
  process.env = new Proxy(environment, {
    get(target, key) {
      reads.push(key);
      return target[key];
    },
  });
  try {
    // A query makes Node evaluate the module again.
    const fresh = await import("./ari-probes.mjs?fresh");
    assert.deepEqual(Object.keys(fresh), ["createAriProbes"]);
  } finally {
    process.env = environment;
  }
  // Node's own module loader reads this one.
  assert.deepEqual(
    reads.filter((key) => key !== "WATCH_REPORT_DEPENDENCIES"),
    [],
  );
});

test("creating the adapter subscribes once and sends no request", () => {
  let subscriptions = 0;
  const { pbx, probes } = createCall("completed", {
    onSubscribe: () => (subscriptions += 1),
  });
  assert.equal(subscriptions, 1);
  assert.deepEqual(pbx.requests, []);
  assert.deepEqual(Object.keys(probes).sort(), [
    "probeChannelEnd",
    "probeHangup",
    "probeInCall",
    "probePostCancel",
    "probePostHangup",
    "teardownCall",
  ]);
});

for (const [field, value, code] of [
  ["startedAt", "2026-12-23T01:00:00Z", "invalid_format"],
  ["startedAt", undefined, "invalid_format"],
  ["runNamespaceHash", "run-7", "invalid_format"],
  ["request", undefined, "expected_function"],
  ["subscribe", undefined, "expected_function"],
  ["clock", undefined, "expected_object"],
  ["callerEndpoint", "", "invalid_format"],
  ["waitTimeoutMs", 0, "invalid_integer"],
  ["password", PASSWORD, "unknown_field"],
]) {
  test(`rejects ${field} ${value === undefined ? "left out" : "of the wrong form"}`, () => {
    assert.throws(
      () => createCall("completed", { config: { [field]: value } }),
      (error) =>
        error instanceof EvidenceError &&
        error.code === code &&
        !error.message.includes(PASSWORD),
    );
  });
}

test("an unexpected error in an injected function keeps its text private", async () => {
  const { request, probes } = createCall("completed", {
    config: {
      hashId: () => {
        throw new Error(`cannot hash ${CALL_ID}`);
      },
    },
  });
  await request.ua.startCall();
  const { runNamespaceHash } = request.isolation;
  await assert.rejects(probes.probeInCall({ runNamespaceHash }), {
    name: "EvidenceError",
    message: "ariProbes: unexpected_error",
  });
});

test("a hanging request is aborted on a real clock", async () => {
  let aborted = false;
  const { request, probes } = createCall("completed", {
    config: {
      clock: {
        now: () => performance.now(),
        sleep: (ms, options) => realSleep(ms, undefined, options),
      },
      requestTimeoutMs: 20,
      request: ({ signal }) =>
        new Promise(() => {
          signal.addEventListener("abort", () => (aborted = true));
        }),
    },
  });
  await request.ua.startCall();
  const { runNamespaceHash } = request.isolation;
  await assert.rejects(probes.probeInCall({ runNamespaceHash }), {
    message: "ariProbes.request.GET: timeout",
  });
  assert.equal(aborted, true);
});
