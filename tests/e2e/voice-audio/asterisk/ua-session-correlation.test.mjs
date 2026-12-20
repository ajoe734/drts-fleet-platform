import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
import {
  NORMAL_CLEARING_CAUSE,
  runAsteriskLifecycle,
  verifyLifecycleEvidence,
} from "./lifecycle.mjs";
import { PINS } from "./readiness.mjs";

const hash = (label) => digestBytes(Buffer.from(label));
const trace = (label) => artifactRef(hash(label));
const callIdHash = hash("call-ua-session");
const otherId = hash("other-call");
const resources = {
  channelIdHash: hash("channel"),
  bridgeIdHash: hash("bridge"),
  externalMediaIdHash: hash("media"),
};
let nextPid = 1000;

// Follow lifecycle.test.mjs#createHarness. No probe derives its answer from
// the session or the ID supplied in its context.
function createHarness(outcome) {
  const pid = nextPid++;
  const runNamespaceHash = hash(`ua-session-${pid}`);
  const candidateSha = hash("candidate").slice(0, 40);
  const interrupted = outcome === "interrupted";
  const cause = interrupted ? 31 : NORMAL_CLEARING_CAUSE;
  const stream = (packets, direction) => ({
    packets,
    payloadBytes: packets * 160,
    lostPackets: 0,
    jitterUs: 450,
    ssrcHash: hash(direction),
  });
  const record = {
    candidateSha,
    runNamespaceHash,
    callOutcome: outcome,
    build: {
      runNamespaceHash,
      sourceCommit: PINS.sourceCommit,
      asteriskVersion: PINS.asteriskVersion,
      pjprojectVersion: PINS.pjprojectVersion,
      srtpVersion: PINS.srtpVersion,
      requiredTimingModule: PINS.requiredTimingModule,
      preflightExitCode: 0,
    },
    preStart: {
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
    },
    inCall: {
      runNamespaceHash,
      ari: {
        callIdHash,
        ...resources,
        source: "asterisk_ari",
        channelStartedMs: 100,
        bridgeJoinedMs: 140,
        externalMediaStartedMs: 180,
        channelEndedMs: 2520,
        timeline: trace("ari"),
      },
    },
    sip: {
      callIdHash,
      source: "sip_ua",
      inviteMs: 80,
      answeredMs: 120,
      answerStatus: 200,
      endedMs: 2520,
      hangupCause: cause,
      trace: trace("sip"),
    },
    rtp: {
      runNamespaceHash,
      callIdHash,
      channelIdHash: resources.channelIdHash,
      externalMediaIdHash: resources.externalMediaIdHash,
      uaToPbx: stream(120, "ua"),
      pbxToUa: stream(118, "pbx"),
      trace: trace("rtp"),
    },
    hangup: {
      runNamespaceHash,
      callIdHash,
      channelIdHash: resources.channelIdHash,
      cause,
      causeText: interrupted ? "Normal, unspecified" : "Normal Clearing",
      initiatedBy: interrupted ? "abort" : "ua",
      endedMs: 2510,
    },
    postHangup: {
      runNamespaceHash,
      wait: { timeoutMs: 5000, waitedMs: 40, timedOut: false, settledAtMs: 35 },
      releasedResourceIds: { ...resources },
      cleanup: {
        openChannels: 0,
        openBridges: 0,
        openExternalMedia: 0,
        openProviderSessions: 0,
        orphanedFixtures: 0,
        orphanedOffers: 0,
        orphanedRecordings: 0,
        trace: trace("cleanup"),
      },
    },
  };

  const controller = new AbortController();
  const handle = { interrupt: () => controller.abort("operator_interrupt") };
  const session = { callIdHash, handle };
  const events = [];
  const contexts = [];
  function observe(event, ctx) {
    events.push(event);
    contexts.push({ handle: ctx.handle, callIdHash: ctx.callIdHash });
  }
  const request = {
    isolation: {
      environment: "isolated_hosted",
      runNamespaceHash,
      candidateSha,
    },
    signal: controller.signal,
    build: record.build,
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
      probePreStart: () => record.preStart,
    },
    ua: {
      startCall: async () => session,
      hangupCall(ctx) {
        observe("hangup", ctx);
        return { sip: record.sip };
      },
      abortCall(ctx) {
        observe(`abort:${ctx.reason}`, ctx);
        return { sip: record.sip };
      },
    },
    onCallActive(ctx) {
      observe("active", ctx);
      if (interrupted) ctx.handle.interrupt();
    },
    probes: {
      probeInCall(ctx) {
        observe("inCall", ctx);
        return record.inCall;
      },
      teardownCall(ctx) {
        observe(`teardown:${ctx.callOutcome}`, ctx);
      },
      probeRtpCounters: () => record.rtp,
      probeHangup: () => record.hangup,
      probePostHangup: () => record.postHangup,
    },
  };
  return { request, session, handle, record, events, contexts };
}

function assertCleanup(harness, result, outcome) {
  assert.equal(result.callOutcome, outcome);
  assert.deepEqual(harness.events, [
    "inCall",
    "active",
    outcome === "interrupted" ? "abort:operator_interrupt" : "hangup",
    `teardown:${outcome}`,
    "SIGTERM",
  ]);
  for (const ctx of harness.contexts) assert.equal(ctx.handle, harness.handle);
  assert.equal(result.runtime.stop.status, "stopped");
  assert.equal(result.runtime.finalStatus, "stopped");
}

function assertBinding(result, reason) {
  const bound = reason === null;
  assert.equal(result.ok, bound);
  assert.equal(result.status, bound ? "pass" : "fail");
  assert.equal(result.reason, bound ? null : "ua_correlation_failed");
  assert.equal(result.correlation.status, result.status);
  if (!bound) {
    assert.deepEqual(result.correlation.ua, {
      status: "fail",
      reasons: [reason],
    });
    assert.deepEqual(result.orphanCheck.reasons, ["ua_session_unverified"]);
  }
  assert.equal(result.zeroOrphans, bound);
  assert.equal(result.orphanCheck.zeroOrphans, bound);
  assert.equal(result.orphanCheck.status, bound ? "pass" : "blocked");
}

for (const outcome of ["completed", "interrupted"]) {
  for (const [label, id, reason] of [
    ["original", callIdHash, null],
    ["different", otherId, "ua_sip_call_id_mismatch"],
    ["missing", undefined, "ua_call_id_missing"],
    ["malformed", "invalid", "ua_call_id_invalid"],
  ]) {
    test(`UA matrix: ${outcome} with ${label} call ID`, async (t) => {
      const harness = createHarness(outcome);
      if (id === undefined) delete harness.session.callIdHash;
      else harness.session.callIdHash = id;
      const result = await runAsteriskLifecycle(harness.request);
      t.diagnostic(
        `lifecycle ${result.status}, correlation ${result.correlation.status}, zeroOrphans ${result.zeroOrphans}/${result.orphanCheck.zeroOrphans}`,
      );
      assertCleanup(harness, result, outcome);
      assert.deepEqual(result.errors, []);
      const pure = verifyLifecycleEvidence(harness.record);
      assert.equal(pure.status, "pass");
      assert.equal(pure.orphanCheck.zeroOrphans, true);
      assert.deepEqual(result.orphanCheck.counts, pure.orphanCheck.counts);
      for (const phase of ["sip", "rtp", "hangup"]) {
        assert.deepEqual(result.correlation[phase], pure.correlation[phase]);
      }
      assertBinding(result, reason);
    });
  }
}
