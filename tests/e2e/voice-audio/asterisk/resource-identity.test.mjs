import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
import {
  NORMAL_CLEARING_CAUSE,
  verifyLifecycleEvidence,
} from "./lifecycle.mjs";
import { checkInCall, judgeReadiness, PINS } from "./readiness.mjs";

const h = (label) => digestBytes(Buffer.from(label));
const artifact = (label) => artifactRef(h(label));

// Use readiness.test.mjs's valid execution data and add the correlated
// SIP, RTP and hangup observations required by verifyLifecycleEvidence.
function execution(callOutcome) {
  const runNamespaceHash = h("run-A");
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
  test(`${outcome} accepts distinct caller and ExternalMedia channels with matching cleanup`, () => {
    const record = execution(outcome);
    const inCall = checkInCall(
      record.inCall,
      "inCall",
      record.runNamespaceHash,
    );
    assert.equal(inCall.status, "pass");
    assert.deepEqual(inCall.resourceIds, record.postHangup.releasedResourceIds);
    assert.equal(judgeReadiness(record).status, "pass");
    const lifecycle = verifyLifecycleEvidence(record);
    assert.equal(lifecycle.status, "pass");
    assert.equal(lifecycle.orphanCheck.zeroOrphans, true);
  });

  test(`${outcome} rejects the caller channel reused in ARI, cleanup and RTP`, () => {
    const record = execution(outcome);
    const { channelIdHash } = record.inCall.ari;
    record.inCall.ari.externalMediaIdHash = channelIdHash;
    record.postHangup.releasedResourceIds.externalMediaIdHash = channelIdHash;
    record.rtp.externalMediaIdHash = channelIdHash;

    const inCall = checkInCall(
      record.inCall,
      "inCall",
      record.runNamespaceHash,
    );
    const readiness = judgeReadiness(record);
    const lifecycle = verifyLifecycleEvidence(record);
    assert.deepEqual(
      {
        inCall: inCall.status,
        readiness: readiness.status,
        lifecycle: lifecycle.status,
        zeroOrphans: lifecycle.orphanCheck.zeroOrphans,
      },
      {
        inCall: "fail",
        readiness: "fail",
        lifecycle: "fail",
        zeroOrphans: false,
      },
    );
    assert.match(inCall.reasons.join(" "), /caller.*ExternalMedia/);
    assert.equal(inCall.resourceIds, undefined);
    assert.deepEqual(readiness.phases.inCall, inCall);
    assert.deepEqual(lifecycle.phases.inCall, inCall);
    assert.equal(lifecycle.correlation.resourceIds, null);
    assert.equal(lifecycle.ok, false);
  });

  test(`${outcome} rejects an ExternalMedia mismatch in cleanup alone`, () => {
    const record = execution(outcome);
    record.postHangup.releasedResourceIds.externalMediaIdHash =
      record.inCall.ari.channelIdHash;
    const readiness = judgeReadiness(record);
    assert.equal(readiness.phases.inCall.status, "pass");
    assert.equal(readiness.phases.postHangup.status, "fail");
    assert.equal(readiness.status, "fail");
    const lifecycle = verifyLifecycleEvidence(record);
    assert.equal(lifecycle.status, "fail");
    assert.equal(lifecycle.orphanCheck.zeroOrphans, false);
  });

  test(`${outcome} rejects an ExternalMedia mismatch in RTP alone`, () => {
    const record = execution(outcome);
    record.rtp.externalMediaIdHash = record.inCall.ari.channelIdHash;
    assert.equal(judgeReadiness(record).status, "pass");
    const lifecycle = verifyLifecycleEvidence(record);
    assert.equal(lifecycle.status, "fail");
    assert.deepEqual(lifecycle.correlation.rtp.reasons, [
      "rtp_external_media_id_mismatch",
    ]);
  });
}

test("a missing ARI ExternalMedia ID fails even with a complete release record", () => {
  const record = execution("completed");
  delete record.inCall.ari.externalMediaIdHash;
  assert.equal(judgeReadiness(record).phases.inCall.status, "fail");
  assert.equal(verifyLifecycleEvidence(record).status, "fail");
});

test("absent in-call and cleanup observations remain missing evidence", () => {
  const record = execution("interrupted");
  delete record.inCall;
  delete record.postHangup;
  const readiness = judgeReadiness(record);
  assert.equal(readiness.phases.inCall.status, "missing_evidence");
  assert.equal(readiness.phases.postHangup.status, "missing_evidence");
  assert.equal(readiness.status, "blocked");
  const lifecycle = verifyLifecycleEvidence(record);
  assert.equal(lifecycle.status, "blocked");
  assert.equal(lifecycle.orphanCheck.zeroOrphans, false);
});
