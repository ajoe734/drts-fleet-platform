import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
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
function createCall(outcome) {
  const pid = nextPid++;
  const runNamespaceHash = hash(`in-call-observation-${pid}`);
  const candidateSha = hash("candidate").slice(0, 40);
  const interrupted = outcome === "interrupted";
  const cause = interrupted ? 31 : NORMAL_CLEARING_CAUSE;
  const controller = new AbortController();
  let now = 0;
  const schedule = [];
  const emit = (atMs, type, id) => schedule.push({ atMs, type, id });
  const log = () => schedule.filter((event) => event.atMs <= now);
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
    emit(2530, "ChannelDestroyed", CALLER);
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
          return child.emit("exit", null, signal);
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
        const channelEndedMs = at("ChannelDestroyed", CALLER);
        return {
          runNamespaceHash,
          ari: {
            ...ids,
            source: "asterisk_ari",
            channelStartedMs: at("StasisStart", CALLER),
            bridgeJoinedMs: at("ChannelEnteredBridge", CALLER),
            externalMediaStartedMs: at("StasisStart", MEDIA),
            ...(channelEndedMs === undefined ? {} : { channelEndedMs }),
            timeline: trace(log()),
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
    },
  };
  return { request, steps };
}

for (const outcome of ["completed", "interrupted"]) {
  test(`time-ordered probes: ${outcome} call`, async (t) => {
    const { request, steps } = createCall(outcome);
    const result = await runAsteriskLifecycle(request);
    t.diagnostic(
      `lifecycle ${result.status}, reason ${result.reason}, in-call ${result.phases.inCall.status} [${result.phases.inCall.reasons}], zeroOrphans ${result.zeroOrphans}`,
    );
    assert.equal(result.callOutcome, outcome);
    assert.equal(steps.at(-1), "SIGTERM");
    assert.deepEqual(result.phases.inCall, { status: "pass", reasons: [] });
    assert.equal(result.status, "pass");
    assert.equal(result.reason, null);
    assert.equal(result.zeroOrphans, true);
  });
}
