import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
import { NORMAL_CLEARING_CAUSE, runAsteriskLifecycle } from "./lifecycle.mjs";
import { PINS } from "./readiness.mjs";

const hash = (label) => digestBytes(Buffer.from(label));
const callIdHash = hash("ua-call");
const otherCallIdHash = hash("other-call");
let nextPid = 1000;

// As in lifecycle.test.mjs, only the process, UA and probes are doubles.
// The runtime, readiness gates and correlation checks run in the coordinator.
function createHarness(ariCallId = callIdHash) {
  const pid = nextPid++;
  const runNamespaceHash = hash(`observer-${pid}`);
  const candidateSha = hash("candidate").slice(0, 40);
  const controller = new AbortController();
  const handle = { interrupt: (reason) => controller.abort(reason) };
  const events = [];
  const channelIdHash = hash("caller");
  const externalMediaIdHash = hash("media");
  const resourceIds = {
    channelIdHash,
    bridgeIdHash: hash("bridge"),
    externalMediaIdHash,
  };
  const preStart = {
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
  };
  const inCall = {
    runNamespaceHash,
    ari: {
      callIdHash: ariCallId,
      ...resourceIds,
      source: "asterisk_ari",
      channelStartedMs: 100,
      bridgeJoinedMs: 140,
      externalMediaStartedMs: 180,
      channelEndedMs: 2520,
      timeline: artifactRef(hash("ari")),
    },
  };
  const sip = {
    callIdHash,
    source: "sip_ua",
    inviteMs: 80,
    answeredMs: 120,
    answerStatus: 200,
    endedMs: 2520,
    hangupCause: NORMAL_CLEARING_CAUSE,
    trace: artifactRef(hash("sip")),
  };
  const stream = (direction) => ({
    packets: 120,
    payloadBytes: 19200,
    lostPackets: 0,
    jitterUs: 450,
    ssrcHash: hash(direction),
  });
  const rtp = {
    runNamespaceHash,
    callIdHash,
    channelIdHash,
    externalMediaIdHash,
    uaToPbx: stream("caller-ssrc"),
    pbxToUa: stream("pbx-ssrc"),
    trace: artifactRef(hash("rtp")),
  };
  const hangup = {
    runNamespaceHash,
    callIdHash,
    channelIdHash,
    cause: NORMAL_CLEARING_CAUSE,
    causeText: "Normal Clearing",
    initiatedBy: "ua",
    endedMs: 2520,
  };
  const postHangup = {
    runNamespaceHash,
    wait: { timeoutMs: 5000, waitedMs: 40, timedOut: false, settledAtMs: 35 },
    releasedResourceIds: resourceIds,
    cleanup: {
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
      trace: artifactRef(hash("cleanup")),
    },
  };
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
          events.push(signal);
          return child.emit("exit", null, signal);
        };
        return child;
      },
      probePreStart: () => preStart,
    },
    ua: {
      startCall(ctx) {
        assert.equal(ctx.signal, controller.signal);
        return { callIdHash, handle };
      },
      hangupCall(ctx) {
        events.push("hangup");
        assert.equal(ctx.handle, handle);
        return { sip };
      },
      abortCall(ctx) {
        events.push(`abort:${ctx.reason}`);
        assert.equal(ctx.handle, handle);
        sip.hangupCause = hangup.cause = 31;
        hangup.initiatedBy = "abort";
        hangup.causeText = "Normal, unspecified";
        return { sip };
      },
    },
    probes: {
      probeInCall: async () => inCall,
      teardownCall(ctx) {
        events.push(`teardown:${ctx.callOutcome}`);
        assert.equal(ctx.handle, handle);
      },
      probeRtpCounters: () => rtp,
      probeHangup: () => hangup,
      probePostHangup: () => postHangup,
    },
  };
  return {
    request,
    handle,
    events,
    inCall,
    preStart,
    sip,
    rtp,
    hangup,
    postHangup,
  };
}

function assertCleanup(result, events, abortReason) {
  const outcome = abortReason ? "interrupted" : "completed";
  assert.equal(result.callOutcome, outcome);
  assert.deepEqual(events, [
    abortReason ? `abort:${abortReason}` : "hangup",
    `teardown:${outcome}`,
    "SIGTERM",
  ]);
  assert.equal(result.runtime.stop.status, "stopped");
  assert.equal(result.runtime.finalStatus, "stopped");
  assert.equal(result.zeroOrphans, true);
}

function assertCorrelation(result, matches) {
  assert.equal(result.status, matches ? "pass" : "fail");
  assert.equal(result.ok, matches);
  assert.equal(result.reason, matches ? null : "sip_correlation_failed");
  assert.deepEqual(result.errors, []);
  assert.equal(result.phases.inCall.status, "pass");
  for (const [phase, reason] of [
    ["sip", "sip_ari_call_id_mismatch"],
    ["rtp", "rtp_call_id_mismatch"],
    ["hangup", "hangup_ari_call_id_mismatch"],
  ]) {
    assert.deepEqual(result.correlation[phase], {
      status: matches ? "pass" : "fail",
      reasons: matches ? [] : [reason],
    });
  }
}

for (const matches of [true, false]) {
  for (const rewrite of [false, true]) {
    const label = matches ? "matching" : "mismatched";
    test(`ARI matrix: ${label} ID ${rewrite ? "reversed after await" : "without hook"}`, async (t) => {
      const original = matches ? callIdHash : otherCallIdHash;
      const { request, events, inCall } = createHarness(original);
      let observed;
      if (rewrite) {
        request.onCallActive = async (ctx) => {
          observed = ctx.inCall;
          await setImmediate();
          observed.ari.callIdHash = matches ? otherCallIdHash : callIdHash;
        };
      }
      const result = await runAsteriskLifecycle(request);
      t.diagnostic(`lifecycle ${result.status}, reason ${result.reason}`);
      assertCleanup(result, events);
      assertCorrelation(result, matches);
      if (rewrite) {
        assert.notEqual(observed.ari.callIdHash, original);
        assert.equal(inCall.ari.callIdHash, original);
      }
    });
  }
}
