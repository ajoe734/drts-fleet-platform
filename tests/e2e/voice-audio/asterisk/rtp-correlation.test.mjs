import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { artifactRef, digestBytes } from "../evidence/format.mjs";
import {
  NORMAL_CLEARING_CAUSE,
  PCMU_PAYLOAD_BYTES_PER_PACKET,
  runAsteriskLifecycle,
  verifyLifecycleEvidence,
} from "./lifecycle.mjs";
import { PINS } from "./readiness.mjs";

function h(label) {
  return digestBytes(Buffer.from(label));
}
const sha = (label) => h(label).slice(0, 40);
const artifact = (label) => artifactRef(h(label));

let seq = 0;
function freshNamespace() {
  seq += 1;
  return h(`rtp-corr-ns-${seq}-${Math.random()}`);
}

let nextPid = 5000;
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

function inCallRecord(runNamespaceHash, ids) {
  const { ari } = observationRecord(runNamespaceHash, ids);
  const { channelEndedMs, timeline } = channelEndRecord(runNamespaceHash, ids);
  return { runNamespaceHash, ari: { ...ari, channelEndedMs, timeline } };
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
  const { ids = makeIds(ns), ...rest } = overrides;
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
    ...rest,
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
      return postHangupRecord(ns, ids);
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
      ua,
      probes,
      ...(overrides.signal ? { signal: overrides.signal } : {}),
      ...(overrides.onCallActive
        ? { onCallActive: overrides.onCallActive }
        : {}),
    },
  };
}

// --- 1. Exact task-brief gap regressions (PCMU payload & distinct SSRC) ----

test("PCMU_PAYLOAD_BYTES_PER_PACKET is fixed at 160 bytes per packet", () => {
  assert.equal(PCMU_PAYLOAD_BYTES_PER_PACKET, 160);
});

for (const [label, rtpOverrides, expectedReasons] of [
  [
    "uaToPbx 120 packets with 19199 bytes (-1 byte)",
    { uaToPbx: { packets: 120, payloadBytes: 19199 } },
    ["rtp_ua_to_pbx_pcmu_payload_mismatch"],
  ],
  [
    "uaToPbx 120 packets with 19201 bytes (+1 byte)",
    { uaToPbx: { packets: 120, payloadBytes: 19201 } },
    ["rtp_ua_to_pbx_pcmu_payload_mismatch"],
  ],
  [
    "uaToPbx 120 packets with 19360 bytes (+1 packet)",
    { uaToPbx: { packets: 120, payloadBytes: 19360 } },
    ["rtp_ua_to_pbx_pcmu_payload_mismatch"],
  ],
  [
    "pbxToUa 118 packets with 18879 bytes (-1 byte)",
    { pbxToUa: { packets: 118, payloadBytes: 18879 } },
    ["rtp_pbx_to_ua_pcmu_payload_mismatch"],
  ],
  [
    "pbxToUa 118 packets with 18881 bytes (+1 byte)",
    { pbxToUa: { packets: 118, payloadBytes: 18881 } },
    ["rtp_pbx_to_ua_pcmu_payload_mismatch"],
  ],
  [
    "pbxToUa 118 packets with 19040 bytes (+1 packet)",
    { pbxToUa: { packets: 118, payloadBytes: 19040 } },
    ["rtp_pbx_to_ua_pcmu_payload_mismatch"],
  ],
  [
    "identical ssrcHash across uaToPbx and pbxToUa",
    { pbxToUa: { ssrcHash: h("ssrc-ua") } },
    ["rtp_ssrc_not_distinct"],
  ],
]) {
  test(`rejects ${label} in both verifyLifecycleEvidence and runAsteriskLifecycle`, async () => {
    const nsVerify = freshNamespace();
    const idsVerify = makeIds(nsVerify);
    const verified = verifyLifecycleEvidence(
      fullEvidenceRecord(nsVerify, {
        ids: idsVerify,
        rtp: rtpRecord(nsVerify, idsVerify, rtpOverrides),
      }),
    );
    assert.equal(verified.ok, false);
    assert.equal(verified.status, "fail");
    assert.equal(verified.correlation.status, "fail");
    assert.equal(verified.correlation.rtp.status, "fail");
    assert.deepEqual(verified.correlation.rtp.reasons, expectedReasons);
    assert.equal(verified.orphanCheck.zeroOrphans, true);

    const nsRun = freshNamespace();
    const harness = createHarness(nsRun, {
      probes: {
        probeRtpCounters: async () =>
          rtpRecord(nsRun, harness.ids, rtpOverrides),
      },
    });
    const ran = await runAsteriskLifecycle(harness.request);
    assert.equal(ran.ok, false);
    assert.equal(ran.status, "fail");
    assert.equal(ran.reason, "rtp_correlation_failed");
    assert.equal(ran.correlation.status, "fail");
    assert.equal(ran.correlation.rtp.status, "fail");
    assert.deepEqual(ran.correlation.rtp.reasons, expectedReasons);
    assert.equal(ran.zeroOrphans, true);
    assert.equal(ran.runtime.finalStatus, "stopped");
    assert.deepEqual(harness.proc.calls, ["SIGTERM"]);
  });
}

// --- 2. lostPackets semantics & safe-integer boundary ----------------------

for (const [label, rtpOverrides] of [
  [
    "non-zero lostPackets matching evidence/validate.mjs style counts",
    {
      uaToPbx: { packets: 24, payloadBytes: 3840, lostPackets: 1 },
      pbxToUa: { packets: 19, payloadBytes: 3040, lostPackets: 2 },
    },
  ],
  [
    "minimum single packet per direction with zero loss",
    {
      uaToPbx: { packets: 1, payloadBytes: 160, lostPackets: 0 },
      pbxToUa: { packets: 1, payloadBytes: 160, lostPackets: 0 },
    },
  ],
  [
    "minimum single packet per direction with non-zero loss",
    {
      uaToPbx: { packets: 1, payloadBytes: 160, lostPackets: 10 },
      pbxToUa: { packets: 1, payloadBytes: 160, lostPackets: 10 },
    },
  ],
]) {
  test(`accepts ${label} in both verifyLifecycleEvidence and runAsteriskLifecycle`, async () => {
    const nsVerify = freshNamespace();
    const idsVerify = makeIds(nsVerify);
    const verified = verifyLifecycleEvidence(
      fullEvidenceRecord(nsVerify, {
        ids: idsVerify,
        rtp: rtpRecord(nsVerify, idsVerify, rtpOverrides),
      }),
    );
    assert.equal(verified.ok, true);
    assert.equal(verified.status, "pass");
    assert.equal(verified.correlation.rtp.status, "pass");
    assert.deepEqual(verified.correlation.rtp.reasons, []);

    const nsRun = freshNamespace();
    const harness = createHarness(nsRun, {
      probes: {
        probeRtpCounters: async () =>
          rtpRecord(nsRun, harness.ids, rtpOverrides),
      },
    });
    const ran = await runAsteriskLifecycle(harness.request);
    assert.equal(ran.ok, true);
    assert.equal(ran.status, "pass");
    assert.equal(ran.reason, null);
    assert.equal(ran.correlation.rtp.status, "pass");
    assert.equal(ran.zeroOrphans, true);
    assert.equal(ran.runtime.finalStatus, "stopped");
  });
}

for (const [label, rtpOverrides, expectedReasons] of [
  [
    "uaToPbx lostPackets=120 substituting for packets=0, payloadBytes=0",
    { uaToPbx: { packets: 0, payloadBytes: 0, lostPackets: 120 } },
    ["rtp_ua_to_pbx_empty"],
  ],
  [
    "pbxToUa lostPackets=118 substituting for packets=0, payloadBytes=0",
    { pbxToUa: { packets: 0, payloadBytes: 0, lostPackets: 118 } },
    ["rtp_pbx_to_ua_empty"],
  ],
  [
    "uaToPbx packets=0 with payloadBytes=19200 and lostPackets=120",
    { uaToPbx: { packets: 0, payloadBytes: 19200, lostPackets: 120 } },
    ["rtp_ua_to_pbx_empty", "rtp_ua_to_pbx_pcmu_payload_mismatch"],
  ],
  [
    "pbxToUa packets=0 with payloadBytes=18880 and lostPackets=118",
    { pbxToUa: { packets: 0, payloadBytes: 18880, lostPackets: 118 } },
    ["rtp_pbx_to_ua_empty", "rtp_pbx_to_ua_pcmu_payload_mismatch"],
  ],
  [
    "uaToPbx folding lostPackets into payloadBytes ((100 + 20) * 160)",
    { uaToPbx: { packets: 100, lostPackets: 20, payloadBytes: 19200 } },
    ["rtp_ua_to_pbx_pcmu_payload_mismatch"],
  ],
  [
    "pbxToUa folding lostPackets into payloadBytes ((100 + 18) * 160)",
    { pbxToUa: { packets: 100, lostPackets: 18, payloadBytes: 18880 } },
    ["rtp_pbx_to_ua_pcmu_payload_mismatch"],
  ],
  [
    "uaToPbx positive packets with zero payloadBytes",
    { uaToPbx: { packets: 120, payloadBytes: 0, lostPackets: 0 } },
    ["rtp_ua_to_pbx_empty", "rtp_ua_to_pbx_pcmu_payload_mismatch"],
  ],
  [
    "pbxToUa positive packets with zero payloadBytes",
    { pbxToUa: { packets: 118, payloadBytes: 0, lostPackets: 0 } },
    ["rtp_pbx_to_ua_empty", "rtp_pbx_to_ua_pcmu_payload_mismatch"],
  ],
]) {
  test(`rejects ${label} in both entry points`, async () => {
    const nsVerify = freshNamespace();
    const idsVerify = makeIds(nsVerify);
    const verified = verifyLifecycleEvidence(
      fullEvidenceRecord(nsVerify, {
        ids: idsVerify,
        rtp: rtpRecord(nsVerify, idsVerify, rtpOverrides),
      }),
    );
    assert.equal(verified.ok, false);
    assert.equal(verified.status, "fail");
    assert.equal(verified.correlation.rtp.status, "fail");
    assert.deepEqual(verified.correlation.rtp.reasons, expectedReasons);

    const nsRun = freshNamespace();
    const harness = createHarness(nsRun, {
      probes: {
        probeRtpCounters: async () =>
          rtpRecord(nsRun, harness.ids, rtpOverrides),
      },
    });
    const ran = await runAsteriskLifecycle(harness.request);
    assert.equal(ran.ok, false);
    assert.equal(ran.status, "fail");
    assert.equal(ran.reason, "rtp_correlation_failed");
    assert.deepEqual(ran.correlation.rtp.reasons, expectedReasons);
    assert.equal(ran.zeroOrphans, true);
    assert.equal(ran.runtime.finalStatus, "stopped");
  });
}

test("safe-integer boundary uses exact BigInt arithmetic without overflow", async () => {
  const maxSafePackets = Math.floor(
    Number.MAX_SAFE_INTEGER / PCMU_PAYLOAD_BYTES_PER_PACKET,
  );
  const maxSafeBytes = maxSafePackets * PCMU_PAYLOAD_BYTES_PER_PACKET;

  const nsPass = freshNamespace();
  const idsPass = makeIds(nsPass);
  const passed = verifyLifecycleEvidence(
    fullEvidenceRecord(nsPass, {
      ids: idsPass,
      rtp: rtpRecord(nsPass, idsPass, {
        uaToPbx: { packets: maxSafePackets, payloadBytes: maxSafeBytes },
      }),
    }),
  );
  assert.equal(passed.ok, true);
  assert.equal(passed.status, "pass");

  const nsFail = freshNamespace();
  const idsFail = makeIds(nsFail);
  const failed = verifyLifecycleEvidence(
    fullEvidenceRecord(nsFail, {
      ids: idsFail,
      rtp: rtpRecord(nsFail, idsFail, {
        uaToPbx: {
          packets: maxSafePackets + 1,
          payloadBytes: Number.MAX_SAFE_INTEGER,
        },
      }),
    }),
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.status, "fail");
  assert.deepEqual(failed.correlation.rtp.reasons, [
    "rtp_ua_to_pbx_pcmu_payload_mismatch",
  ]);
});

// --- 3. Missing vs contradictory verdicts & failure precedence -------------

test("missing RTP evidence remains distinct from contradictory RTP evidence", async () => {
  const nsMissing = freshNamespace();
  const missingRecord = fullEvidenceRecord(nsMissing);
  delete missingRecord.rtp;
  const vMissing = verifyLifecycleEvidence(missingRecord);
  assert.equal(vMissing.ok, false);
  assert.equal(vMissing.status, "blocked");
  assert.equal(vMissing.correlation.rtp.status, "missing_evidence");
  assert.deepEqual(vMissing.correlation.rtp.reasons, ["missing_rtp_counters"]);

  const nsMissingRun = freshNamespace();
  const hMissing = createHarness(nsMissingRun, {
    probes: { probeRtpCounters: async () => undefined },
  });
  const rMissing = await runAsteriskLifecycle(hMissing.request);
  assert.equal(rMissing.ok, false);
  assert.equal(rMissing.status, "fail");
  assert.equal(rMissing.reason, "missing_evidence");
  assert.equal(rMissing.correlation.rtp.status, "missing_evidence");
  assert.deepEqual(rMissing.correlation.rtp.reasons, ["missing_rtp_counters"]);

  const nsContra = freshNamespace();
  const idsContra = makeIds(nsContra);
  const vContra = verifyLifecycleEvidence(
    fullEvidenceRecord(nsContra, {
      ids: idsContra,
      rtp: rtpRecord(nsContra, idsContra, {
        uaToPbx: { packets: 120, payloadBytes: 19199 },
      }),
    }),
  );
  assert.equal(vContra.ok, false);
  assert.equal(vContra.status, "fail");
  assert.equal(vContra.correlation.rtp.status, "fail");

  const nsContraRun = freshNamespace();
  const hContra = createHarness(nsContraRun, {
    probes: {
      probeRtpCounters: async () =>
        rtpRecord(nsContraRun, hContra.ids, {
          pbxToUa: { ssrcHash: h("ssrc-ua") },
        }),
    },
  });
  const rContra = await runAsteriskLifecycle(hContra.request);
  assert.equal(rContra.ok, false);
  assert.equal(rContra.status, "fail");
  assert.equal(rContra.reason, "rtp_correlation_failed");
  assert.equal(rContra.correlation.rtp.status, "fail");
});

test("contradictory RTP outranks missing build/hangup while yielding to orphan and SIP failures", async () => {
  const nsFailBeatsBlocked = freshNamespace();
  const idsFailBeatsBlocked = makeIds(nsFailBeatsBlocked);
  const failBeatsBlockedRecord = fullEvidenceRecord(nsFailBeatsBlocked, {
    ids: idsFailBeatsBlocked,
    rtp: rtpRecord(nsFailBeatsBlocked, idsFailBeatsBlocked, {
      pbxToUa: { ssrcHash: h("ssrc-ua") },
    }),
  });
  delete failBeatsBlockedRecord.build;
  const vFailBeatsBlocked = verifyLifecycleEvidence(failBeatsBlockedRecord);
  assert.equal(vFailBeatsBlocked.status, "fail");
  assert.equal(vFailBeatsBlocked.readiness.status, "blocked");
  assert.deepEqual(vFailBeatsBlocked.correlation.rtp.reasons, [
    "rtp_ssrc_not_distinct",
  ]);

  const nsRtpBeatsMissing = freshNamespace();
  const hRtpBeatsMissing = createHarness(nsRtpBeatsMissing, {
    probes: {
      probeRtpCounters: async () =>
        rtpRecord(nsRtpBeatsMissing, hRtpBeatsMissing.ids, {
          uaToPbx: { packets: 120, payloadBytes: 19199 },
        }),
      probeHangup: async () => undefined,
    },
  });
  const rRtpBeatsMissing = await runAsteriskLifecycle(hRtpBeatsMissing.request);
  assert.equal(rRtpBeatsMissing.status, "fail");
  assert.equal(rRtpBeatsMissing.reason, "rtp_correlation_failed");
  assert.equal(rRtpBeatsMissing.correlation.hangup.status, "missing_evidence");

  const nsOrphanWins = freshNamespace();
  const hOrphanWins = createHarness(nsOrphanWins, {
    probes: {
      probeRtpCounters: async () =>
        rtpRecord(nsOrphanWins, hOrphanWins.ids, {
          pbxToUa: { ssrcHash: h("ssrc-ua") },
        }),
      probePostHangup: async () =>
        postHangupRecord(nsOrphanWins, hOrphanWins.ids, {
          cleanup: { openChannels: 1 },
        }),
    },
  });
  const rOrphanWins = await runAsteriskLifecycle(hOrphanWins.request);
  assert.equal(rOrphanWins.status, "fail");
  assert.equal(rOrphanWins.reason, "orphan_resources_remaining");
  assert.equal(rOrphanWins.zeroOrphans, false);
  assert.equal(rOrphanWins.correlation.rtp.status, "fail");
  assert.deepEqual(rOrphanWins.correlation.rtp.reasons, [
    "rtp_ssrc_not_distinct",
  ]);

  const nsSipWins = freshNamespace();
  const hSipWins = createHarness(nsSipWins, {
    ua: {
      hangupCall: async () => ({
        sip: sipRecord(hSipWins.ids, { callIdHash: h("foreign-sip-call") }),
      }),
    },
    probes: {
      probeRtpCounters: async () =>
        rtpRecord(nsSipWins, hSipWins.ids, {
          uaToPbx: { packets: 120, payloadBytes: 19199 },
        }),
    },
  });
  const rSipWins = await runAsteriskLifecycle(hSipWins.request);
  assert.equal(rSipWins.status, "fail");
  assert.equal(rSipWins.reason, "sip_correlation_failed");
  assert.ok(
    rSipWins.correlation.sip.reasons.includes("sip_ari_call_id_mismatch"),
  );
  assert.deepEqual(rSipWins.correlation.rtp.reasons, [
    "rtp_ua_to_pbx_pcmu_payload_mismatch",
    "rtp_sip_call_id_mismatch",
  ]);
});

test("compound RTP violations preserve all existing ID correlation reasons alongside PCMU and SSRC checks", () => {
  const ns = freshNamespace();
  const ids = makeIds(ns);
  const result = verifyLifecycleEvidence(
    fullEvidenceRecord(ns, {
      ids,
      rtp: rtpRecord(ns, ids, {
        callIdHash: h("other-call"),
        channelIdHash: h("other-channel"),
        externalMediaIdHash: h("other-media"),
        uaToPbx: { packets: 120, payloadBytes: 19199 },
        pbxToUa: { ssrcHash: h("ssrc-ua") },
      }),
    }),
  );
  assert.equal(result.ok, false);
  assert.equal(result.status, "fail");
  assert.equal(result.correlation.rtp.status, "fail");
  assert.deepEqual(result.correlation.rtp.reasons, [
    "rtp_ua_to_pbx_pcmu_payload_mismatch",
    "rtp_ssrc_not_distinct",
    "rtp_call_id_mismatch",
    "rtp_channel_id_mismatch",
    "rtp_external_media_id_mismatch",
    "rtp_sip_call_id_mismatch",
  ]);
});

// --- 4. Normal & interrupted lifecycle regressions -------------------------

test("normal completed lifecycle with distinct SSRCs, exact PCMU payloads, and packet loss preserves correlation and zero orphans", async () => {
  const ns = freshNamespace();
  const harness = createHarness(ns, {
    probes: {
      probeRtpCounters: async () => {
        harness.events.push("probes.probeRtpCounters");
        return rtpRecord(ns, harness.ids, {
          uaToPbx: { packets: 24, payloadBytes: 3840, lostPackets: 1 },
          pbxToUa: { packets: 19, payloadBytes: 3040, lostPackets: 2 },
        });
      },
    },
  });
  const result = await runAsteriskLifecycle(harness.request);
  assert.equal(result.ok, true);
  assert.equal(result.status, "pass");
  assert.equal(result.callOutcome, "completed");
  assert.equal(result.correlation.status, "pass");
  assert.deepEqual(result.correlation.resourceIds, {
    channelIdHash: harness.ids.channelIdHash,
    bridgeIdHash: harness.ids.bridgeIdHash,
    externalMediaIdHash: harness.ids.externalMediaIdHash,
  });
  assert.equal(result.zeroOrphans, true);
  assert.equal(result.runtime.finalStatus, "stopped");
  assert.deepEqual(harness.proc.calls, ["SIGTERM"]);
  assert.deepEqual(harness.events, [
    "ua.startCall",
    "probes.probeInCall",
    "ua.hangupCall",
    "probes.teardownCall:completed",
    "probes.probeRtpCounters",
    "probes.probeHangup",
    "probes.probePostHangup",
    "probes.probeChannelEnd",
  ]);
});

test("interrupted lifecycle passes with valid RTP and fails cleanly on identical SSRC or PCMU mismatch", async () => {
  const nsPass = freshNamespace();
  const ctrlPass = new AbortController();
  const hPass = createHarness(nsPass, {
    signal: ctrlPass.signal,
    onCallActive: async () => {
      ctrlPass.abort("operator_interrupt");
    },
    probes: {
      probeRtpCounters: async () =>
        rtpRecord(nsPass, hPass.ids, {
          uaToPbx: { packets: 24, payloadBytes: 3840, lostPackets: 1 },
          pbxToUa: { packets: 19, payloadBytes: 3040, lostPackets: 1 },
        }),
    },
  });
  const resPass = await runAsteriskLifecycle(hPass.request);
  assert.equal(resPass.ok, true);
  assert.equal(resPass.status, "pass");
  assert.equal(resPass.callOutcome, "interrupted");
  assert.equal(resPass.zeroOrphans, true);
  assert.equal(resPass.runtime.finalStatus, "stopped");
  assert.ok(hPass.events.includes("ua.abortCall"));
  assert.ok(hPass.events.includes("probes.teardownCall:interrupted"));

  for (const [rtpOverrides, expectedReason] of [
    [{ pbxToUa: { ssrcHash: h("ssrc-ua") } }, "rtp_ssrc_not_distinct"],
    [
      { uaToPbx: { packets: 120, payloadBytes: 19199 } },
      "rtp_ua_to_pbx_pcmu_payload_mismatch",
    ],
  ]) {
    const nsFail = freshNamespace();
    const ctrlFail = new AbortController();
    const hFail = createHarness(nsFail, {
      signal: ctrlFail.signal,
      onCallActive: async () => {
        ctrlFail.abort("operator_interrupt");
      },
      probes: {
        probeRtpCounters: async () =>
          rtpRecord(nsFail, hFail.ids, rtpOverrides),
      },
    });
    const resFail = await runAsteriskLifecycle(hFail.request);
    assert.equal(resFail.ok, false);
    assert.equal(resFail.status, "fail");
    assert.equal(resFail.reason, "rtp_correlation_failed");
    assert.equal(resFail.callOutcome, "interrupted");
    assert.deepEqual(resFail.correlation.rtp.reasons, [expectedReason]);
    assert.equal(resFail.zeroOrphans, true);
    assert.equal(resFail.runtime.finalStatus, "stopped");
    assert.deepEqual(hFail.proc.calls, ["SIGTERM"]);
    assert.ok(hFail.events.includes("ua.abortCall"));
    assert.ok(hFail.events.includes("probes.teardownCall:interrupted"));
  }
});
