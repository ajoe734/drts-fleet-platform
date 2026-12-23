import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  observedShape,
} from "../evidence/format.mjs";
import { NORMAL_CLEARING_CAUSE, runAsteriskLifecycle } from "./lifecycle.mjs";
import { PINS } from "./readiness.mjs";

const hash = (label) => digestBytes(Buffer.from(label));
const trace = (value) => artifactRef(hash(JSON.stringify(value)));
const CALLER = "caller-channel";
const MEDIA = "external-media-channel";
const BRIDGE = "bridge";
const ids = {
  callIdHash: hash("call"),
  channelIdHash: hash(CALLER),
  bridgeIdHash: hash(BRIDGE),
  externalMediaIdHash: hash(MEDIA),
};
let nextPid = 1000;

// One synthetic call on a virtual clock, in milliseconds from
// execution.startedAt. The clock moves only when the coordinator calls an
// adapter. A probe reads only the ARI events at or before the current time.
// `tamper` edits one adapter's answer to isolate a single fault.
function createCall(outcome, { tamper = {}, endMs = 2530, exits = true } = {}) {
  const pid = nextPid++;
  const runNamespaceHash = hash(`in-call-observation-${pid}`);
  const candidateSha = hash("candidate").slice(0, 40);
  const interrupted = outcome === "interrupted";
  const cause = interrupted ? 31 : NORMAL_CLEARING_CAUSE;
  const controller = new AbortController();
  let now = 0;
  const schedule = [];
  const emit = (atMs, type, id) => schedule.push({ atMs, type, id });
  const log = () =>
    schedule
      .filter((event) => event.atMs <= now)
      .sort((a, b) => a.atMs - b.atMs);
  const at = (type, id) =>
    log().find((event) => event.type === type && event.id === id)?.atMs;
  const open = (start, end, id) =>
    at(start, id) !== undefined && at(end, id) === undefined ? 1 : 0;
  const steps = [];
  const step = (name, atMs) => {
    now = atMs;
    steps.push(name);
  };
  const stream = (direction) => ({
    packets: 120,
    payloadBytes: 19200,
    lostPackets: 0,
    jitterUs: 450,
    ssrcHash: hash(direction),
  });
  function endCall(name) {
    step(name, 2520);
    emit(2510, "ChannelHangupRequest", CALLER);
    emit(endMs, "ChannelDestroyed", CALLER);
    return {
      sip: {
        callIdHash: ids.callIdHash,
        source: "sip_ua",
        inviteMs: 80,
        answeredMs: 120,
        answerStatus: 200,
        endedMs: 2520,
        hangupCause: cause,
        trace: trace("sip"),
      },
    };
  }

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
        child.kill = (signal) => {
          steps.push(signal);
          return exits && child.emit("exit", null, signal);
        };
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
          transport: "spike-transport",
          transportBound: true,
          endpoint: "spike-endpoint",
          endpointLoaded: true,
        },
        dialplan: {
          context: "sip-ua-spike",
          extension: "media-spike",
          loaded: true,
        },
      }),
    },
    ua: {
      startCall() {
        step("start", 180);
        emit(90, "StasisStart", CALLER);
        emit(130, "BridgeCreated", BRIDGE);
        emit(140, "ChannelEnteredBridge", CALLER);
        emit(180, "StasisStart", MEDIA);
        return { callIdHash: ids.callIdHash };
      },
      hangupCall: () => endCall("hangup"),
      abortCall: () => endCall("abort"),
    },
    onCallActive() {
      step("active", 300);
      if (interrupted) controller.abort("operator_interrupt");
    },
    probes: {
      probeInCall() {
        step("inCall", 200);
        assert.equal(at("ChannelDestroyed", CALLER), undefined);
        return {
          runNamespaceHash,
          ari: {
            ...ids,
            source: "asterisk_ari",
            channelStartedMs: at("StasisStart", CALLER),
            bridgeJoinedMs: at("ChannelEnteredBridge", CALLER),
            externalMediaStartedMs: at("StasisStart", MEDIA),
          },
        };
      },
      teardownCall() {
        step("teardown", 2600);
        emit(2540, "ChannelDestroyed", MEDIA);
        emit(2550, "BridgeDestroyed", BRIDGE);
      },
      probeRtpCounters() {
        step("rtp", 2610);
        return {
          runNamespaceHash,
          callIdHash: ids.callIdHash,
          channelIdHash: ids.channelIdHash,
          externalMediaIdHash: ids.externalMediaIdHash,
          uaToPbx: stream("ua"),
          pbxToUa: stream("pbx"),
          trace: trace("rtp"),
        };
      },
      probeHangup() {
        step("hangupEvidence", 2620);
        return {
          runNamespaceHash,
          callIdHash: ids.callIdHash,
          channelIdHash: ids.channelIdHash,
          cause,
          causeText: interrupted ? "Normal, unspecified" : "Normal Clearing",
          initiatedBy: interrupted ? "abort" : "ua",
          endedMs: at("ChannelHangupRequest", CALLER),
        };
      },
      probePostHangup() {
        step("postHangup", 2640);
        const { channelIdHash, bridgeIdHash, externalMediaIdHash } = ids;
        return {
          runNamespaceHash,
          wait: {
            timeoutMs: 5000,
            waitedMs: 20,
            timedOut: false,
            settledAtMs: 10,
          },
          releasedResourceIds: {
            channelIdHash,
            bridgeIdHash,
            externalMediaIdHash,
          },
          cleanup: {
            openChannels: open("StasisStart", "ChannelDestroyed", CALLER),
            openBridges: open("BridgeCreated", "BridgeDestroyed", BRIDGE),
            openExternalMedia: open("StasisStart", "ChannelDestroyed", MEDIA),
            openProviderSessions: 0,
            orphanedFixtures: 0,
            orphanedOffers: 0,
            orphanedRecordings: 0,
            trace: trace("cleanup"),
          },
        };
      },
      probeChannelEnd() {
        step("channelEnd", 2650);
        const channelEndedMs = at("ChannelDestroyed", CALLER);
        if (channelEndedMs === undefined) return undefined;
        return {
          runNamespaceHash,
          callIdHash: ids.callIdHash,
          channelIdHash: ids.channelIdHash,
          channelEndedMs,
          timeline: trace(log()),
        };
      },
    },
  };
  for (const adapters of [request.ua, request.probes]) {
    for (const [name, edit] of Object.entries(tamper)) {
      const read = adapters[name];
      if (read) adapters[name] = () => edit(read());
    }
  }
  return { request, steps, log };
}

const zeroCounts = {
  openChannels: 0,
  openBridges: 0,
  openExternalMedia: 0,
  openProviderSessions: 0,
  orphanedFixtures: 0,
  orphanedOffers: 0,
  orphanedRecordings: 0,
};
const set = (edits) => (record) => Object.assign(record, edits);

// Clean counters are kept but prove nothing without a verified channel end.
function assertUnprovenCleanup(result) {
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.zeroOrphans, false);
  assert.deepEqual(result.orphanCheck, {
    status: "blocked",
    zeroOrphans: false,
    reasons: ["channel_end_unverified"],
    counts: zeroCounts,
  });
}

for (const outcome of ["completed", "interrupted"]) {
  const run = async (options) => {
    const call = createCall(outcome, options);
    return { ...call, result: await runAsteriskLifecycle(call.request) };
  };

  test(`time-ordered probes: ${outcome} call`, async (t) => {
    const { request, steps, log } = createCall(outcome);
    const active = request.onCallActive;
    let observed;
    request.onCallActive = (ctx) => {
      observed = ctx.inCall;
      active(ctx);
    };
    const result = await runAsteriskLifecycle(request);
    t.diagnostic(
      `lifecycle ${result.status}, reason ${result.reason}, in-call ${result.phases.inCall.status} [${result.phases.inCall.reasons}], zeroOrphans ${result.zeroOrphans}`,
    );
    assert.equal(result.callOutcome, outcome);
    assert.deepEqual(steps, [
      "start",
      "inCall",
      "active",
      outcome === "interrupted" ? "abort" : "hangup",
      "teardown",
      "rtp",
      "hangupEvidence",
      "postHangup",
      "channelEnd",
      "SIGTERM",
    ]);
    assert.deepEqual(result.phases.inCall, { status: "pass", reasons: [] });
    assert.deepEqual(result.readiness.phases.inCall, result.phases.inCall);
    assert.equal(result.status, "pass");
    assert.equal(result.reason, null);
    assert.equal(result.zeroOrphans, true);

    const started = {
      ...ids,
      source: "asterisk_ari",
      channelStartedMs: 90,
      bridgeJoinedMs: 140,
      externalMediaStartedMs: 180,
    };
    assert.deepEqual(observed.ari, started);
    assert.deepEqual(result.inCall.ari, {
      ...started,
      channelEndedMs: 2530,
      timeline: trace(log()),
    });
    observedShape({ ari: result.inCall.ari }, "result.inCall");
  });

  for (const [field, value] of [
    ["channelEndedMs", 2530],
    ["timeline", trace("in-call")],
  ]) {
    test(`${outcome} rejects ${field} supplied during the call`, async () => {
      const { result, steps } = await run({
        tamper: {
          probeInCall(record) {
            record.ari[field] = value;
            return record;
          },
        },
      });
      assert.equal(result.reason, "in_call_rejected");
      assert.deepEqual(result.phases.inCall, {
        status: "fail",
        reasons: ["lifecycle.inCall.ari: unknown_field"],
      });
      assert.equal(result.inCall, null);
      assert.equal(result.zeroOrphans, false);
      assert.equal(steps.at(-1), "SIGTERM");
    });
  }

  test(`${outcome} reports a missing channel end as missing evidence`, async () => {
    const { result } = await run({
      tamper: { probeChannelEnd: () => undefined },
    });
    assert.deepEqual(result.errors, []);
    assert.equal(result.reason, "missing_evidence");
    assert.deepEqual(result.phases.inCall, {
      status: "missing_evidence",
      reasons: ["missing_channel_end_evidence"],
    });
    assert.equal(result.readiness.status, "blocked");
    assert.equal(result.phases.postHangup.status, "pass");
    assert.equal(result.correlation.status, "pass");
    assert.equal(result.inCall, null);
    assertUnprovenCleanup(result);
  });

  test(`${outcome} keeps a failed channel end probe apart from its missing evidence`, async () => {
    const { result } = await run({
      tamper: {
        probeChannelEnd() {
          throw new Error("ari log unavailable");
        },
      },
    });
    assert.equal(result.reason, "probe_channel_end_failed");
    assert.deepEqual(result.errors, [
      { code: "probe_channel_end_failed", detail: "ari log unavailable" },
    ]);
    assert.equal(result.phases.inCall.status, "missing_evidence");
    assert.equal(result.runtime.finalStatus, "stopped");
    assertUnprovenCleanup(result);
  });

  for (const [label, edits, reason] of [
    [
      "another run",
      { runNamespaceHash: hash("other-run") },
      "channel_end_run_namespace_mismatch",
    ],
    [
      "another call",
      { callIdHash: hash("other-call") },
      "channel_end_call_id_mismatch",
    ],
    [
      "the ExternalMedia channel",
      { channelIdHash: ids.externalMediaIdHash },
      "channel_end_channel_id_mismatch",
    ],
    [
      "a record without an end time",
      { channelEndedMs: undefined },
      "lifecycle.channelEnd.channelEndedMs: invalid_integer",
    ],
    [
      "a record without a timeline",
      { timeline: undefined },
      "lifecycle.channelEnd.timeline: expected_object",
    ],
    [
      "a record that restates a start time",
      { channelStartedMs: 90 },
      "lifecycle.channelEnd: unknown_field",
    ],
  ]) {
    test(`${outcome} fails the channel end of ${label}`, async () => {
      const { result } = await run({ tamper: { probeChannelEnd: set(edits) } });
      assert.equal(result.reason, "in_call_rejected");
      assert.deepEqual(result.phases.inCall, {
        status: "fail",
        reasons: [reason],
      });
      assert.equal(result.inCall, null);
      assertUnprovenCleanup(result);
    });
  }

  for (const [label, endMs, hangupMs, reason] of [
    ["one ms before SIP end", 2519, 2510, "sip_correlation_failed"],
    ["one ms before the hangup event", 2520, 2521, "hangup_correlation_failed"],
    ["with SIP end and the hangup event", 2520, 2520, null],
  ]) {
    test(`${outcome} checks a channel that ends ${label}`, async () => {
      const { result } = await run({
        endMs,
        tamper: { probeHangup: set({ endedMs: hangupMs }) },
      });
      assert.equal(result.reason, reason);
      assert.equal(result.phases.inCall.status, "pass");
      assert.equal(result.inCall.ari.channelEndedMs, endMs);
      if (reason) assertUnprovenCleanup(result);
      else assert.equal(result.zeroOrphans, true);
    });
  }

  test(`${outcome} rejects a channel end before ExternalMedia starts`, async () => {
    const { result } = await run({
      tamper: { probeChannelEnd: set({ channelEndedMs: 179 }) },
    });
    assert.equal(result.reason, "in_call_rejected");
    assert.match(result.phases.inCall.reasons[0], /not monotonically ordered/);
    assert.equal(result.zeroOrphans, false);
  });

  test(`${outcome} reports a channel still up after teardown as a residual`, async () => {
    const { result } = await run({ endMs: 9000 });
    assert.equal(result.reason, "orphan_resources_remaining");
    assert.equal(result.phases.inCall.status, "missing_evidence");
    assert.equal(result.orphanCheck.status, "fail");
    assert.deepEqual(result.orphanCheck.counts, {
      ...zeroCounts,
      openChannels: 1,
    });
    assert.equal(result.zeroOrphans, false);
  });

  for (const counter of Object.keys(zeroCounts)) {
    test(`${outcome} reports residual ${counter} ahead of a missing channel end`, async () => {
      const { result } = await run({
        tamper: {
          probePostHangup(record) {
            record.cleanup[counter] = 2;
            return record;
          },
          probeChannelEnd: () => undefined,
        },
      });
      assert.equal(result.reason, "orphan_resources_remaining");
      assert.equal(result.orphanCheck.status, "fail");
      assert.deepEqual(result.orphanCheck.counts, {
        ...zeroCounts,
        [counter]: 2,
      });
      assert.equal(result.zeroOrphans, false);
    });
  }

  for (const [label, tamper, reason, correlation] of [
    [
      "SIP",
      {
        hangupCall: ({ sip }) => ({ sip: { ...sip, inviteMs: 91 } }),
        abortCall: ({ sip }) => ({ sip: { ...sip, inviteMs: 91 } }),
      },
      "sip_correlation_failed",
      ["sip", "sip_ari_timeline_disjoint"],
    ],
    [
      "RTP",
      { probeRtpCounters: set({ externalMediaIdHash: hash("other-media") }) },
      "rtp_correlation_failed",
      ["rtp", "rtp_external_media_id_mismatch"],
    ],
    [
      "hangup",
      { probeHangup: set({ channelIdHash: hash("other-channel") }) },
      "hangup_correlation_failed",
      ["hangup", "hangup_channel_id_mismatch"],
    ],
  ]) {
    test(`${outcome} reports contradictory ${label} evidence ahead of a missing channel end`, async () => {
      const { result } = await run({
        tamper: { ...tamper, probeChannelEnd: () => undefined },
      });
      assert.equal(result.reason, reason);
      assert.deepEqual(result.correlation[correlation[0]].reasons, [
        correlation[1],
      ]);
      assert.equal(result.phases.inCall.status, "missing_evidence");
      assertUnprovenCleanup(result);
    });
  }

  test(`${outcome} keeps an unconfirmed stop ahead of a missing channel end`, async () => {
    const { request, steps } = createCall(outcome, {
      exits: false,
      tamper: { probeChannelEnd: () => undefined },
    });
    request.stopTimeoutMs = 20;
    request.driver.stopGraceMs = 5;
    const result = await runAsteriskLifecycle(request);
    assert.equal(result.reason, "runtime_stop_failed");
    assert.equal(result.runtime.stop.reason, "stop_timeout");
    assert.deepEqual(steps.slice(-2), ["SIGTERM", "SIGKILL"]);
    assert.equal(result.phases.inCall.status, "missing_evidence");
    assertUnprovenCleanup(result);
  });
}
