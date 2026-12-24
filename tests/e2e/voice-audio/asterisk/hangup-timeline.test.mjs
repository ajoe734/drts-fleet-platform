import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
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
const resources = {
  channelIdHash: hash("channel"),
  bridgeIdHash: hash("bridge"),
  externalMediaIdHash: hash("media"),
};
let nextPid = 1000;

// Adapt the private fixture in ua-session-correlation.test.mjs. Both entry
// points receive the same event times, independent of probe invocation order.
function createHarness(outcome, endedMs) {
  const pid = nextPid++;
  const runNamespaceHash = hash(`hangup-timeline-${pid}`);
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
  const observed = {
    callIdHash,
    ...resources,
    source: "asterisk_ari",
    channelStartedMs: 100,
    bridgeJoinedMs: 140,
    externalMediaStartedMs: 180,
  };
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
      ari: { ...observed, channelEndedMs: 2520, timeline: trace("ari") },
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
      endedMs,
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
  const events = [];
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
      startCall: () => ({ callIdHash }),
      hangupCall() {
        events.push("hangup");
        return { sip: record.sip };
      },
      abortCall({ reason }) {
        events.push(`abort:${reason}`);
        return { sip: record.sip };
      },
    },
    onCallActive() {
      if (interrupted) controller.abort("operator_interrupt");
    },
    probes: {
      probeInCall: () => ({ runNamespaceHash, ari: observed }),
      teardownCall({ callOutcome }) {
        events.push(`teardown:${callOutcome}`);
      },
      probeRtpCounters() {
        events.push("rtp");
        return record.rtp;
      },
      probeHangup() {
        events.push("hangupEvidence");
        return record.hangup;
      },
      probePostHangup() {
        events.push("postHangup");
        return record.postHangup;
      },
      probeChannelEnd() {
        events.push("channelEnd");
        const { channelIdHash, channelEndedMs, timeline } = record.inCall.ari;
        return {
          runNamespaceHash,
          callIdHash,
          channelIdHash,
          channelEndedMs,
          timeline,
        };
      },
    },
  };
  return { request, record, events };
}

async function checkBoth({ record, request, events }) {
  const counts = { ...record.postHangup.cleanup };
  delete counts.trace;
  const pure = verifyLifecycleEvidence(record);
  const run = await runAsteriskLifecycle(request);
  assert.equal(run.callOutcome, record.callOutcome);
  assert.deepEqual(events, [
    record.callOutcome === "interrupted"
      ? "abort:operator_interrupt"
      : "hangup",
    `teardown:${record.callOutcome}`,
    "rtp",
    "hangupEvidence",
    "postHangup",
    "channelEnd",
    "SIGTERM",
  ]);
  assert.equal(run.runtime.stop.status, "stopped");
  assert.equal(run.runtime.finalStatus, "stopped");
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.inCall, record.inCall);
  assert.deepEqual(run.correlation.hangup, pure.correlation.hangup);
  for (const result of [pure, run]) {
    assert.deepEqual(result.orphanCheck.counts, counts);
  }
  assert.equal(run.zeroOrphans, run.orphanCheck.zeroOrphans);
  return { pure, run };
}

const late = "hangup_after_channel_end";

// A captured record keeps its own cleanup verdict. The coordinator also
// refuses to attest cleanup of a channel that ended before the call did.
function assertCleanupProof({ pure, run }, endVerified) {
  assert.equal(pure.orphanCheck.zeroOrphans, true);
  assert.equal(run.orphanCheck.zeroOrphans, endVerified);
  assert.equal(run.orphanCheck.status, endVerified ? "pass" : "blocked");
  assert.deepEqual(
    run.orphanCheck.reasons,
    endVerified ? [] : ["channel_end_unverified"],
  );
}

function assertTimeline({ pure, run }, reasons) {
  const ok = reasons.length === 0;
  const status = ok ? "pass" : "fail";
  for (const result of [pure, run]) {
    assert.equal(result.ok, ok);
    assert.equal(result.status, status);
    assert.equal(result.readiness.status, "pass");
    assert.equal(result.correlation.status, status);
    assert.equal(result.correlation.sip.status, "pass");
    assert.equal(result.correlation.rtp.status, "pass");
    assert.deepEqual(result.correlation.hangup, { status, reasons });
  }
  assertCleanupProof({ pure, run }, !reasons.includes(late));
  assert.equal(run.correlation.ua.status, "pass");
  assert.equal(run.reason, ok ? null : "hangup_correlation_failed");
}

for (const outcome of ["completed", "interrupted"]) {
  for (const [endedMs, reasons] of [
    [2510, []],
    [2520, []],
    [2521, [late]],
    [90000, [late]],
  ]) {
    test(`hangup timeline: ${outcome} at ${endedMs} ms, SIP and ARI end at 2520 ms`, async (t) => {
      const { pure, run } = await checkBoth(createHarness(outcome, endedMs));
      t.diagnostic(
        `verifier ${pure.status}, coordinator ${run.status}, reason ${run.reason}, zeroOrphans ${run.zeroOrphans}`,
      );
      assertTimeline({ pure, run }, reasons);
    });
  }

  test(`${outcome} uses channel end even when SIP ends earlier`, async () => {
    const harness = createHarness(outcome, 2521);
    harness.record.inCall.ari.channelEndedMs = 2522;
    assertTimeline(await checkBoth(harness), []);
  });

  test(`${outcome} keeps SIP failure first when the channel ends early`, async () => {
    for (const [endedMs, expected] of [
      [8999, { status: "pass", reasons: [] }],
      [9000, { status: "fail", reasons: [late] }],
    ]) {
      const harness = createHarness(outcome, endedMs);
      harness.record.sip.endedMs = 9000;
      harness.record.inCall.ari.channelEndedMs = 8999;
      const { pure, run } = await checkBoth(harness);
      for (const result of [pure, run]) {
        assert.equal(result.status, "fail");
        assert.deepEqual(result.correlation.sip.reasons, [
          "sip_ari_timeline_disjoint",
        ]);
        assert.deepEqual(result.correlation.hangup, expected);
      }
      assertCleanupProof({ pure, run }, false);
      assert.equal(run.reason, "sip_correlation_failed");
    }
  });

  test(`${outcome} keeps both inclusive lower bounds`, async () => {
    assertTimeline(await checkBoth(createHarness(outcome, 179)), [
      "hangup_before_external_media_start",
    ]);
    assertTimeline(await checkBoth(createHarness(outcome, 180)), []);
    for (const [endedMs, reasons] of [
      [199, ["hangup_before_sip_answer"]],
      [200, []],
    ]) {
      const harness = createHarness(outcome, endedMs);
      harness.record.sip.answeredMs = 200;
      assertTimeline(await checkBoth(harness), reasons);
    }
  });

  test(`${outcome} distinguishes a missing hangup from a malformed event`, async () => {
    const missing = createHarness(outcome, 2510);
    delete missing.record.hangup;
    const { pure, run } = await checkBoth(missing);
    assert.equal(pure.status, "blocked");
    assert.equal(run.status, "fail");
    assert.equal(run.reason, "missing_evidence");
    for (const result of [pure, run]) {
      assert.equal(result.correlation.status, "blocked");
      assert.deepEqual(result.correlation.hangup, {
        status: "missing_evidence",
        reasons: ["missing_hangup_evidence"],
      });
      assert.equal(result.orphanCheck.zeroOrphans, true);
    }
    const malformed = createHarness(outcome, 2510);
    delete malformed.record.hangup.endedMs;
    assertTimeline(await checkBoth(malformed), [
      "lifecycle.hangup.endedMs: invalid_integer",
    ]);
  });
}

test("a late hangup outweighs missing RTP", async () => {
  const missing = createHarness("completed", 2521);
  delete missing.record.rtp;
  const { pure, run } = await checkBoth(missing);
  assert.equal(pure.status, "fail");
  assert.equal(run.correlation.rtp.status, "missing_evidence");
  assert.deepEqual(run.correlation.hangup.reasons, [late]);
  assert.equal(run.reason, "hangup_correlation_failed");
});

test("RTP failure retains priority over a late hangup", async () => {
  const rtp = createHarness("completed", 2521);
  rtp.record.rtp.uaToPbx.payloadBytes--;
  const rtpFailure = await checkBoth(rtp);
  assert.deepEqual(rtpFailure.run.correlation.hangup.reasons, [late]);
  assert.equal(rtpFailure.run.reason, "rtp_correlation_failed");
});

test("a missing SIP record cannot hide a late hangup or attest UA cleanup", async () => {
  const harness = createHarness("interrupted", 2521);
  delete harness.record.sip;
  const { pure, run } = await checkBoth(harness);
  assert.equal(pure.status, "fail");
  assert.deepEqual(run.correlation.hangup.reasons, [late]);
  assert.equal(run.correlation.sip.status, "missing_evidence");
  assert.equal(run.reason, "hangup_correlation_failed");
  assert.equal(run.zeroOrphans, false);
  assert.deepEqual(run.orphanCheck.reasons, [
    "ua_session_unverified",
    "channel_end_unverified",
  ]);
});

test("cleanup failure retains its measured residual and priority over a late hangup", async () => {
  const harness = createHarness("interrupted", 90000);
  harness.record.postHangup.cleanup.orphanedOffers = 2;
  const { pure, run } = await checkBoth(harness);
  for (const result of [pure, run]) {
    assert.deepEqual(result.correlation.hangup.reasons, [late]);
    assert.equal(result.orphanCheck.zeroOrphans, false);
    assert.equal(result.orphanCheck.counts.orphanedOffers, 2);
  }
  assert.equal(run.reason, "orphan_resources_remaining");
});
