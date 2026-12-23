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
    },
  };
  const channelEnd = {
    runNamespaceHash,
    callIdHash: ariCallId,
    channelIdHash,
    channelEndedMs: 2520,
    timeline: artifactRef(hash("ari")),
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
      probeChannelEnd: () => channelEnd,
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
    channelEnd,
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

for (const matches of [true, false]) {
  const original = matches ? callIdHash : otherCallIdHash;
  const reverse = matches ? otherCallIdHash : callIdHash;
  const label = matches ? "matching" : "mismatched";

  for (const when of ["synchronously", "after hook return"]) {
    test(`${label} ARI evidence survives nested edits ${when}`, async () => {
      const { request, events, inCall, handle } = createHarness(original);
      const before = structuredClone(inCall);
      let observer;
      let pending;
      request.onCallActive = (ctx) => {
        observer = ctx.inCall;
        assert.deepEqual(observer, before);
        assert.equal(ctx.handle, handle);
        assert.equal(ctx.callIdHash, callIdHash);
        assert.equal(ctx.inspectRuntime().status, "ready");
        const edit = () => {
          observer.ari.callIdHash = reverse;
          observer.ari.bridgeJoinedMs = 0;
          observer.ari.channelIdHash = observer.ari.externalMediaIdHash;
          observer.runNamespaceHash = hash("other-run");
        };
        if (when === "synchronously") edit();
        else pending = setImmediate().then(edit);
      };
      // Force the deferred write between hook return and final verification.
      const teardown = request.probes.teardownCall;
      request.probes.teardownCall = async (ctx) => {
        teardown(ctx);
        await pending;
      };
      const result = await runAsteriskLifecycle(request);
      assertCleanup(result, events);
      assertCorrelation(result, matches);
      assert.notEqual(observer, inCall);
      assert.notEqual(observer.ari, inCall.ari);
      assert.equal(observer.ari.callIdHash, reverse);
      assert.equal(observer.ari.bridgeJoinedMs, 0);
      assert.deepEqual(inCall, before);
    });
  }

  test(`${label} ID survives edits to the probe's retained object via the live handle`, async () => {
    const { request, events, inCall, handle } = createHarness(original);
    handle.latest = inCall;
    request.onCallActive = ({ handle: live, inCall: observation }) => {
      live.latest.ari.callIdHash = reverse;
      assert.equal(observation.ari.callIdHash, original);
    };
    const result = await runAsteriskLifecycle(request);
    assert.equal(inCall.ari.callIdHash, reverse);
    assertCleanup(result, events);
    assertCorrelation(result, matches);
  });

  test(`${label} ID still determines correlation after active call cancellation`, async () => {
    const { request, events, handle } = createHarness(original);
    request.onCallActive = async (ctx) => {
      await setImmediate();
      ctx.inCall.ari.callIdHash = reverse;
      assert.equal(ctx.handle, handle);
      ctx.handle.interrupt("operator_interrupt");
    };
    const result = await runAsteriskLifecycle(request);
    assert.equal(request.signal.aborted, true);
    assertCleanup(result, events, "operator_interrupt");
    assertCorrelation(result, matches);
  });
}

for (const failure of ["throw", "reject"]) {
  test(`hook ${failure} aborts once and preserves both the error and ARI mismatch`, async () => {
    const { request, events } = createHarness(otherCallIdHash);
    request.onCallActive = ({ inCall }) => {
      inCall.ari.callIdHash = callIdHash;
      const error = new Error("observer failed");
      if (failure === "throw") throw error;
      return Promise.reject(error);
    };
    const result = await runAsteriskLifecycle(request);
    assertCleanup(result, events, "on_call_active_failed");
    assert.equal(result.status, "fail");
    assert.equal(result.reason, "on_call_active_failed");
    assert.deepEqual(result.errors, [
      { code: "on_call_active_failed", detail: "observer failed" },
    ]);
    assert.deepEqual(result.correlation.sip.reasons, [
      "sip_ari_call_id_mismatch",
    ]);
  });
}

test("a missing in-call probe result remains missing for the observer and verifier", async () => {
  const { request, events } = createHarness();
  request.probes.probeInCall = () => undefined;
  let called = false;
  request.onCallActive = ({ inCall }) => {
    called = true;
    assert.equal(inCall, undefined);
  };
  const result = await runAsteriskLifecycle(request);
  assert.equal(called, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.phases.inCall.status, "missing_evidence");
  assert.equal(result.zeroOrphans, false);
  assert.equal(result.reason, "orphan_resources_remaining");
  assert.deepEqual(events, ["hangup", "teardown:completed", "SIGTERM"]);
});

test("copying an invalid ARI prototype cannot turn a rejected record into evidence", async () => {
  const { request, inCall } = createHarness();
  Object.setPrototypeOf(inCall.ari, {});
  request.onCallActive = () => {};
  const result = await runAsteriskLifecycle(request);
  assert.deepEqual(result.errors, []);
  assert.equal(result.reason, "in_call_rejected");
  assert.deepEqual(result.phases.inCall.reasons, [
    "lifecycle.inCall.ari: expected_object",
  ]);
  assert.equal(result.zeroOrphans, false);
});

test("the UA and hook cannot edit the build and pre-start records used for final readiness", async () => {
  const { request, events, preStart } = createHarness();
  const start = request.ua.startCall;
  request.ua.startCall = (ctx) => {
    ctx.preStart.moduleShow.pop();
    assert.deepEqual(preStart.moduleShow, PINS.requiredModules);
    return start(ctx);
  };
  request.onCallActive = () => {
    request.build.asteriskVersion = "edited";
    preStart.timingTest.module = "edited";
  };
  const result = await runAsteriskLifecycle(request);
  assertCleanup(result, events);
  assertCorrelation(result, true);
  assert.equal(result.readiness.status, "pass");
});

test("retained SIP, RTP, hangup and cleanup results cannot be repaired during stop", async () => {
  const { request, events, sip, rtp, hangup, postHangup } = createHarness();
  sip.callIdHash = rtp.callIdHash = hangup.callIdHash = otherCallIdHash;
  postHangup.cleanup.orphanedOffers = 1;
  const spawn = request.driver.spawn;
  request.driver.spawn = (identity) => {
    const child = spawn(identity);
    child.once("exit", () => {
      sip.callIdHash = rtp.callIdHash = hangup.callIdHash = callIdHash;
      postHangup.cleanup.orphanedOffers = 0;
    });
    return child;
  };
  const result = await runAsteriskLifecycle(request);
  assert.deepEqual(events, ["hangup", "teardown:completed", "SIGTERM"]);
  assert.equal(result.reason, "orphan_resources_remaining");
  assert.equal(result.orphanCheck.counts.orphanedOffers, 1);
  assert.deepEqual(result.correlation.sip.reasons, [
    "sip_ari_call_id_mismatch",
  ]);
  assert.deepEqual(result.correlation.rtp.reasons, ["rtp_call_id_mismatch"]);
  assert.deepEqual(result.correlation.hangup.reasons, [
    "hangup_ari_call_id_mismatch",
  ]);
});

test("a retained channel end cannot be repaired during stop", async () => {
  const { request, events, channelEnd } = createHarness();
  const { uri } = channelEnd.timeline;
  channelEnd.timeline.uri = "changed";
  const spawn = request.driver.spawn;
  request.driver.spawn = (identity) => {
    const child = spawn(identity);
    child.once("exit", () => {
      channelEnd.timeline.uri = uri;
    });
    return child;
  };
  const result = await runAsteriskLifecycle(request);
  assert.deepEqual(events, ["hangup", "teardown:completed", "SIGTERM"]);
  assert.equal(channelEnd.timeline.uri, uri);
  assert.equal(result.reason, "in_call_rejected");
  assert.deepEqual(result.phases.inCall.reasons, [
    "lifecycle.channelEnd.timeline.uri: invalid_format",
  ]);
  assert.equal(result.inCall, null);
  assert.equal(result.zeroOrphans, false);
});

test("the observer sees the same single read of an own, non-enumerable ARI identity", async () => {
  const { request, events, inCall, channelEnd } = createHarness();
  channelEnd.callIdHash = otherCallIdHash;
  let reads = 0;
  Object.defineProperty(inCall.ari, "callIdHash", {
    enumerable: false,
    get: () => (++reads === 1 ? otherCallIdHash : callIdHash),
  });
  let observedId;
  request.onCallActive = ({ inCall: snapshot }) => {
    observedId = snapshot.ari.callIdHash;
    snapshot.ari.callIdHash = callIdHash;
  };
  const result = await runAsteriskLifecycle(request);
  assert.equal(observedId, otherCallIdHash);
  assert.equal(reads, 1);
  assertCleanup(result, events);
  assertCorrelation(result, false);
});

test("a non-data call ID fails evidence validation without blaming the observer", async () => {
  const { request, inCall, events } = createHarness();
  inCall.ari.callIdHash = () => callIdHash;
  request.onCallActive = (ctx) => {
    ctx.inCall.ari.callIdHash = callIdHash;
  };
  const result = await runAsteriskLifecycle(request);
  assert.equal(result.reason, "in_call_rejected");
  assert.deepEqual(result.phases.inCall.reasons, [
    "lifecycle.inCall.ari.callIdHash: invalid_format",
  ]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(events, ["hangup", "teardown:completed", "SIGTERM"]);
});

test("replacing context fields cannot redirect later adapters to a different UA handle", async () => {
  const { request, events, handle } = createHarness();
  let retained;
  const probe = request.probes.probeInCall;
  request.probes.probeInCall = (ctx) => {
    retained = ctx;
    return probe(ctx);
  };
  request.onCallActive = (ctx) => {
    assert.equal(ctx.handle, handle);
    retained.handle = ctx.handle = {};
  };
  const teardown = request.probes.teardownCall;
  request.probes.teardownCall = (ctx) => {
    teardown(ctx);
    ctx.handle = {};
  };
  const counters = request.probes.probeRtpCounters;
  request.probes.probeRtpCounters = (ctx) => {
    assert.equal(ctx.handle, handle);
    return counters(ctx);
  };
  const result = await runAsteriskLifecycle(request);
  assertCleanup(result, events);
  assertCorrelation(result, true);
});
