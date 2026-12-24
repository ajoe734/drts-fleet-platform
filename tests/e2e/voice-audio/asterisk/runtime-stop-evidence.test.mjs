// Dedicated regression for VOICE-E2E-ASTERISK-001-DEV-11: an unconfirmed
// runtime stop (stopRuntime timing out and finishing with `finalStatus:
// "failed"`) must never let the completed/interrupted call outcomes report
// zero orphans. Counts probed before a confirmed process exit cannot attest
// that the runtime process itself left no orphaned resources.
//
// Self-contained like cancellation-evidence.test.mjs and
// resource-identity.test.mjs: lifecycle.test.mjs's own FakeProcess/
// createHarness fixtures are not exported (importing a *.test.mjs file would
// re-register its entire `test()` suite), so this file rebuilds the same
// minimal harness shape used by lifecycle.test.mjs's "preserves stop timeout
// after ready" and "fails with runtime_stop_failed when stopRuntime times
// out" cases, applied to the completed/interrupted (post-ready, evidence-
// verified) return path instead of the before-ready cancellation path.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
import { runAsteriskLifecycle } from "./lifecycle.mjs";
import { PINS } from "./readiness.mjs";

function h(label) {
  return digestBytes(Buffer.from(label));
}
const sha = (label) => h(label).slice(0, 40);
const artifact = (label) => artifactRef(h(label));

let seq = 0;
function freshNamespace() {
  seq += 1;
  return h(`runtime-stop-evidence-ns-${seq}-${Math.random()}`);
}

let nextPid = 9000;
class FakeProcess extends EventEmitter {
  constructor({ exitOn = ["SIGTERM"], pid } = {}) {
    super();
    this.calls = [];
    this.exitOn = exitOn;
    this.pid = pid ?? nextPid++;
  }

  kill(signal) {
    this.calls.push(signal);
    if (this.exitOn.includes(signal)) {
      setImmediate(() => this.emit("exit", null, signal));
    }
  }
}

function virtualClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: (ms) =>
      new Promise((resolve) => {
        t += ms;
        setImmediate(resolve);
      }),
  };
}

function adoptable(proc) {
  return (authorizedIdentity) => {
    if (proc !== null && typeof proc === "object") {
      Object.assign(proc, authorizedIdentity);
    }
    return proc;
  };
}

function isolation(runNamespaceHash, overrides = {}) {
  return {
    environment: "isolated_hosted",
    runNamespaceHash,
    candidateSha: sha(`candidate-${runNamespaceHash}`),
    ...overrides,
  };
}

function build(runNamespaceHash, overrides = {}) {
  return {
    runNamespaceHash,
    sourceCommit: PINS.sourceCommit,
    asteriskVersion: PINS.asteriskVersion,
    pjprojectVersion: PINS.pjprojectVersion,
    srtpVersion: PINS.srtpVersion,
    requiredTimingModule: PINS.requiredTimingModule,
    preflightExitCode: 0,
    ...overrides,
  };
}

function preStart(runNamespaceHash, overrides = {}) {
  return {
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
    ...overrides,
  };
}

function makeIds(tag) {
  return {
    callIdHash: h(`call-${tag}`),
    channelIdHash: h(`channel-${tag}`),
    bridgeIdHash: h(`bridge-${tag}`),
    externalMediaIdHash: h(`media-${tag}`),
  };
}

function observationRecord(runNamespaceHash, ids) {
  return {
    runNamespaceHash,
    ari: {
      callIdHash: ids.callIdHash,
      channelIdHash: ids.channelIdHash,
      bridgeIdHash: ids.bridgeIdHash,
      externalMediaIdHash: ids.externalMediaIdHash,
      source: "asterisk_ari",
      channelStartedMs: 100,
      bridgeJoinedMs: 140,
      externalMediaStartedMs: 180,
    },
  };
}

function channelEndRecord(runNamespaceHash, ids) {
  return {
    runNamespaceHash,
    callIdHash: ids.callIdHash,
    channelIdHash: ids.channelIdHash,
    channelEndedMs: 2520,
    timeline: artifact(`ari-${runNamespaceHash}`),
  };
}

function cleanCounters(overrides = {}) {
  return {
    openChannels: 0,
    openBridges: 0,
    openExternalMedia: 0,
    openProviderSessions: 0,
    orphanedFixtures: 0,
    orphanedOffers: 0,
    orphanedRecordings: 0,
    trace: artifact("cleanup-trace"),
    ...overrides,
  };
}

function postHangupRecord(runNamespaceHash, ids, overrides = {}) {
  const { cleanup: cleanupOverrides, ...rest } = overrides;
  return {
    runNamespaceHash,
    wait: {
      timeoutMs: 5000,
      waitedMs: 40,
      timedOut: false,
      settledAtMs: 35,
    },
    releasedResourceIds: {
      channelIdHash: ids.channelIdHash,
      bridgeIdHash: ids.bridgeIdHash,
      externalMediaIdHash: ids.externalMediaIdHash,
    },
    ...rest,
    cleanup: cleanCounters(cleanupOverrides),
  };
}

function sipRecord(ids, overrides = {}) {
  return {
    callIdHash: ids.callIdHash,
    source: "sip_ua",
    inviteMs: 80,
    answeredMs: 120,
    answerStatus: 200,
    endedMs: 2520,
    hangupCause: 16,
    trace: artifact(`sip-${ids.callIdHash}`),
    ...overrides,
  };
}

function rtpRecord(runNamespaceHash, ids, overrides = {}) {
  const { uaToPbx: uaOverrides, pbxToUa: pbxOverrides, ...rest } = overrides;
  return {
    runNamespaceHash,
    callIdHash: ids.callIdHash,
    channelIdHash: ids.channelIdHash,
    externalMediaIdHash: ids.externalMediaIdHash,
    uaToPbx: {
      packets: 120,
      payloadBytes: 19200,
      lostPackets: 0,
      jitterUs: 450,
      ssrcHash: h("ssrc-ua"),
      ...uaOverrides,
    },
    pbxToUa: {
      packets: 118,
      payloadBytes: 18880,
      lostPackets: 0,
      jitterUs: 520,
      ssrcHash: h("ssrc-pbx"),
      ...pbxOverrides,
    },
    trace: artifact(`rtp-${runNamespaceHash}`),
    ...rest,
  };
}

function hangupRecord(runNamespaceHash, ids, overrides = {}) {
  return {
    runNamespaceHash,
    callIdHash: ids.callIdHash,
    channelIdHash: ids.channelIdHash,
    cause: 16,
    causeText: "Normal Clearing",
    initiatedBy: "ua",
    endedMs: 2510,
    ...overrides,
  };
}

function createHarness(ns, overrides = {}) {
  const proc = overrides.process ?? new FakeProcess(overrides.processOptions);
  const clock = virtualClock();
  const ids = overrides.ids ?? makeIds(ns);
  const events = [];

  const driver = {
    spawn: adoptable(proc),
    probePreStart: () => preStart(ns),
    now: clock.now,
    sleep: clock.sleep,
    pollIntervalMs: 5,
    ...overrides.driver,
  };

  const ua = {
    startCall: async () => {
      events.push("ua.startCall");
      return { callIdHash: ids.callIdHash, handle: { session: "fake-ua" } };
    },
    hangupCall: async () => {
      events.push("ua.hangupCall");
      return { sip: sipRecord(ids) };
    },
    abortCall: async () => {
      events.push("ua.abortCall");
      return { sip: sipRecord(ids, { hangupCause: 31 }) };
    },
    ...overrides.ua,
  };

  const probes = {
    probeInCall: async () => {
      events.push("probes.probeInCall");
      return observationRecord(ns, ids);
    },
    probeRtpCounters: async () => {
      events.push("probes.probeRtpCounters");
      return rtpRecord(ns, ids);
    },
    probeHangup: async ({ callOutcome }) => {
      events.push("probes.probeHangup");
      return callOutcome === "interrupted"
        ? hangupRecord(ns, ids, {
            cause: 31,
            causeText: "Normal, unspecified",
            initiatedBy: "abort",
          })
        : hangupRecord(ns, ids);
    },
    probePostHangup: async () => {
      events.push("probes.probePostHangup");
      return postHangupRecord(ns, ids, overrides.postHangupOverrides);
    },
    probeChannelEnd: async () => {
      events.push("probes.probeChannelEnd");
      return channelEndRecord(ns, ids);
    },
    teardownCall: async ({ callOutcome }) => {
      events.push(`probes.teardownCall:${callOutcome}`);
    },
    ...overrides.probes,
  };

  return {
    proc,
    ids,
    events,
    request: {
      isolation: isolation(ns, overrides.isolation),
      build: Object.hasOwn(overrides, "build") ? overrides.build : build(ns),
      driver,
      readyTimeoutMs: overrides.readyTimeoutMs ?? 1000,
      ...(overrides.stopTimeoutMs !== undefined
        ? { stopTimeoutMs: overrides.stopTimeoutMs }
        : {}),
      ua,
      probes,
      ...(overrides.signal ? { signal: overrides.signal } : {}),
      ...(overrides.onCallActive
        ? { onCallActive: overrides.onCallActive }
        : {}),
    },
  };
}

// A timed-out stop (exitOn: [] never confirms SIGTERM, so the backstop sends
// SIGKILL and stopRuntime still returns `stop_timeout`) for both call
// outcomes. Both `result.zeroOrphans` and `result.orphanCheck.zeroOrphans`
// must be false, and `orphanCheck.status` must not be "pass", even though
// the seven measured counters were all zero.
for (const callOutcome of ["completed", "interrupted"]) {
  test(`runAsteriskLifecycle reports non-zero orphans, not zero, when stopRuntime times out after a ${callOutcome} call`, async () => {
    const ns = freshNamespace();
    const controller = new AbortController();
    const overrides = {
      processOptions: { exitOn: [] },
      stopTimeoutMs: 20,
      driver: { stopGraceMs: 5 },
      ...(callOutcome === "interrupted"
        ? {
            signal: controller.signal,
            onCallActive: async () => {
              controller.abort("operator_interrupt");
            },
          }
        : {}),
    };
    const harness = createHarness(ns, overrides);

    const result = await runAsteriskLifecycle(harness.request);

    assert.equal(result.callOutcome, callOutcome);
    assert.equal(result.ok, false);
    assert.equal(result.status, "fail");
    assert.equal(result.reason, "runtime_stop_failed");
    assert.equal(result.runtime.stop.reason, "stop_timeout");
    assert.equal(result.runtime.finalStatus, "failed");
    assert.deepEqual(harness.proc.calls, ["SIGTERM", "SIGKILL"]);

    // The defect under regression: the seven orphan counters were all
    // zero at probe time, but an unconfirmed stop must still fail both
    // zero-orphan flags rather than reporting a false "pass".
    assert.equal(result.zeroOrphans, false);
    assert.equal(result.orphanCheck.zeroOrphans, false);
    assert.notEqual(result.orphanCheck.status, "pass");
    assert.equal(result.orphanCheck.status, "fail");
    assert.deepEqual(result.orphanCheck.counts, {
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
    });
    assert.ok(result.orphanCheck.reasons.includes("runtime_stop_failed"));

    // teardownCall and stopRuntime each ran exactly once; the stop-timeout
    // handling must not re-enter either.
    const teardownCalls = harness.events.filter((e) =>
      e.startsWith("probes.teardownCall:"),
    );
    assert.equal(teardownCalls.length, 1);
    assert.deepEqual(harness.proc.calls, ["SIGTERM", "SIGKILL"]);
  });
}

// Priority order: when the stop itself fails, `runtime_stop_failed` must
// remain the reported reason even if another error occurred earlier in the
// same attempt, and it must still be the first entry of `errors`.
test("runAsteriskLifecycle keeps runtime_stop_failed as the reported reason ahead of an earlier probe error", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    processOptions: { exitOn: [] },
    stopTimeoutMs: 20,
    driver: { stopGraceMs: 5 },
    probes: {
      probeRtpCounters: async () => {
        throw new Error("rtp socket dropped");
      },
    },
  });

  const result = await runAsteriskLifecycle(harness.request);

  assert.equal(result.status, "fail");
  assert.equal(result.reason, "runtime_stop_failed");
  assert.equal(result.errors[0].code, "runtime_stop_failed");
  assert.ok(result.errors.some((e) => e.code === "probe_rtp_failed"));
  assert.equal(result.zeroOrphans, false);
  assert.equal(result.orphanCheck.zeroOrphans, false);
  assert.notEqual(result.orphanCheck.status, "pass");
});

// Regression guard: a normal, confirmed stop with all seven counters zero
// and valid resource correlation must still confirm zero orphans for both
// call outcomes (unchanged by the stop-timeout fix above).
for (const [callOutcome, harnessOverrides] of [
  ["completed", {}],
  [
    "interrupted",
    (() => {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        onCallActive: async () => {
          controller.abort("operator_interrupt");
        },
      };
    })(),
  ],
]) {
  test(`runAsteriskLifecycle still confirms zero orphans for a ${callOutcome} call with a confirmed stop`, async () => {
    const ns = freshNamespace();
    const harness = createHarness(ns, {
      processOptions: { exitOn: ["SIGTERM"] },
      ...harnessOverrides,
    });

    const result = await runAsteriskLifecycle(harness.request);

    assert.equal(result.callOutcome, callOutcome);
    assert.equal(result.ok, true);
    assert.equal(result.status, "pass");
    assert.equal(result.runtime.stop.status, "stopped");
    assert.equal(result.runtime.finalStatus, "stopped");
    assert.equal(result.zeroOrphans, true);
    assert.equal(result.orphanCheck.zeroOrphans, true);
    assert.equal(result.orphanCheck.status, "pass");
    assert.deepEqual(harness.proc.calls, ["SIGTERM"]);
  });
}

// Negative control: a genuinely residual resource (not a stop-timeout
// artifact) must still be reported as a non-zero-orphan failure through its
// own orphan reason, distinct from runtime_stop_failed, confirming the
// stop-timeout fix did not fold the two failure causes together.
test("runAsteriskLifecycle still fails on a residual orphan when the stop itself is confirmed", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    processOptions: { exitOn: ["SIGTERM"] },
    postHangupOverrides: { cleanup: { openChannels: 1 } },
  });

  const result = await runAsteriskLifecycle(harness.request);

  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.notEqual(result.reason, "runtime_stop_failed");
  assert.equal(result.runtime.stop.status, "stopped");
  assert.equal(result.runtime.finalStatus, "stopped");
  assert.equal(result.zeroOrphans, false);
  assert.equal(result.orphanCheck.zeroOrphans, false);
  assert.ok(!result.orphanCheck.reasons.includes("runtime_stop_failed"));
});
