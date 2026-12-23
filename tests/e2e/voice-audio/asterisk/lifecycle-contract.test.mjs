import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
import {
  NORMAL_CLEARING_CAUSE,
  runAsteriskLifecycle,
  verifyLifecycleEvidence,
} from "./lifecycle.mjs";
import { checkPreStart, judgeReadiness, PINS } from "./readiness.mjs";

const h = (label) => digestBytes(Buffer.from(label));
const artifact = (label) => artifactRef(h(label));

// Same synthetic execution as resource-identity.test.mjs. Each negative
// control isolates one fault in a fresh, otherwise valid call.
function execution(callOutcome, runNamespaceHash = h("run-A")) {
  const callIdHash = h("call");
  const resourceIds = {
    channelIdHash: h("channel"),
    bridgeIdHash: h("bridge"),
    externalMediaIdHash: h("media"),
  };
  const interrupted = callOutcome === "interrupted";
  const cause = interrupted ? 31 : NORMAL_CLEARING_CAUSE;
  return {
    candidateSha: h("candidate-A").slice(0, 40),
    runNamespaceHash,
    callOutcome,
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
        waitedMs: 120,
        timedOut: false,
        completedAtMs: 110,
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
        ...resourceIds,
        source: "asterisk_ari",
        channelStartedMs: 100,
        bridgeJoinedMs: 150,
        externalMediaStartedMs: 200,
        channelEndedMs: 9000,
        timeline: artifact("ari-timeline"),
      },
    },
    postHangup: {
      runNamespaceHash,
      wait: { timeoutMs: 5000, waitedMs: 80, timedOut: false, settledAtMs: 70 },
      releasedResourceIds: { ...resourceIds },
      cleanup: {
        openChannels: 0,
        openBridges: 0,
        openExternalMedia: 0,
        openProviderSessions: 0,
        orphanedFixtures: 0,
        orphanedOffers: 0,
        orphanedRecordings: 0,
        trace: artifact("cleanup-trace"),
      },
    },
    sip: {
      callIdHash,
      source: "sip_ua",
      inviteMs: 80,
      answeredMs: 120,
      answerStatus: 200,
      endedMs: 9000,
      hangupCause: cause,
      trace: artifact("sip"),
    },
    rtp: {
      runNamespaceHash,
      callIdHash,
      channelIdHash: resourceIds.channelIdHash,
      externalMediaIdHash: resourceIds.externalMediaIdHash,
      uaToPbx: {
        packets: 120,
        payloadBytes: 19200,
        lostPackets: 0,
        jitterUs: 450,
        ssrcHash: h("ssrc-ua"),
      },
      pbxToUa: {
        packets: 118,
        payloadBytes: 18880,
        lostPackets: 0,
        jitterUs: 520,
        ssrcHash: h("ssrc-pbx"),
      },
      trace: artifact("rtp"),
    },
    hangup: {
      runNamespaceHash,
      callIdHash,
      channelIdHash: resourceIds.channelIdHash,
      cause,
      causeText: interrupted ? "Normal, unspecified" : "Normal Clearing",
      initiatedBy: interrupted ? "abort" : "ua",
      endedMs: 9000,
    },
  };
}

for (const outcome of ["completed", "interrupted"]) {
  test(`${outcome} accepts the baseline with simultaneous SIP and channel end`, () => {
    const record = execution(outcome);
    assert.equal(judgeReadiness(record).status, "pass");
    const result = verifyLifecycleEvidence(record);
    assert.equal(result.status, "pass");
    assert.equal(result.orphanCheck.zeroOrphans, true);
  });

  test(`${outcome} rejects timingTest.module despite matching build and moduleShow`, () => {
    const record = execution(outcome);
    record.preStart.timingTest.module = "res_timing_pthread.so";
    const preStart = checkPreStart(
      record.preStart,
      "preStart",
      record.runNamespaceHash,
    );
    const readiness = judgeReadiness(record);
    const result = verifyLifecycleEvidence(record);
    assert.equal(preStart.status, "fail");
    assert.match(preStart.reasons.join(" "), /timing.*module/);
    assert.deepEqual(readiness.phases.preStart, preStart);
    assert.equal(readiness.status, "fail");
    assert.deepEqual(result.phases.preStart, preStart);
    assert.equal(result.status, "fail");
    assert.equal(result.correlation.status, "pass");
  });

  for (const [field, value, reason] of [
    ["externalMediaStartedMs", 9000, "sip_ari_timeline_disjoint"],
    ["answeredMs", 9000, "sip_timeline_non_monotonic"],
    ["channelStartedMs", 79, "sip_ari_timeline_disjoint"],
    ["channelEndedMs", 8999, "sip_ari_timeline_disjoint"],
  ]) {
    test(`${outcome} rejects ${field}=${value} in SIP correlation`, () => {
      const record = execution(outcome);
      const observation =
        field === "answeredMs" ? record.sip : record.inCall.ari;
      observation[field] = value;
      // Only SIP should outlast the channel in this control.
      if (field === "channelEndedMs") record.hangup.endedMs = value;
      const result = verifyLifecycleEvidence(record);
      assert.equal(result.readiness.status, "pass");
      assert.equal(result.status, "fail");
      assert.equal(result.ok, false);
      assert.deepEqual(result.correlation.sip, {
        status: "fail",
        reasons: [reason],
      });
      assert.equal(result.correlation.rtp.status, "pass");
      assert.equal(result.correlation.hangup.status, "pass");
      assert.equal(result.orphanCheck.zeroOrphans, true);
    });
  }

  test(`${outcome} allows invite, answer and channel start together and media just before end`, () => {
    const record = execution(outcome);
    record.sip.answeredMs = record.sip.inviteMs;
    const { ari } = record.inCall;
    ari.channelStartedMs = record.sip.inviteMs;
    ari.bridgeJoinedMs = ari.externalMediaStartedMs = record.sip.endedMs - 1;
    assert.equal(verifyLifecycleEvidence(record).status, "pass");
  });

  test(`${outcome} allows an answer just before SIP end and channel release afterwards`, () => {
    const record = execution(outcome);
    record.sip.answeredMs = record.sip.endedMs - 1;
    record.inCall.ari.channelEndedMs = record.sip.endedMs + 1;
    assert.equal(verifyLifecycleEvidence(record).status, "pass");
  });

  test(`${outcome} still rejects ExternalMedia before bridge join within the SIP window`, () => {
    const record = execution(outcome);
    record.inCall.ari.externalMediaStartedMs =
      record.inCall.ari.bridgeJoinedMs - 1;
    const result = verifyLifecycleEvidence(record);
    assert.equal(result.phases.inCall.status, "fail");
    assert.equal(result.status, "fail");
    assert.equal(result.orphanCheck.zeroOrphans, false);
  });
}

test("absent observations block the verdict, malformed observations fail it", () => {
  const record = execution("completed");
  delete record.preStart;
  delete record.sip;
  const missing = verifyLifecycleEvidence(record);
  assert.equal(missing.status, "blocked");
  assert.equal(missing.phases.preStart.status, "missing_evidence");
  assert.equal(missing.correlation.sip.status, "missing_evidence");

  const malformed = execution("completed");
  delete malformed.preStart.timingTest.module;
  delete malformed.sip.answeredMs;
  const result = verifyLifecycleEvidence(malformed);
  assert.equal(result.phases.preStart.status, "fail");
  assert.equal(result.correlation.sip.status, "fail");
  assert.equal(result.status, "fail");
});

test("SIP requires a positive answered interval even without ARI or cleanup", () => {
  const record = execution("interrupted");
  delete record.inCall;
  delete record.postHangup;
  assert.equal(verifyLifecycleEvidence(record).status, "blocked");
  record.sip.answeredMs = record.sip.endedMs;
  const result = verifyLifecycleEvidence(record);
  assert.equal(result.phases.inCall.status, "missing_evidence");
  assert.equal(result.correlation.sip.status, "fail");
  assert.equal(result.status, "fail");
});

// Drive the actual runtime gate and coordinator with an in-memory handle.
async function runWithDoubles(record, pid) {
  const { runNamespaceHash, candidateSha, build } = record;
  const { ari } = record.inCall;
  return runAsteriskLifecycle({
    isolation: {
      environment: "isolated_hosted",
      runNamespaceHash,
      candidateSha,
    },
    build,
    readyTimeoutMs: 1000,
    driver: {
      spawn(identity) {
        const child = Object.assign(new EventEmitter(), identity, { pid });
        child.kill = (signal) => child.emit("exit", null, signal);
        return child;
      },
      probePreStart: () => record.preStart,
    },
    ua: {
      startCall: () => ({ callIdHash: record.sip.callIdHash }),
      hangupCall: () => ({ sip: record.sip }),
      abortCall: assert.fail,
    },
    probes: {
      probeInCall: () => ({
        runNamespaceHash,
        ari: {
          callIdHash: ari.callIdHash,
          channelIdHash: ari.channelIdHash,
          bridgeIdHash: ari.bridgeIdHash,
          externalMediaIdHash: ari.externalMediaIdHash,
          source: ari.source,
          channelStartedMs: ari.channelStartedMs,
          bridgeJoinedMs: ari.bridgeJoinedMs,
          externalMediaStartedMs: ari.externalMediaStartedMs,
        },
      }),
      probeRtpCounters: () => record.rtp,
      probeHangup: () => record.hangup,
      probePostHangup: () => record.postHangup,
      probeChannelEnd: () => ({
        runNamespaceHash,
        callIdHash: ari.callIdHash,
        channelIdHash: ari.channelIdHash,
        channelEndedMs: ari.channelEndedMs,
        timeline: ari.timeline,
      }),
    },
  });
}

test("a different measured timing module stops the runtime before the UA is called", async () => {
  const record = execution("completed", h("wrong-module"));
  record.preStart.timingTest.module = "res_timing_pthread.so";
  const result = await runWithDoubles(record, 1001);
  assert.equal(result.reason, "pre_start_rejected");
  assert.equal(result.uaCalled, false);
  assert.equal(result.runtime.start.cleanupConfirmed, true);
});

test("the coordinator reports SIP correlation failure and unproven release for an early channel end", async () => {
  const record = execution("completed", h("early-release"));
  record.inCall.ari.channelEndedMs = record.sip.endedMs - 1;
  const result = await runWithDoubles(record, 1002);
  assert.equal(result.reason, "sip_correlation_failed");
  assert.equal(result.zeroOrphans, false);
  assert.deepEqual(result.orphanCheck.reasons, ["channel_end_unverified"]);
  assert.equal(result.orphanCheck.counts.openChannels, 0);
  assert.equal(result.runtime.finalStatus, "stopped");
});
