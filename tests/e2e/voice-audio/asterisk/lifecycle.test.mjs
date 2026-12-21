import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test as registerTest } from "node:test";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
import {
  LIFECYCLE_STATUSES,
  NORMAL_CLEARING_CAUSE,
  PCMU_PAYLOAD_BYTES_PER_PACKET,
  runAsteriskLifecycle,
  verifyLifecycleEvidence,
} from "./lifecycle.mjs";
import { PINS } from "./readiness.mjs";
import { inspectRuntime } from "./runtime.mjs";

function h(label) {
  return digestBytes(Buffer.from(label));
}
const sha = (label) => h(label).slice(0, 40);
const artifact = (label) => artifactRef(h(label));

let seq = 0;
export function freshNamespace() {
  seq += 1;
  return h(`lifecycle-ns-${seq}-${Math.random()}`);
}

let nextPid = 1000;
class FakeProcess extends EventEmitter {
  constructor({ exitOn = ["SIGTERM"], pid, scheduleExit = setImmediate } = {}) {
    super();
    this.calls = [];
    this.exitOn = exitOn;
    this.scheduleExit = scheduleExit;
    this.pid = pid ?? nextPid++;
  }

  kill(signal) {
    this.calls.push(signal);
    if (this.exitOn.includes(signal)) {
      this.scheduleExit(() => this.emit("exit", null, signal));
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

function inCallRecord(runNamespaceHash, ids, overrides = {}) {
  const { ari: ariOverrides, ...rest } = overrides;
  return {
    runNamespaceHash,
    ...rest,
    ari: {
      callIdHash: ids.callIdHash,
      channelIdHash: ids.channelIdHash,
      bridgeIdHash: ids.bridgeIdHash,
      externalMediaIdHash: ids.externalMediaIdHash,
      source: "asterisk_ari",
      channelStartedMs: 100,
      bridgeJoinedMs: 140,
      externalMediaStartedMs: 180,
      channelEndedMs: 2520,
      timeline: artifact(`ari-${runNamespaceHash}`),
      ...ariOverrides,
    },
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
    hangupCause: NORMAL_CLEARING_CAUSE,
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
    cause: NORMAL_CLEARING_CAUSE,
    causeText: "Normal Clearing",
    initiatedBy: "ua",
    endedMs: 2510,
    ...overrides,
  };
}

function fullEvidenceRecord(ns, overrides = {}) {
  const ids = makeIds(ns);
  const iso = isolation(ns);
  return {
    candidateSha: iso.candidateSha,
    runNamespaceHash: ns,
    callOutcome: "completed",
    build: build(ns),
    preStart: preStart(ns),
    inCall: inCallRecord(ns, ids),
    postHangup: postHangupRecord(ns, ids),
    sip: sipRecord(ids),
    rtp: rtpRecord(ns, ids),
    hangup: hangupRecord(ns, ids),
    ...overrides,
  };
}

export function createHarness(ns, overrides = {}) {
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
      return {
        sip: sipRecord(ids, { hangupCause: 31 }),
      };
    },
    ...overrides.ua,
  };

  const probes = {
    probeInCall: async () => {
      events.push("probes.probeInCall");
      return inCallRecord(ns, ids);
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
      return postHangupRecord(ns, ids);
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

// Importing the harness in runtime-stop-evidence.test.mjs should not
// register this suite a second time.
function test(...args) {
  if (import.meta.main !== false) registerTest(...args);
}

// --- 1. Normal call & hangup happy path -----------------------------------

test("runAsteriskLifecycle completes a normal call, correlates all evidence, confirms zero orphans and stops cleanly", async () => {
  const ns = freshNamespace();
  const seenStates = [];
  const harness = createHarness(ns, {
    onCallActive: async ({ inspectRuntime }) => {
      seenStates.push(inspectRuntime());
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, true);
  assert.equal(result.status, "pass");
  assert.equal(result.reason, null);
  assert.equal(result.callOutcome, "completed");
  assert.equal(result.uaCalled, true);
  assert.equal(result.zeroOrphans, true);
  assert.equal(result.readiness.status, "pass");
  assert.equal(result.correlation.status, "pass");
  assert.equal(result.orphanCheck.status, "pass");
  assert.equal(result.runtime.start.status, "ready");
  assert.equal(result.runtime.stop.status, "stopped");
  assert.equal(result.runtime.finalStatus, "stopped");
  assert.deepEqual(harness.proc.calls, ["SIGTERM"]);
  assert.equal(seenStates[0].status, "ready");
  assert.deepEqual(harness.events, [
    "ua.startCall",
    "probes.probeInCall",
    "ua.hangupCall",
    "probes.teardownCall:completed",
    "probes.probeRtpCounters",
    "probes.probeHangup",
    "probes.probePostHangup",
  ]);
  assert.ok(LIFECYCLE_STATUSES.includes(result.status));
});

// --- 2. Mid-call interruption / abort cleanup ----------------------------

test("runAsteriskLifecycle aborts an active call via abortCall, correlates non-16 hangup cause and verifies zero orphans", async () => {
  const ns = freshNamespace();
  const controller = new AbortController();
  const harness = createHarness(ns, {
    signal: controller.signal,
    onCallActive: async () => {
      controller.abort("operator_interrupt");
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, true);
  assert.equal(result.status, "pass");
  assert.equal(result.callOutcome, "interrupted");
  assert.equal(result.uaCalled, true);
  assert.equal(result.zeroOrphans, true);
  assert.equal(result.readiness.status, "pass");
  assert.equal(result.correlation.status, "pass");
  assert.equal(result.runtime.finalStatus, "stopped");
  assert.ok(harness.events.includes("ua.abortCall"));
  assert.ok(!harness.events.includes("ua.hangupCall"));
  assert.ok(harness.events.includes("probes.teardownCall:interrupted"));
});

// --- 3. Pre-call cancellation and cleanup evidence -----------------------

async function cancelMidStart(overrides = {}) {
  const controller = new AbortController();
  const harness = createHarness(freshNamespace(), {
    ...overrides,
    signal: controller.signal,
    driver: { probePreStart: () => undefined, ...overrides.driver },
  });
  const promise = runAsteriskLifecycle(harness.request);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort("cancel_before_ready");
  return { harness, result: await promise };
}

function assertMissingCancelEvidence(result) {
  assert.deepEqual(
    { zeroOrphans: result.zeroOrphans, orphanCheck: result.orphanCheck },
    {
      zeroOrphans: false,
      orphanCheck: {
        status: "missing_evidence",
        zeroOrphans: false,
        reasons: ["missing_post_cancel_probe"],
        counts: null,
      },
    },
  );
}

function assertCleanCancelEvidence(result) {
  const counts = cleanCounters();
  delete counts.trace;
  assert.equal(result.zeroOrphans, true);
  assert.deepEqual(result.orphanCheck, {
    status: "pass",
    zeroOrphans: true,
    reasons: [],
    counts,
  });
}

test("runAsteriskLifecycle cancels mid-start without probePostCancel and cannot attest zero orphans", async () => {
  const { harness, result } = await cancelMidStart();
  assert.equal(result.ok, false);
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "cancelled_before_ready");
  assert.equal(result.callOutcome, "cancelled_before_call");
  assert.equal(result.uaCalled, false);
  assert.equal(result.runtime.start.status, "cancelled");
  assert.equal(result.runtime.cancel.status, "cancelled");
  assert.equal(result.runtime.stop, null);
  assert.equal(result.runtime.finalStatus, "cancelled");
  assert.deepEqual(harness.proc.calls, ["SIGTERM"]);
  assert.deepEqual(harness.events, []);
  assertMissingCancelEvidence(result);
});

test("runAsteriskLifecycle verifies all seven counts after a confirmed mid-start cancel", async () => {
  const observations = [];
  const { harness, result } = await cancelMidStart({
    probes: {
      probePostCancel: async (ctx) => {
        observations.push([ctx, inspectRuntime(ctx.runNamespaceHash)?.status]);
        return cleanCounters();
      },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "cancelled_before_ready");
  assert.equal(result.uaCalled, false);
  assert.equal(result.runtime.finalStatus, "cancelled");
  assert.deepEqual(harness.events, []);
  assert.deepEqual(harness.proc.calls, ["SIGTERM"]);
  assert.deepEqual(observations, [
    [
      {
        runNamespaceHash: result.runNamespaceHash,
        candidateSha: result.candidateSha,
        phase: "before_ready",
      },
      "cancelled",
    ],
  ]);
  assertCleanCancelEvidence(result);
});

test("runAsteriskLifecycle fails when post-cancel probe reports orphan resources after pre-ready cancel", async () => {
  const { result } = await cancelMidStart({
    probes: {
      probePostCancel: async () => cleanCounters({ openChannels: 1 }),
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "post_cancel_orphans_detected");
  assert.equal(result.zeroOrphans, false);
  assert.equal(result.orphanCheck.status, "fail");
  assert.equal(result.orphanCheck.zeroOrphans, false);
  assert.equal(result.orphanCheck.counts.openChannels, 1);
  assert.deepEqual(result.orphanCheck.reasons, ["open_channels_remaining"]);
  assert.equal(result.runtime.finalStatus, "cancelled");
});

test("runAsteriskLifecycle reports cancel_timeout as fail when process never confirms exit on cancel", async () => {
  const { harness, result } = await cancelMidStart({
    processOptions: { exitOn: [] },
    stopTimeoutMs: 20,
    driver: { stopGraceMs: 5 },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "cancel_timeout");
  assert.equal(result.uaCalled, false);
  assert.equal(result.zeroOrphans, false);
  assert.equal(result.orphanCheck, null);
  assert.equal(result.runtime.start.reason, "cancel_timeout");
  assert.equal(result.runtime.cancel.reason, "cancel_timeout");
  assert.equal(result.runtime.finalStatus, "failed");
  assert.deepEqual(harness.proc.calls, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(harness.events, []);
});

test("runAsteriskLifecycle exits early as cancelled when signal is already aborted before start", async () => {
  const ns = freshNamespace();
  const controller = new AbortController();
  controller.abort("pre_aborted");
  let spawnCalls = 0;
  const harness = createHarness(ns, {
    signal: controller.signal,
    driver: {
      spawn: () => {
        spawnCalls += 1;
        return new FakeProcess();
      },
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "aborted_before_start");
  assert.equal(result.uaCalled, false);
  assert.equal(result.zeroOrphans, false);
  assert.deepEqual(result.orphanCheck, {
    status: "not_run",
    zeroOrphans: false,
    reasons: ["aborted_before_start"],
    counts: null,
  });
  assert.equal(result.runtime.start, null);
  assert.equal(result.runtime.finalStatus, null);
  assert.equal(inspectRuntime(ns), undefined);
  assert.deepEqual(harness.events, []);
  assert.equal(spawnCalls, 0);
});

function abortAfterReady() {
  return {
    aborted: false,
    addEventListener() {},
    removeEventListener() {
      this.aborted = true;
    },
  };
}

test("runAsteriskLifecycle cancels after ready without probePostCancel and cannot attest zero orphans", async () => {
  const harness = createHarness(freshNamespace(), {
    signal: abortAfterReady(),
  });
  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "cancelled_after_ready");
  assert.equal(result.callOutcome, "cancelled_before_call");
  assert.equal(result.uaCalled, false);
  assert.equal(result.runtime.start.status, "ready");
  assert.equal(result.runtime.cancel, null);
  assert.equal(result.runtime.stop.status, "stopped");
  assert.equal(result.runtime.finalStatus, "stopped");
  assert.deepEqual(harness.proc.calls, ["SIGTERM"]);
  assert.deepEqual(harness.events, []);
  assertMissingCancelEvidence(result);
});

test("runAsteriskLifecycle stops runtime before running probePostCancel when aborted right after ready", async () => {
  const ns = freshNamespace();
  const signal = abortAfterReady();
  let observedPhase = null;
  let statusDuringProbe = null;
  let signalsDuringProbe = null;
  const harness = createHarness(ns, {
    signal,
    probes: {
      probePostCancel: async (ctx) => {
        observedPhase = ctx.phase;
        statusDuringProbe = inspectRuntime(ns)?.status ?? null;
        signalsDuringProbe = [...harness.proc.calls];
        return cleanCounters();
      },
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "cancelled_after_ready");
  assert.equal(result.callOutcome, "cancelled_before_call");
  assert.equal(result.uaCalled, false);
  assertCleanCancelEvidence(result);
  assert.equal(result.runtime.finalStatus, "stopped");
  assert.equal(observedPhase, "after_ready");
  assert.equal(statusDuringProbe, "stopped");
  assert.deepEqual(signalsDuringProbe, ["SIGTERM"]);
  assert.deepEqual(harness.events, []);
});

for (const [reason, probePostCancel] of [
  [
    "post_cancel_probe_error",
    async () => {
      throw new Error("probe offline");
    },
  ],
  ["post_cancel_probe_invalid", () => cleanCounters({ orphanedOffers: -1 })],
]) {
  test(`runAsteriskLifecycle preserves stopped state on ${reason} after ready`, async () => {
    const harness = createHarness(freshNamespace(), {
      signal: abortAfterReady(),
      probes: { probePostCancel },
    });
    const result = await runAsteriskLifecycle(harness.request);
    assert.equal(result.ok, false);
    assert.equal(result.status, "fail");
    assert.equal(result.reason, reason);
    assert.equal(result.errors[0].code, reason);
    assert.equal(result.zeroOrphans, false);
    assert.equal(result.orphanCheck.status, "fail");
    assert.equal(result.orphanCheck.zeroOrphans, false);
    assert.equal(result.orphanCheck.counts, null);
    assert.equal(result.runtime.stop.status, "stopped");
    assert.equal(result.runtime.finalStatus, "stopped");
    assert.deepEqual(harness.events, []);
  });
}

for (const withProbe of [false, true]) {
  test(`runAsteriskLifecycle preserves stop timeout after ready ${withProbe ? "with zero counts" : "without a probe"}`, async () => {
    const harness = createHarness(freshNamespace(), {
      signal: abortAfterReady(),
      processOptions: { exitOn: [] },
      stopTimeoutMs: 20,
      driver: { stopGraceMs: 5 },
      probes: withProbe ? { probePostCancel: () => cleanCounters() } : {},
    });
    const result = await runAsteriskLifecycle(harness.request);
    assert.equal(result.status, "fail");
    assert.equal(result.reason, "runtime_stop_failed");
    assert.equal(result.runtime.stop.reason, "stop_timeout");
    assert.equal(result.runtime.finalStatus, "failed");
    assert.deepEqual(harness.proc.calls, ["SIGTERM", "SIGKILL"]);
    assert.deepEqual(harness.events, []);
    assert.equal(result.zeroOrphans, false);
    assert.equal(result.orphanCheck.zeroOrphans, false);
    if (withProbe) {
      assert.equal(result.orphanCheck.status, "fail");
      assert.deepEqual(result.orphanCheck.reasons, ["runtime_stop_failed"]);
    } else {
      assertMissingCancelEvidence(result);
    }
  });
}

// --- 4. Version and module mismatch rejection ----------------------------

test("runAsteriskLifecycle rejects mismatched build Asterisk version before spawning or calling UA", async () => {
  const ns = freshNamespace();
  let spawnCalls = 0;
  const harness = createHarness(ns, {
    build: build(ns, { asteriskVersion: "20.0.0" }),
    driver: {
      spawn: () => {
        spawnCalls += 1;
        return new FakeProcess();
      },
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "build_rejected");
  assert.equal(result.uaCalled, false);
  assert.equal(spawnCalls, 0);
  assert.equal(result.runtime.start.build.status, "fail");
});

test("runAsteriskLifecycle rejects missing required Asterisk module during pre-start and releases process", async () => {
  const ns = freshNamespace();
  const badModules = PINS.requiredModules.filter((m) => m !== "res_pjsip.so");
  const harness = createHarness(ns, {
    driver: {
      probePreStart: () => preStart(ns, { moduleShow: badModules }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "pre_start_rejected");
  assert.equal(result.uaCalled, false);
  assert.deepEqual(harness.proc.calls, ["SIGTERM"]);
  assert.equal(result.runtime.finalStatus, "failed");
});

test("runAsteriskLifecycle rejects extra unpinned Asterisk module and wrong coreVersion", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    driver: {
      probePreStart: () =>
        preStart(ns, {
          coreVersion: "22.11.0",
          moduleShow: [...PINS.requiredModules, "res_timing_pthread.so"],
        }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "pre_start_rejected");
  assert.equal(result.uaCalled, false);
});

test("runAsteriskLifecycle rejects timed-out timingTest during pre-start and releases process", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    driver: {
      probePreStart: () =>
        preStart(ns, {
          timingTest: {
            module: PINS.requiredTimingModule,
            timeoutMs: 5000,
            waitedMs: 5000,
            timedOut: true,
            lastObserved: "timing test did not complete",
          },
        }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "pre_start_rejected");
  assert.equal(result.uaCalled, false);
  assert.deepEqual(harness.proc.calls, ["SIGTERM"]);
});

// --- 5. Residual orphan negative controls --------------------------------

for (const [label, cleanupOverride, expectedOutcome] of [
  ["openChannels after normal hangup", { openChannels: 1 }, "completed"],
  ["openBridges after interrupted abort", { openBridges: 1 }, "interrupted"],
  ["openExternalMedia after hangup", { openExternalMedia: 1 }, "completed"],
  [
    "openProviderSessions after hangup",
    { openProviderSessions: 1 },
    "completed",
  ],
  ["orphanedRecordings after hangup", { orphanedRecordings: 1 }, "completed"],
]) {
  test(`runAsteriskLifecycle fails on residual orphan (${label}) while still stopping runtime`, async () => {
    const ns = freshNamespace();
    const controller = new AbortController();
    const harness = createHarness(ns, {
      signal: controller.signal,
      ...(expectedOutcome === "interrupted"
        ? {
            onCallActive: async () => {
              controller.abort("interrupt");
            },
          }
        : {}),
      probes: {
        probePostHangup: async () =>
          postHangupRecord(ns, harness.ids, { cleanup: cleanupOverride }),
      },
    });

    const result = await runAsteriskLifecycle(harness.request);
    assert.equal(result.ok, false);
    assert.equal(result.status, "fail");
    assert.equal(result.reason, "orphan_resources_remaining");
    assert.equal(result.zeroOrphans, false);
    assert.equal(result.orphanCheck.status, "fail");
    assert.equal(result.orphanCheck.zeroOrphans, false);
    assert.equal(result.runtime.finalStatus, "stopped");
    assert.deepEqual(harness.proc.calls, ["SIGTERM"]);
  });
}

test("runAsteriskLifecycle fails on cross-run releasedResourceIds mismatch", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: {
      probePostHangup: async () =>
        postHangupRecord(ns, harness.ids, {
          releasedResourceIds: {
            channelIdHash: h("other-channel"),
            bridgeIdHash: harness.ids.bridgeIdHash,
            externalMediaIdHash: harness.ids.externalMediaIdHash,
          },
        }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.zeroOrphans, false);
  assert.equal(result.readiness.phases.postHangup.status, "fail");
  assert.equal(result.orphanCheck.zeroOrphans, false);
  assert.equal(result.orphanCheck.status, "fail");
  assert.equal(result.runtime.finalStatus, "stopped");
});

test("runAsteriskLifecycle cannot confirm cleanup after a successful stop without post-hangup evidence", async () => {
  const harness = createHarness(freshNamespace(), {
    probes: { probePostHangup: async () => undefined },
  });
  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.reason, "missing_evidence");
  assert.equal(result.runtime.finalStatus, "stopped");
  assert.equal(result.zeroOrphans, false);
  assert.equal(result.orphanCheck.zeroOrphans, false);
  assert.equal(result.orphanCheck.status, "missing_evidence");
  assert.equal(result.orphanCheck.counts, null);
});

test("runAsteriskLifecycle fails when postHangup wait times out before cleanup settles", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: {
      probePostHangup: async () =>
        postHangupRecord(ns, harness.ids, {
          wait: {
            timeoutMs: 5000,
            waitedMs: 5000,
            timedOut: true,
            lastObserved: "1 bridge still open",
          },
        }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "orphan_resources_remaining");
  assert.equal(result.zeroOrphans, false);
});

// --- 6. RTP counters negative controls -----------------------------------

test("runAsteriskLifecycle fails when RTP counters are missing", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: { probeRtpCounters: async () => undefined },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.correlation.rtp.status, "missing_evidence");
  assert.equal(result.runtime.finalStatus, "stopped");
});

test("runAsteriskLifecycle fails when uaToPbx or pbxToUa RTP stream has zero packets", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: {
      probeRtpCounters: async () =>
        rtpRecord(ns, harness.ids, {
          pbxToUa: { packets: 0, payloadBytes: 0 },
        }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "rtp_correlation_failed");
  assert.ok(result.correlation.rtp.reasons.includes("rtp_pbx_to_ua_empty"));
});

test("runAsteriskLifecycle fails when RTP externalMediaIdHash does not match ARI ExternalMedia id", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: {
      probeRtpCounters: async () =>
        rtpRecord(ns, harness.ids, {
          externalMediaIdHash: h("foreign-external-media"),
        }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "rtp_correlation_failed");
  assert.ok(
    result.correlation.rtp.reasons.includes("rtp_external_media_id_mismatch"),
  );
});

test("runAsteriskLifecycle fails when RTP payloadBytes does not match fixed 160B/packet PCMU", async () => {
  assert.equal(PCMU_PAYLOAD_BYTES_PER_PACKET, 160);
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: {
      probeRtpCounters: async () =>
        rtpRecord(ns, harness.ids, {
          uaToPbx: { packets: 120, payloadBytes: 19199 },
        }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "rtp_correlation_failed");
  assert.ok(
    result.correlation.rtp.reasons.includes(
      "rtp_ua_to_pbx_pcmu_payload_mismatch",
    ),
  );
});

test("runAsteriskLifecycle fails when uaToPbx and pbxToUa share the same ssrcHash", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: {
      probeRtpCounters: async () =>
        rtpRecord(ns, harness.ids, {
          pbxToUa: { ssrcHash: h("ssrc-ua") },
        }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "rtp_correlation_failed");
  assert.ok(result.correlation.rtp.reasons.includes("rtp_ssrc_not_distinct"));
});

// --- 7. Hangup cause & SIP correlation negative controls -----------------

test("runAsteriskLifecycle fails when hangup evidence is missing", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: { probeHangup: async () => undefined },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.correlation.hangup.status, "missing_evidence");
});

test("runAsteriskLifecycle fails when SIP hangupCause disagrees with ARI hangup cause", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: {
      probeHangup: async () =>
        hangupRecord(ns, harness.ids, {
          cause: 31,
          causeText: "Normal, unspecified",
        }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "hangup_correlation_failed");
  assert.ok(
    result.correlation.hangup.reasons.includes("hangup_cause_mismatch"),
  );
});

test("runAsteriskLifecycle rejects abnormal hangup cause on a completed call", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    ua: {
      hangupCall: async () => ({
        sip: sipRecord(harness.ids, { hangupCause: 41 }),
      }),
    },
    probes: {
      probeHangup: async () =>
        hangupRecord(ns, harness.ids, {
          cause: 41,
          causeText: "Temporary failure",
        }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "hangup_correlation_failed");
  assert.ok(
    result.correlation.hangup.reasons.includes(
      "abnormal_hangup_cause_for_completed_call",
    ),
  );
});

test("runAsteriskLifecycle rejects mismatched SIP callIdHash against ARI callIdHash", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    ua: {
      hangupCall: async () => ({
        sip: sipRecord(harness.ids, { callIdHash: h("other-sip-call") }),
      }),
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "sip_correlation_failed");
  assert.ok(
    result.correlation.sip.reasons.includes("sip_ari_call_id_mismatch"),
  );
});

test("runAsteriskLifecycle fails when SIP evidence is missing, non-monotonic, or hangup channel mismatches", async () => {
  const nsMissingSip = freshNamespace();
  const hMissingSip = createHarness(nsMissingSip, {
    ua: { hangupCall: async () => ({}) },
  });
  const resMissingSip = await runAsteriskLifecycle(hMissingSip.request);
  assert.equal(resMissingSip.ok, false);
  assert.equal(resMissingSip.status, "fail");
  assert.equal(resMissingSip.correlation.sip.status, "missing_evidence");

  const nsNonMono = freshNamespace();
  const hNonMono = createHarness(nsNonMono, {
    ua: {
      hangupCall: async () => ({
        sip: sipRecord(hNonMono.ids, { answeredMs: 300, endedMs: 250 }),
      }),
    },
  });
  const resNonMono = await runAsteriskLifecycle(hNonMono.request);
  assert.equal(resNonMono.ok, false);
  assert.equal(resNonMono.reason, "sip_correlation_failed");
  assert.ok(
    resNonMono.correlation.sip.reasons.includes("sip_timeline_non_monotonic"),
  );

  const nsChanMismatch = freshNamespace();
  const hChanMismatch = createHarness(nsChanMismatch, {
    probes: {
      probeHangup: async () =>
        hangupRecord(nsChanMismatch, hChanMismatch.ids, {
          channelIdHash: h("other-channel"),
          initiatedBy: "abort",
        }),
    },
  });
  const resChanMismatch = await runAsteriskLifecycle(hChanMismatch.request);
  assert.equal(resChanMismatch.ok, false);
  assert.equal(resChanMismatch.reason, "hangup_correlation_failed");
  assert.ok(
    resChanMismatch.correlation.hangup.reasons.includes(
      "hangup_channel_id_mismatch",
    ),
  );
  assert.ok(
    resChanMismatch.correlation.hangup.reasons.includes(
      "unexpected_abort_for_completed_call",
    ),
  );
});

// --- 8. Stop failure & exception safety controls -------------------------

test("runAsteriskLifecycle fails with runtime_stop_failed when stopRuntime times out", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    processOptions: { exitOn: [] },
    stopTimeoutMs: 20,
    driver: { stopGraceMs: 5 },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "runtime_stop_failed");
  assert.equal(result.runtime.stop.reason, "stop_timeout");
  assert.equal(result.runtime.finalStatus, "failed");
  assert.equal(result.zeroOrphans, false);
  assert.equal(result.orphanCheck.zeroOrphans, false);
  assert.equal(result.orphanCheck.status, "fail");
  assert.deepEqual(result.orphanCheck.reasons, ["runtime_stop_failed"]);
  assert.deepEqual(harness.proc.calls, ["SIGTERM", "SIGKILL"]);
});

test("runAsteriskLifecycle still runs teardown and stopRuntime when ua.startCall or ua.hangupCall throws", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    ua: {
      startCall: async () => {
        throw new Error("sip invite refused");
      },
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "ua_start_failed");
  assert.equal(result.runtime.finalStatus, "stopped");
  assert.ok(harness.events.includes("probes.teardownCall:interrupted"));
  assert.deepEqual(harness.proc.calls, ["SIGTERM"]);

  const nsHangupErr = freshNamespace();
  const hHangupErr = createHarness(nsHangupErr, {
    ua: {
      hangupCall: async () => {
        throw new Error("bye timeout");
      },
    },
  });
  const resHangupErr = await runAsteriskLifecycle(hHangupErr.request);
  assert.equal(resHangupErr.ok, false);
  assert.equal(resHangupErr.status, "fail");
  assert.equal(resHangupErr.reason, "ua_hangup_failed");
  assert.equal(resHangupErr.runtime.finalStatus, "stopped");
  assert.ok(hHangupErr.events.includes("probes.teardownCall:completed"));
  assert.ok(hHangupErr.events.includes("probes.probePostHangup"));
});

test("runAsteriskLifecycle aborts call, runs teardown, and stops runtime when probeInCall throws", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: {
      probeInCall: async () => {
        throw new Error("ari socket dropped");
      },
    },
  });

  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "probe_in_call_failed");
  assert.equal(result.callOutcome, "interrupted");
  assert.equal(result.runtime.finalStatus, "stopped");
  assert.ok(harness.events.includes("ua.abortCall"));
  assert.ok(harness.events.includes("probes.teardownCall:interrupted"));
});

// --- 9. Security, wiring validation & concurrent isolation ---------------

test("runAsteriskLifecycle refuses non-isolated environment even when signal is already aborted", async () => {
  const ns = freshNamespace();
  const controller = new AbortController();
  controller.abort("pre_aborted");
  const harness = createHarness(ns, {
    isolation: { environment: "production" },
    signal: controller.signal,
  });

  await assert.rejects(
    () => runAsteriskLifecycle(harness.request),
    (error) =>
      error.name === "EvidenceError" && error.code === "unexpected_value",
  );
  assert.deepEqual(harness.proc.calls, []);
});

test("runAsteriskLifecycle rejects malformed ua or probes adapters with EvidenceError", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns);
  await assert.rejects(
    () =>
      runAsteriskLifecycle({
        ...harness.request,
        ua: { startCall: () => {} },
      }),
    (error) => error.name === "EvidenceError",
  );
});

test("concurrent runAsteriskLifecycle invocations remain isolated across namespaces", async () => {
  const nsA = freshNamespace();
  const nsB = freshNamespace();
  const harnessA = createHarness(nsA);
  const harnessB = createHarness(nsB, {
    probes: {
      probePostHangup: async () =>
        postHangupRecord(nsB, harnessB.ids, {
          cleanup: { openBridges: 1 },
        }),
    },
  });

  const [resA, resB] = await Promise.all([
    runAsteriskLifecycle(harnessA.request),
    runAsteriskLifecycle(harnessB.request),
  ]);

  assert.equal(resA.ok, true);
  assert.equal(resA.status, "pass");
  assert.equal(resA.zeroOrphans, true);
  assert.equal(resA.runtime.finalStatus, "stopped");

  assert.equal(resB.ok, false);
  assert.equal(resB.status, "fail");
  assert.equal(resB.reason, "orphan_resources_remaining");
  assert.equal(resB.runtime.finalStatus, "stopped");
  assert.deepEqual(harnessA.proc.calls, ["SIGTERM"]);
  assert.deepEqual(harnessB.proc.calls, ["SIGTERM"]);
});

// --- 10. Standalone verifyLifecycleEvidence pure data checks -------------

test("verifyLifecycleEvidence passes for complete correlated records and rejects missing or malformed ones", () => {
  const ns = freshNamespace();
  const valid = fullEvidenceRecord(ns);
  const passed = verifyLifecycleEvidence(valid);
  assert.equal(passed.ok, true);
  assert.equal(passed.status, "pass");
  assert.equal(passed.correlation.status, "pass");
  assert.equal(passed.orphanCheck.zeroOrphans, true);

  const idsInterrupted = makeIds(`${ns}-int`);
  const passedInterrupted = verifyLifecycleEvidence({
    ...fullEvidenceRecord(ns, {
      callOutcome: "interrupted",
      inCall: inCallRecord(ns, idsInterrupted),
      postHangup: postHangupRecord(ns, idsInterrupted),
      sip: sipRecord(idsInterrupted, { hangupCause: 31 }),
      rtp: rtpRecord(ns, idsInterrupted),
      hangup: hangupRecord(ns, idsInterrupted, {
        cause: 31,
        causeText: "Normal, unspecified",
        initiatedBy: "abort",
      }),
    }),
  });
  assert.equal(passedInterrupted.ok, true);
  assert.equal(passedInterrupted.status, "pass");

  const missingRtp = { ...valid };
  delete missingRtp.rtp;
  const blocked = verifyLifecycleEvidence(missingRtp);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.correlation.rtp.status, "missing_evidence");

  const failBeatsBlocked = {
    ...valid,
    postHangup: postHangupRecord(ns, makeIds(ns), {
      cleanup: { openBridges: 1 },
    }),
  };
  delete failBeatsBlocked.build;
  const failed = verifyLifecycleEvidence(failBeatsBlocked);
  assert.equal(failed.ok, false);
  assert.equal(failed.status, "fail");

  assert.throws(
    () => verifyLifecycleEvidence({ ...valid, candidateSha: "bad" }),
    (error) => error.name === "EvidenceError",
  );
  assert.throws(
    () => verifyLifecycleEvidence({ ...valid, callOutcome: "cancelled" }),
    (error) => error.name === "EvidenceError",
  );
});
