import assert from "node:assert/strict";
import test from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestBytes,
} from "../evidence/format.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import {
  PCMU_SILENCE_BYTE,
  analyzeBidirectionalCall,
  analyzeTrackPackets,
} from "../rtp/track-analysis.mjs";
import { buildTrackEvidence } from "../rtp/track-evidence.mjs";
import {
  assessRtpFaultMedia,
  RTP_SOURCE_BY_DIRECTION,
  verifyBidirectionalRtpCapture,
} from "./fault-media-evidence.mjs";
import { assessRecovery, scheduleFaults } from "./fault-policy.mjs";

const SEQ_MOD = 0x10000;
const TS_MOD = 0x100000000;
const PACKET_SPACING_MS = 20;
const SAMPLES_PER_PACKET = 160;
const BASE_SEQ = 1000;
const BASE_TS = 500000;
const CALLER_SSRC = 1111;
const CALLEE_SSRC = 2222;
const NOW_MS = 400;

const RUN_KEY = Buffer.alloc(32, 7);
const id = createCorrelationHasher(RUN_KEY);
const RUN_NAMESPACE_HASH = id("ns", "fault-media-evidence");
const CALL_ID_HASH = id("call", "primary");
const OTHER_CALL_ID_HASH = id("call", "other");
const SESSION_ID_HASH = id("session", "primary");
const OTHER_SESSION_ID_HASH = id("session", "other");
const CHANNEL_ID_HASH = id("channel", "primary");
const OTHER_CHANNEL_ID_HASH = id("channel", "other");
const EXTERNAL_MEDIA_ID_HASH = id("external", "primary");
const BRIDGE_ID_HASH = id("bridge", "primary");
const PROVIDER_SESSION_ID_HASH = id("provider", "primary");
const RESPONSE_ID_HASH = id("response", "primary");

const SCOPE = Object.freeze({
  callIdHash: CALL_ID_HASH,
  sessionIdHash: SESSION_ID_HASH,
  generation: 3,
});
const OFFICIAL_TRACK_EVIDENCE_PROVENANCE = Object.freeze({
  runKey: RUN_KEY,
  runNamespaceHash: RUN_NAMESPACE_HASH,
  externalMediaIdHash: EXTERNAL_MEDIA_ID_HASH,
  rtpTraceSha256: digestBytes(Buffer.from("rtp")),
});

function callerByteAt(pos) {
  return 0x20 + (pos % 0x40);
}

function calleeByteAt(pos) {
  return 0xa0 + (pos % 0x40);
}

function buildTrack(
  direction,
  {
    count = 12,
    ssrc = direction === "caller" ? CALLER_SSRC : CALLEE_SSRC,
    baseSeq = BASE_SEQ,
    baseTs = BASE_TS,
    byteAt = direction === "caller" ? callerByteAt : calleeByteAt,
    callIdHash = CALL_ID_HASH,
    channelIdHash = CHANNEL_ID_HASH,
    sessionIdHash = SESSION_ID_HASH,
    generation = SCOPE.generation,
    source = RTP_SOURCE_BY_DIRECTION[direction],
  } = {},
) {
  return Array.from({ length: count }, (_, pos) => {
    const packet = {
      direction,
      source,
      callIdHash,
      channelIdHash,
      ssrc,
      payloadType: 0,
      sequenceNumber: (baseSeq + pos) % SEQ_MOD,
      timestamp: (baseTs + pos * SAMPLES_PER_PACKET) % TS_MOD,
      arrivalMs: pos * PACKET_SPACING_MS,
      payload: new Uint8Array(SAMPLES_PER_PACKET).fill(byteAt(pos)),
    };
    if (sessionIdHash !== undefined) packet.sessionIdHash = sessionIdHash;
    if (generation !== undefined) packet.generation = generation;
    return packet;
  });
}

function mergePackets(callerPackets, calleePackets) {
  return [...callerPackets, ...calleePackets].sort(
    (a, b) =>
      a.arrivalMs - b.arrivalMs ||
      (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
  );
}

function clonePacket(packet) {
  return {
    ...packet,
    payload: new Uint8Array(packet.payload),
  };
}

function applyLoss(packets, startPos, dropCount = 2) {
  return packets
    .filter((_, idx) => idx < startPos || idx >= startPos + dropCount)
    .map(clonePacket);
}

function applyJitter(packets, startPos, offsetsMs = [10, -4, 6]) {
  return packets.map((packet, idx) => {
    const copy = clonePacket(packet);
    const offsetIdx = idx - startPos;
    if (offsetIdx >= 0 && offsetIdx < offsetsMs.length) {
      copy.arrivalMs += offsetsMs[offsetIdx];
    }
    return copy;
  });
}

function applyReorder(packets, startPos, lateOffsetMs = 10) {
  const mutated = packets.map(clonePacket);
  const late = mutated[startPos];
  const next = mutated[startPos + 1];
  late.arrivalMs = next.arrivalMs + lateOffsetMs;
  mutated[startPos] = next;
  mutated[startPos + 1] = late;
  return mutated;
}

function buildCapture(callerPackets, calleePackets, overrides = {}) {
  return {
    callIdHash: SCOPE.callIdHash,
    sessionIdHash: SCOPE.sessionIdHash,
    generation: SCOPE.generation,
    channelIdHash: CHANNEL_ID_HASH,
    packets: mergePackets(callerPackets, calleePackets),
    ...overrides,
  };
}

function buildPlan(kind, direction = "caller", overrides = {}) {
  return {
    ...SCOPE,
    seed: `media-${kind}-${direction}`,
    operationRef: "operation-media",
    startedAtMs: 40,
    triggerTimeoutMs: 60,
    recoveryTimeoutMs: 220,
    cleanupTimeoutMs: 80,
    faults: [kind],
    handoff: null,
    mediaWindow: 1,
    direction,
    channelIdHash: CHANNEL_ID_HASH,
    ...overrides,
  };
}

function triggerFor(kind, direction = "caller", planOverrides = {}) {
  const plan = buildPlan(kind, direction, planOverrides);
  const event = {
    ...SCOPE,
    eventId: `${direction}-rtp-2`,
    type: "rtp_frame",
    direction,
    channelIdHash: plan.channelIdHash,
    source: RTP_SOURCE_BY_DIRECTION[direction],
    atMs: 40,
  };
  const [trigger] = scheduleFaults(plan, [event], NOW_MS);
  assert.equal(trigger.status, "triggered");
  return trigger;
}

function buildBooking(operationRef) {
  return {
    action: "create_owned_order",
    intentId: "intent-media",
    operationRef,
    confirmationId: "confirm-media",
    proposalVersion: 1,
    draftVersion: 1,
    receiptId: "receipt-media",
    receiptVersion: 1,
    orderId: "order-media",
    orderVersion: 1,
    dispatchWorkId: "dispatch-media",
    qualificationSha256: "3".repeat(64),
    requirementsSha256: "4".repeat(64),
    callState: "awaiting_dispatch",
    hangup: null,
  };
}

function buildObserved(
  trigger,
  {
    direction = "caller",
    mediaCapture,
    faultOverrides = {},
    recoveryOverrides = {},
    cleanupOverrides = {},
  } = {},
) {
  const booking = buildBooking(trigger.operationRef);
  const faultType =
    trigger.kind === "rtp_loss"
      ? "packet_loss"
      : trigger.kind === "rtp_jitter"
        ? "packet_jitter"
        : "packet_reorder";
  return {
    confirmation: {
      ...SCOPE,
      confirmationId: booking.confirmationId,
      proposalVersion: booking.proposalVersion,
      decision: "confirm",
      playbackGeneration: 1,
      atMs: 10,
      expiresMs: 30,
    },
    before: {
      ...SCOPE,
      atMs: 20,
      playbackGeneration: 1,
      booking,
    },
    fault: {
      ...SCOPE,
      atMs: trigger.triggeredAtMs + 20,
      triggerId: trigger.triggerId,
      type: faultType,
      direction,
      ...faultOverrides,
    },
    recovery: {
      ...SCOPE,
      type: "audio_resumed",
      triggerId: trigger.triggerId,
      direction,
      atMs: trigger.triggeredAtMs + 140,
      echoAssessment: "checked_non_echo",
      booking: structuredClone(booking),
      commands: [
        {
          callIdHash: SCOPE.callIdHash,
          commandId: booking.receiptId,
          intentId: booking.intentId,
          action: booking.action,
          status: "succeeded",
          orderId: booking.orderId,
          resultVersion: booking.receiptVersion,
        },
      ],
      durableCommitCount: 1,
      unexpectedWrites: 0,
      handoff: null,
      ...recoveryOverrides,
    },
    cleanup: {
      callIdHash: SCOPE.callIdHash,
      atMs: trigger.triggeredAtMs + 160,
      openChannels: 0,
      openBridges: 0,
      openExternalMedia: 0,
      openProviderSessions: 0,
      orphanedFixtures: 0,
      orphanedOffers: 0,
      orphanedRecordings: 0,
      ...cleanupOverrides,
    },
    ...(mediaCapture !== undefined ? { mediaCapture } : {}),
  };
}

function buildOfficialTrackEvidence(packets) {
  const store = (data) => artifactRef(digestBytes(data));
  const trace = (label) => store(Buffer.from(label));
  const { tracks } = analyzeBidirectionalCall(packets);
  const callerPackets = packets.filter((p) => p.direction === "caller");
  const calleePackets = packets.filter((p) => p.direction === "callee");
  const makeCounters = (track) => ({
    packets: track.analysis.receivedPacketCount,
    payloadBytes: track.analysis.receivedPacketCount * SAMPLES_PER_PACKET,
    lostPackets: track.analysis.lostPacketCount,
    jitterUs: Math.round(track.analysis.jitterMs * 1000),
    ssrcHash: id("ssrc", String(track.analysis.ssrc)),
  });
  const makeSpan = (dirPackets, track) => {
    const first = dirPackets[0];
    const tsAt = (seq) =>
      (first.timestamp + (seq - first.sequenceNumber) * SAMPLES_PER_PACKET) >>>
      0;
    return {
      firstSequence: track.analysis.minSequence & 0xffff,
      lastSequence: track.analysis.maxSequence & 0xffff,
      firstTimestamp: tsAt(track.analysis.minSequence),
      lastTimestamp: tsAt(track.analysis.maxSequence),
    };
  };
  const rtp = {
    runNamespaceHash: RUN_NAMESPACE_HASH,
    callIdHash: CALL_ID_HASH,
    channelIdHash: CHANNEL_ID_HASH,
    externalMediaIdHash: EXTERNAL_MEDIA_ID_HASH,
    trace: trace("rtp"),
    uaToPbx: makeCounters(tracks.caller),
    pbxToUa: makeCounters(tracks.callee),
  };
  const makeRefs = (track, source, counters, startedMs, span) => {
    const wav = store(track.wavBytes);
    return {
      source,
      wav,
      trace: store(
        manifestBytes({
          runNamespaceHash: RUN_NAMESPACE_HASH,
          callIdHash: CALL_ID_HASH,
          channelIdHash: CHANNEL_ID_HASH,
          externalMediaIdHash: EXTERNAL_MEDIA_ID_HASH,
          rtpTraceSha256: rtp.trace.sha256,
          source,
          captureStartedMs: startedMs,
          ...counters,
          ...span,
          wavSha256: wav.sha256,
        }),
      ),
    };
  };
  const callerStart = callerPackets[0].arrivalMs;
  const calleeStart = calleePackets[0].arrivalMs;
  const adjustedPackets = packets.map((p) => ({ ...p }));
  const media = {
    callIdHash: CALL_ID_HASH,
    inputs: [
      {
        source: "synthetic_tts",
        wav: trace("input"),
        transcoded: trace("pcmu"),
        encoding: "PCMU_8000_MONO_20MS",
        provenance: trace("provenance"),
        transcodeProfileSha256: id("profile", "pcmu"),
      },
    ],
    caller: makeRefs(
      tracks.caller,
      "ua_to_pbx_rtp",
      rtp.uaToPbx,
      callerStart,
      makeSpan(callerPackets, tracks.caller),
    ),
    assistant: makeRefs(
      tracks.callee,
      "pbx_to_ua_rtp",
      rtp.pbxToUa,
      calleeStart,
      makeSpan(calleePackets, tracks.callee),
    ),
    callerCaptureStartedMs: callerStart,
    assistantCaptureStartedMs: calleeStart,
    firstAssistantAudioMs: 20,
    turnLatenciesMs: [40],
    assistantOutput: {
      providerSessionIdHash: PROVIDER_SESSION_ID_HASH,
      responseIdHash: RESPONSE_ID_HASH,
      firstCapturedMs: calleeStart + 20,
      captureEndedMs: calleeStart + 40,
      pcmSha256: digestBytes(
        tracks.callee.wavBytes.subarray(44 + 20 * 16, 44 + 40 * 16),
      ),
      echoAssessment: "checked_non_echo",
      trace: trace("align"),
    },
  };
  return buildTrackEvidence({
    runKey: RUN_KEY,
    runNamespaceHash: RUN_NAMESPACE_HASH,
    correlation: {
      attemptIdHash: id("attempt", "1"),
      callIdHash: CALL_ID_HASH,
      channelIdHash: CHANNEL_ID_HASH,
      workerSessionIdHash: id("worker", "1"),
    },
    sip: {
      callIdHash: CALL_ID_HASH,
      source: "sip_ua",
      inviteMs: 0,
      answeredMs: 0,
      answerStatus: 200,
      endedMs: 400,
      hangupCause: 16,
      trace: trace("sip"),
    },
    ari: {
      callIdHash: CALL_ID_HASH,
      channelIdHash: CHANNEL_ID_HASH,
      bridgeIdHash: BRIDGE_ID_HASH,
      externalMediaIdHash: EXTERNAL_MEDIA_ID_HASH,
      source: "asterisk_ari",
      channelStartedMs: 5,
      bridgeJoinedMs: 12,
      externalMediaStartedMs: 11,
      channelEndedMs: 410,
      timeline: trace("ari"),
    },
    rtp,
    packets: adjustedPackets,
    media,
  });
}

// --- Counterexample reproduction tests (fail on baseline origin/dev, pass after fix) ---

test("counterexample: clean bidirectional capture with hand-filled positive counters must be rejected", () => {
  const cleanCapture = buildCapture(buildTrack("caller"), buildTrack("callee"));
  const cases = [
    ["rtp_loss", { lostPacketCount: 2 }],
    ["rtp_jitter", { jitterMs: 1.5 }],
    ["rtp_reorder", { reorderedPacketCount: 1 }],
  ];
  for (const [kind, selfReported] of cases) {
    const trigger = triggerFor(kind, "caller");
    const observed = buildObserved(trigger, {
      direction: "caller",
      mediaCapture: cleanCapture,
      faultOverrides: selfReported,
      recoveryOverrides: { receivedFrameCount: 4 },
    });
    const assessment = assessRecovery(trigger, observed, NOW_MS);
    assert.equal(assessment.ok, false, kind);
    assert.equal(assessment.firstFailedStage, "fault", kind);
    assert.equal(assessment.failureCategory, "RTP_INGRESS", kind);
    assert.equal(assessment.reason, "invalid_fault", kind);
  }
});

test("counterexample: wrong direction impairment cannot prove a caller fault even with positive counters", () => {
  const cleanCaller = buildTrack("caller");
  const cleanCallee = buildTrack("callee");
  const cases = [
    ["rtp_loss", applyLoss(cleanCallee, 3, 2), { lostPacketCount: 2 }],
    ["rtp_jitter", applyJitter(cleanCallee, 3, [10, -4, 6]), { jitterMs: 1.5 }],
    [
      "rtp_reorder",
      applyReorder(cleanCallee, 3, 10),
      { reorderedPacketCount: 1 },
    ],
  ];
  for (const [kind, impairedCallee, selfReported] of cases) {
    const trigger = triggerFor(kind, "caller");
    const observed = buildObserved(trigger, {
      direction: "caller",
      mediaCapture: buildCapture(cleanCaller, impairedCallee),
      faultOverrides: selfReported,
      recoveryOverrides: { receivedFrameCount: 4 },
    });
    const assessment = assessRecovery(trigger, observed, NOW_MS);
    assert.equal(assessment.ok, false, kind);
    assert.equal(assessment.firstFailedStage, "fault", kind);
    assert.equal(assessment.failureCategory, "RTP_INGRESS", kind);
    assert.equal(assessment.reason, "invalid_fault", kind);
  }
});

test("counterexample: schedule-only or missing mediaCapture with hand-filled positive counters must be rejected", () => {
  const cases = [
    ["rtp_loss", { lostPacketCount: 3 }],
    ["rtp_jitter", { jitterMs: 2.25 }],
    ["rtp_reorder", { reorderedPacketCount: 2 }],
  ];
  for (const [kind, selfReported] of cases) {
    const trigger = triggerFor(kind, "caller");
    const observed = buildObserved(trigger, {
      direction: "caller",
      faultOverrides: selfReported,
      recoveryOverrides: { receivedFrameCount: 4 },
    });
    const assessment = assessRecovery(trigger, observed, NOW_MS);
    assert.equal(assessment.ok, false, kind);
    assert.equal(assessment.firstFailedStage, "fault", kind);
    assert.equal(assessment.failureCategory, "RTP_INGRESS", kind);
    assert.equal(assessment.reason, "invalid_fault", kind);
  }
});

// --- Positive tests ---

test("three effective RTP impairments pass on caller and callee while leaving the opposite track clean", () => {
  const cleanCaller = buildTrack("caller");
  const cleanCallee = buildTrack("callee");

  for (const direction of ["caller", "callee"]) {
    const targetClean = direction === "caller" ? cleanCaller : cleanCallee;
    const otherClean = direction === "caller" ? cleanCallee : cleanCaller;
    const otherDirection = direction === "caller" ? "callee" : "caller";

    const specs = [
      ["rtp_loss", applyLoss(targetClean, 3, 2)],
      ["rtp_jitter", applyJitter(targetClean, 3, [10, -4, 6])],
      ["rtp_reorder", applyReorder(targetClean, 3, 10)],
    ];

    for (const [kind, impaired] of specs) {
      const trigger = triggerFor(kind, direction);
      const capture =
        direction === "caller"
          ? buildCapture(impaired, otherClean)
          : buildCapture(otherClean, impaired);
      const observed = buildObserved(trigger, {
        direction,
        mediaCapture: capture,
      });

      const media = assessRtpFaultMedia({
        trigger,
        fault: observed.fault,
        recovery: observed.recovery,
        capture,
        nowMs: NOW_MS,
      });
      assert.equal(media.ok, true, `${direction}:${kind}`);
      assert.equal(media.faultVerified, true);
      assert.equal(media.recoveryVerified, true);
      assert.equal(media.measured.direction, direction);
      assert.equal(media.measured.preTriggerWindow.lostPacketCount, 0);
      assert.equal(media.measured.preTriggerWindow.jitterMs, 0);
      assert.equal(media.measured.preTriggerWindow.reorderedPacketCount, 0);
      assert.equal(
        media.measured.fullTrack[otherDirection].analysis.lostPacketCount,
        0,
      );
      assert.equal(
        media.measured.fullTrack[otherDirection].analysis.jitterMs,
        0,
      );
      assert.equal(
        media.measured.fullTrack[otherDirection].analysis.reorderedPacketCount,
        0,
      );
      assert.ok(media.measured.recoveryWindow.receivedFrameCount > 0);
      assert.equal(
        Object.hasOwn(media.measured.fullTrack.caller, "wavBytes"),
        false,
      );

      const assessment = assessRecovery(trigger, observed, NOW_MS);
      assert.equal(assessment.ok, true, `${direction}:${kind}`);
    }
  }
});

test("16-bit sequence and 32-bit timestamp wraparound preserve exact active-window loss", () => {
  const baseSeq = 65533;
  const baseTs = (TS_MOD - 3 * SAMPLES_PER_PACKET) >>> 0;
  const caller = applyLoss(buildTrack("caller", { baseSeq, baseTs }), 3, 2);
  const callee = buildTrack("callee", { baseSeq: 65530, baseTs: baseTs });
  const capture = buildCapture(caller, callee);
  const trigger = triggerFor("rtp_loss", "caller");
  const observed = buildObserved(trigger, {
    direction: "caller",
    mediaCapture: capture,
    faultOverrides: { lostPacketCount: 2 },
  });

  const media = assessRtpFaultMedia({
    trigger,
    fault: observed.fault,
    recovery: observed.recovery,
    capture,
    nowMs: NOW_MS,
  });
  assert.equal(media.ok, true);
  assert.equal(media.measured.activeWindow.lostPacketCount, 2);
  assert.equal(assessRecovery(trigger, observed, NOW_MS).ok, true);
});

test("optional analysis and official buildTrackEvidence pass when consistent and fail when tampered", () => {
  const caller = applyLoss(buildTrack("caller"), 3, 2);
  const callee = buildTrack("callee");
  const packets = mergePackets(caller, callee);
  const analysis = analyzeBidirectionalCall(packets);
  const trackEvidence = buildOfficialTrackEvidence(packets);

  const capture = buildCapture(caller, callee, {
    analysis,
    trackEvidence,
    trackEvidenceProvenance: OFFICIAL_TRACK_EVIDENCE_PROVENANCE,
  });
  const trigger = triggerFor("rtp_loss", "caller");
  const observed = buildObserved(trigger, {
    direction: "caller",
    mediaCapture: capture,
  });
  assert.equal(assessRecovery(trigger, observed, NOW_MS).ok, true);

  const tamperedAnalysis = structuredClone(analysis);
  tamperedAnalysis.tracks.caller.analysis.lostPacketCount += 1;
  assert.equal(
    verifyBidirectionalRtpCapture(
      { ...capture, analysis: tamperedAnalysis },
      trigger,
      NOW_MS,
    ).reason,
    "analysis_capture_mismatch",
  );

  const tamperedWav = structuredClone(analysis);
  tamperedWav.tracks.caller.wavBytes[44] ^= 0xff;
  assert.equal(
    verifyBidirectionalRtpCapture(
      { ...capture, analysis: tamperedWav },
      trigger,
      NOW_MS,
    ).reason,
    "analysis_capture_mismatch",
  );

  const tamperedEvidence = structuredClone(trackEvidence);
  tamperedEvidence.caller.lostPackets += 1;
  assert.equal(
    verifyBidirectionalRtpCapture(
      { ...capture, trackEvidence: tamperedEvidence },
      trigger,
      NOW_MS,
    ).reason,
    "track_evidence_mismatch",
  );

  const tamperedStarted = structuredClone(trackEvidence);
  tamperedStarted.callerCaptureStartedMs = 5;
  assert.equal(
    verifyBidirectionalRtpCapture(
      { ...capture, trackEvidence: tamperedStarted },
      trigger,
      NOW_MS,
    ).reason,
    "track_evidence_mismatch",
  );
});

test("structuredClone round-trip is pure, deterministic, and leaks no raw payload bytes", () => {
  const caller = applyLoss(buildTrack("caller"), 3, 2);
  const callee = buildTrack("callee");
  const capture = buildCapture(caller, callee);
  const trigger = triggerFor("rtp_loss", "caller");
  const observed = buildObserved(trigger, {
    direction: "caller",
    mediaCapture: capture,
  });
  const snapshot = structuredClone(observed);
  const cloned = structuredClone(observed);

  const first = assessRtpFaultMedia({
    trigger,
    fault: observed.fault,
    recovery: observed.recovery,
    capture: observed.mediaCapture,
    nowMs: NOW_MS,
  });
  const second = assessRtpFaultMedia({
    trigger,
    fault: cloned.fault,
    recovery: cloned.recovery,
    capture: cloned.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.deepEqual(first, second);
  assert.deepEqual(observed, snapshot);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.measured.activeWindow), true);
  const serialized = JSON.stringify(first);
  assert.doesNotMatch(serialized, /wavBytes|payload|packets/u);
});

// --- Negative correlation, source, window, completeness, recovery tests ---

test("cross-call, cross-channel, cross-session, and cross-generation captures and packets are rejected", () => {
  const caller = applyLoss(buildTrack("caller"), 3, 2);
  const callee = buildTrack("callee");
  const trigger = triggerFor("rtp_loss", "caller");

  const captureOverrides = [
    [{ callIdHash: OTHER_CALL_ID_HASH }, "capture_call_mismatch"],
    [{ sessionIdHash: OTHER_SESSION_ID_HASH }, "capture_session_mismatch"],
    [{ generation: 2 }, "capture_generation_mismatch"],
    [{ channelIdHash: "not-a-hash" }, "invalid_capture_channel"],
    [{ captureStartedMs: 25 }, "capture_bounds_mismatch"],
    [{ captureEndedMs: 100 }, "capture_bounds_mismatch"],
    [{ captureEndedMs: NOW_MS + 1 }, "capture_bounds_mismatch"],
  ];
  for (const [override, expectedReason] of captureOverrides) {
    const res = verifyBidirectionalRtpCapture(
      buildCapture(caller, callee, override),
      trigger,
      NOW_MS,
    );
    assert.equal(res.ok, false, expectedReason);
    assert.equal(res.reason, expectedReason);
    assert.equal(
      assessRecovery(
        trigger,
        buildObserved(trigger, {
          mediaCapture: buildCapture(caller, callee, override),
        }),
        NOW_MS,
      ).firstFailedStage,
      "fault",
    );
  }

  const badPacketCases = [
    [{ callIdHash: OTHER_CALL_ID_HASH }, "packet_call_mismatch"],
    [{ channelIdHash: OTHER_CHANNEL_ID_HASH }, "packet_channel_mismatch"],
    [{ sessionIdHash: OTHER_SESSION_ID_HASH }, "packet_session_mismatch"],
    [{ generation: 99 }, "packet_generation_mismatch"],
    [{ source: "pbx_to_ua_rtp" }, "packet_source_mismatch"],
    [
      { payload: new Uint8Array(159).fill(0x20) },
      "invalid_payload_sample_count",
    ],
    [{ payload: Array(160).fill(0x20) }, "invalid_payload_bytes"],
    [{ arrivalMs: NOW_MS + 1 }, "packet_time_out_of_bounds"],
  ];
  for (const [patch, expectedReason] of badPacketCases) {
    const badCaller = caller.map((p, idx) =>
      idx === 1 ? { ...p, ...patch } : p,
    );
    const res = verifyBidirectionalRtpCapture(
      buildCapture(badCaller, callee),
      trigger,
      NOW_MS,
    );
    assert.equal(res.ok, false, expectedReason);
    assert.equal(res.reason, expectedReason);
  }
});

test("copied audio, shared SSRC, and non-monotonic arrivalMs are rejected", () => {
  const trigger = triggerFor("rtp_loss", "caller");
  const caller = applyLoss(buildTrack("caller"), 3, 2);

  const copiedCallee = caller.map((p) => ({
    ...p,
    direction: "callee",
    source: "pbx_to_ua_rtp",
    ssrc: CALLEE_SSRC,
  }));
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(caller, copiedCallee),
      trigger,
      NOW_MS,
    ).reason,
    "copied_track_audio",
  );

  const sharedSsrcCallee = buildTrack("callee", { ssrc: CALLER_SSRC });
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(caller, sharedSsrcCallee),
      trigger,
      NOW_MS,
    ).reason,
    "cross_direction_ssrc_reuse",
  );

  const nonMonotonicCaller = caller.map((p) => ({ ...p }));
  nonMonotonicCaller[4].arrivalMs = nonMonotonicCaller[3].arrivalMs - 1;
  assert.equal(
    verifyBidirectionalRtpCapture(
      {
        ...buildCapture(caller, buildTrack("callee")),
        packets: [...nonMonotonicCaller, ...buildTrack("callee")],
      },
      trigger,
      NOW_MS,
    ).reason,
    "arrival_times_must_be_non_decreasing",
  );
});

test("pre-trigger-only and post-recovery-only impairments cannot verify active-window faults", () => {
  const cleanCaller = buildTrack("caller", { count: 15 });
  const cleanCallee = buildTrack("callee", { count: 15 });

  // Pre-trigger only
  const preCases = [
    ["rtp_loss", applyLoss(cleanCaller, 1, 1)],
    ["rtp_jitter", applyJitter(cleanCaller, 0, [0, 8])],
    ["rtp_reorder", applyReorder(cleanCaller, 0, 10)],
  ];
  for (const [kind, impaired] of preCases) {
    const event = {
      ...SCOPE,
      eventId: "caller-rtp-4",
      type: "rtp_frame",
      direction: "caller",
      channelIdHash: CHANNEL_ID_HASH,
      source: "ua_to_pbx_rtp",
      atMs: 80,
    };
    const [preTrigger] = scheduleFaults(
      buildPlan(kind, "caller", { startedAtMs: 80, triggerTimeoutMs: 40 }),
      [event],
      NOW_MS,
    );
    const observed = buildObserved(preTrigger, {
      direction: "caller",
      mediaCapture: buildCapture(impaired, cleanCallee),
    });
    const media = assessRtpFaultMedia({
      trigger: preTrigger,
      fault: observed.fault,
      recovery: observed.recovery,
      capture: observed.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(media.ok, false, `pre:${kind}`);
    assert.equal(media.faultVerified, false, `pre:${kind}`);
    assert.equal(media.reason, "unverified_rtp_fault", `pre:${kind}`);
    assert.equal(
      assessRecovery(preTrigger, observed, NOW_MS).firstFailedStage,
      "fault",
    );
  }

  // Post-recovery only (recovery at 140 ms, fault injected at 220+ ms)
  const postCases = [
    ["rtp_loss", applyLoss(cleanCaller, 11, 2)],
    ["rtp_jitter", applyJitter(cleanCaller, 11, [10, -4, 6])],
    ["rtp_reorder", applyReorder(cleanCaller, 11, 10)],
  ];
  for (const [kind, impaired] of postCases) {
    const trigger = triggerFor(kind, "caller");
    const observed = buildObserved(trigger, {
      direction: "caller",
      mediaCapture: buildCapture(impaired, cleanCallee),
      recoveryOverrides: { atMs: 140 },
    });
    const media = assessRtpFaultMedia({
      trigger,
      fault: observed.fault,
      recovery: observed.recovery,
      capture: observed.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(media.ok, false, `post:${kind}`);
    assert.equal(media.faultVerified, false, `post:${kind}`);
    assert.equal(media.reason, "unverified_rtp_fault", `post:${kind}`);
    assert.equal(
      assessRecovery(trigger, observed, NOW_MS).firstFailedStage,
      "fault",
    );
  }

  // Reordered packet arriving after recovery causes 0 total loss -> cannot prove rtp_loss
  const delayedCaller = cleanCaller.map(clonePacket);
  delayedCaller[3].arrivalMs = 310;
  const sortedDelayed = delayedCaller.sort((a, b) => a.arrivalMs - b.arrivalMs);
  const lossTrigger = triggerFor("rtp_loss", "caller");
  const delayedObs = buildObserved(lossTrigger, {
    direction: "caller",
    mediaCapture: buildCapture(sortedDelayed, cleanCallee),
  });
  const delayedMedia = assessRtpFaultMedia({
    trigger: lossTrigger,
    fault: delayedObs.fault,
    recovery: delayedObs.recovery,
    capture: delayedObs.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(delayedMedia.ok, false);
  assert.equal(delayedMedia.reason, "unverified_rtp_fault");
});

test("incomplete captures and self-reported metric mismatches fail closed", () => {
  const cleanCaller = buildTrack("caller");
  const cleanCallee = buildTrack("callee");
  const impairedCaller = applyLoss(cleanCaller, 3, 2);
  const trigger = triggerFor("rtp_loss", "caller");

  assert.equal(
    verifyBidirectionalRtpCapture(buildCapture([], []), trigger, NOW_MS).reason,
    "missing_capture",
  );
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(impairedCaller, []),
      trigger,
      NOW_MS,
    ).reason,
    "empty_track:callee",
  );

  // Missing pre-trigger packets (earliest packet arrives at trigger.triggeredAtMs)
  const lateOnlyCaller = impairedCaller.filter(
    (p) => p.arrivalMs >= trigger.triggeredAtMs,
  );
  const lateMedia = assessRtpFaultMedia({
    trigger,
    fault: buildObserved(trigger).fault,
    recovery: buildObserved(trigger).recovery,
    capture: buildCapture(lateOnlyCaller, cleanCallee),
    nowMs: NOW_MS,
  });
  assert.equal(lateMedia.ok, false);
  assert.equal(lateMedia.reason, "missing_pre_trigger_window");

  // Missing active-window packets
  const preOnlyCaller = cleanCaller.filter(
    (p) => p.arrivalMs < trigger.triggeredAtMs,
  );
  const preOnlyMedia = assessRtpFaultMedia({
    trigger,
    fault: buildObserved(trigger).fault,
    recovery: buildObserved(trigger).recovery,
    capture: buildCapture(preOnlyCaller, cleanCallee),
    nowMs: NOW_MS,
  });
  assert.equal(preOnlyMedia.ok, false);
  assert.equal(preOnlyMedia.reason, "missing_active_window");

  // Self-reported metric mismatch on fault
  for (const badCount of [0, 5]) {
    const mismatchObs = buildObserved(trigger, {
      mediaCapture: buildCapture(impairedCaller, cleanCallee),
      faultOverrides: { lostPacketCount: badCount },
    });
    const res = assessRtpFaultMedia({
      trigger,
      fault: mismatchObs.fault,
      recovery: mismatchObs.recovery,
      capture: mismatchObs.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "self_reported_metric_mismatch");
  }

  // Self-reported metric mismatch on recovery
  const mismatchRecoveryObs = buildObserved(trigger, {
    mediaCapture: buildCapture(impairedCaller, cleanCallee),
    recoveryOverrides: { receivedFrameCount: 99 },
  });
  const recRes = assessRtpFaultMedia({
    trigger,
    fault: mismatchRecoveryObs.fault,
    recovery: mismatchRecoveryObs.recovery,
    capture: mismatchRecoveryObs.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(recRes.ok, false);
  assert.equal(recRes.faultVerified, true);
  assert.equal(recRes.stage, "recovery");
  assert.equal(recRes.reason, "self_reported_metric_mismatch");

  // Exact jitter tolerance match passes while drifted self-reported jitter fails
  const jitterCaller = applyJitter(cleanCaller, 3, [10, -4, 6]);
  const jitterTrigger = triggerFor("rtp_jitter", "caller");
  const activeSlice = jitterCaller.filter(
    (p) => p.arrivalMs >= jitterTrigger.triggeredAtMs && p.arrivalMs <= 180,
  );
  const exactJitter = analyzeTrackPackets(activeSlice).jitterMs;
  assert.equal(
    assessRecovery(
      jitterTrigger,
      buildObserved(jitterTrigger, {
        mediaCapture: buildCapture(jitterCaller, cleanCallee),
        faultOverrides: { jitterMs: exactJitter },
      }),
      NOW_MS,
    ).ok,
    true,
  );
  assert.equal(
    assessRecovery(
      jitterTrigger,
      buildObserved(jitterTrigger, {
        mediaCapture: buildCapture(jitterCaller, cleanCallee),
        faultOverrides: { jitterMs: exactJitter + 0.5 },
      }),
      NOW_MS,
    ).firstFailedStage,
    "fault",
  );
});

test("recovery-stage defects fail at recovery while keeping faultVerified true", () => {
  const cleanCaller = buildTrack("caller");
  const cleanCallee = buildTrack("callee");
  const impairedCaller = applyLoss(cleanCaller, 3, 2);
  const trigger = triggerFor("rtp_loss", "caller");

  // Wrong recovery direction
  const wrongDirObs = buildObserved(trigger, {
    mediaCapture: buildCapture(impairedCaller, cleanCallee),
    recoveryOverrides: { direction: "callee" },
  });
  const wrongDirMedia = assessRtpFaultMedia({
    trigger,
    fault: wrongDirObs.fault,
    recovery: wrongDirObs.recovery,
    capture: wrongDirObs.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(wrongDirMedia.faultVerified, true);
  assert.equal(wrongDirMedia.recoveryVerified, false);
  assert.equal(wrongDirMedia.reason, "direction_mismatch");
  assert.equal(
    assessRecovery(trigger, wrongDirObs, NOW_MS).firstFailedStage,
    "recovery",
  );

  // Echo detected
  const echoObs = buildObserved(trigger, {
    mediaCapture: buildCapture(impairedCaller, cleanCallee),
    recoveryOverrides: { echoAssessment: "echo" },
  });
  const echoAssessment = assessRecovery(trigger, echoObs, NOW_MS);
  assert.equal(echoAssessment.firstFailedStage, "recovery");
  assert.equal(echoAssessment.reason, "missing_recovery_proof");

  // All-silence recovery window
  const silentRecoveryCaller = impairedCaller.map((p) =>
    p.arrivalMs > 60 && p.arrivalMs <= 180
      ? {
          ...p,
          payload: new Uint8Array(SAMPLES_PER_PACKET).fill(PCMU_SILENCE_BYTE),
        }
      : p,
  );
  const silentObs = buildObserved(trigger, {
    mediaCapture: buildCapture(silentRecoveryCaller, cleanCallee),
  });
  const silentMedia = assessRtpFaultMedia({
    trigger,
    fault: silentObs.fault,
    recovery: silentObs.recovery,
    capture: silentObs.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(silentMedia.faultVerified, true);
  assert.equal(silentMedia.reason, "silent_recovery_audio");
  assert.equal(
    assessRecovery(trigger, silentObs, NOW_MS).firstFailedStage,
    "recovery",
  );

  // Missing recovery packets strictly inside (fault.atMs, recovery.atMs]
  const gapRecoveryObs = buildObserved(trigger, {
    mediaCapture: buildCapture(impairedCaller, cleanCallee),
    faultOverrides: { atMs: 100 },
    recoveryOverrides: { atMs: 110 },
  });
  const gapMedia = assessRtpFaultMedia({
    trigger,
    fault: gapRecoveryObs.fault,
    recovery: gapRecoveryObs.recovery,
    capture: gapRecoveryObs.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(gapMedia.faultVerified, true);
  assert.equal(gapMedia.reason, "missing_recovery_audio");
  assert.equal(
    assessRecovery(trigger, gapRecoveryObs, NOW_MS).firstFailedStage,
    "recovery",
  );
});

test("mutated trigger direction and invalid scheduleFaults direction inputs fail closed", () => {
  const trigger = triggerFor("rtp_loss", "caller");
  const capture = buildCapture(
    applyLoss(buildTrack("caller"), 3, 2),
    buildTrack("callee"),
  );
  const mutatedAssessment = assessRecovery(
    { ...trigger, direction: "callee" },
    buildObserved(trigger, { mediaCapture: capture }),
    NOW_MS,
  );
  assert.equal(mutatedAssessment.ok, false);
  assert.equal(mutatedAssessment.firstFailedStage, "trigger");

  assert.throws(
    () => scheduleFaults(buildPlan("rtp_loss", "both"), [], NOW_MS),
    /invalid_fault_plan/,
  );

  // rtp_frame missing direction, missing channelIdHash, or with mismatched source cannot arm trigger
  const unlabelled = {
    ...SCOPE,
    eventId: "no-dir",
    type: "rtp_frame",
    channelIdHash: CHANNEL_ID_HASH,
    atMs: 40,
  };
  const missingChannel = {
    ...SCOPE,
    eventId: "no-chan",
    type: "rtp_frame",
    direction: "caller",
    source: "ua_to_pbx_rtp",
    atMs: 41,
  };
  const mismatchedSource = {
    ...SCOPE,
    eventId: "bad-src",
    type: "rtp_frame",
    direction: "caller",
    channelIdHash: CHANNEL_ID_HASH,
    source: "pbx_to_ua_rtp",
    atMs: 42,
  };
  assert.equal(
    scheduleFaults(
      buildPlan("rtp_loss", "caller"),
      [unlabelled, missingChannel, mismatchedSource],
      NOW_MS,
    )[0].status,
    "timeout",
  );

  // Mixed bidirectional rtp_frame events respect plan.direction filtering
  const mixed = [
    {
      ...SCOPE,
      eventId: "caller-1",
      type: "rtp_frame",
      direction: "caller",
      channelIdHash: CHANNEL_ID_HASH,
      source: "ua_to_pbx_rtp",
      atMs: 40,
    },
    {
      ...SCOPE,
      eventId: "callee-1",
      type: "rtp_frame",
      direction: "callee",
      channelIdHash: CHANNEL_ID_HASH,
      source: "pbx_to_ua_rtp",
      atMs: 45,
    },
  ];
  const [calleeTrigger] = scheduleFaults(
    buildPlan("rtp_loss", "callee"),
    mixed,
    NOW_MS,
  );
  assert.equal(calleeTrigger.status, "triggered");
  assert.equal(calleeTrigger.triggerId, "callee-1");
  assert.equal(calleeTrigger.direction, "callee");
});

test("non-PT-0 packets and tampered profile.payloadType analysis are rejected", () => {
  const trigger = triggerFor("rtp_loss", "caller");
  for (const payloadType of [8, 128]) {
    const impairedCaller = applyLoss(buildTrack("caller"), 3, 2).map(
      (packet) => ({ ...packet, payloadType }),
    );
    const callee = buildTrack("callee").map((packet) => ({
      ...packet,
      payloadType,
    }));
    const badCapture = buildCapture(impairedCaller, callee);
    const verified = verifyBidirectionalRtpCapture(
      badCapture,
      { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
      NOW_MS,
    );
    assert.equal(verified.ok, false);
    assert.equal(verified.reason, "unexpected_payload_type");

    const assessment = assessRecovery(
      trigger,
      buildObserved(trigger, { mediaCapture: badCapture }),
      NOW_MS,
    );
    assert.equal(assessment.ok, false);
    assert.equal(assessment.firstFailedStage, "fault");
    assert.equal(assessment.failureCategory, "RTP_INGRESS");
    assert.equal(assessment.reason, "invalid_fault");
  }

  const validCaller = applyLoss(buildTrack("caller"), 3, 2);
  const validCallee = buildTrack("callee");
  const validCapture = buildCapture(validCaller, validCallee);
  const analysis = analyzeBidirectionalCall(validCapture.packets);
  const tamperedAnalysis = {
    ...analysis,
    profile: { ...analysis.profile, payloadType: 8 },
  };
  const tamperedResult = verifyBidirectionalRtpCapture(
    { ...validCapture, analysis: tamperedAnalysis },
    { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
    NOW_MS,
  );
  assert.equal(tamperedResult.ok, false);
  assert.equal(tamperedResult.reason, "analysis_capture_mismatch");
});

// --- PR #4133 Codex2 rework regressions (Findings #1-#5 + policy/media #6) ---

test("rework #1: pre-trigger loss at 20 ms cannot count as active loss while trigger-frame loss at 40 ms passes", () => {
  const cleanCaller = buildTrack("caller");
  const cleanCallee = buildTrack("callee");
  const trigger = triggerFor("rtp_loss", "caller");

  // Only seq 1001 (20 ms, before 40 ms trigger) is dropped
  const preOnlyCaller = applyLoss(cleanCaller, 1, 1);
  const preObs = buildObserved(trigger, {
    mediaCapture: buildCapture(preOnlyCaller, cleanCallee),
  });
  const preMedia = assessRtpFaultMedia({
    trigger,
    fault: preObs.fault,
    recovery: preObs.recovery,
    capture: preObs.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(preMedia.ok, false);
  assert.equal(preMedia.reason, "unverified_rtp_fault");
  assert.equal(assessRecovery(trigger, preObs, NOW_MS).ok, false);

  // Trigger frame seq 1002 (40 ms) is dropped -> valid active loss
  const triggerDropCaller = applyLoss(cleanCaller, 2, 1);
  const dropObs = buildObserved(trigger, {
    mediaCapture: buildCapture(triggerDropCaller, cleanCallee),
  });
  const dropMedia = assessRtpFaultMedia({
    trigger,
    fault: dropObs.fault,
    recovery: dropObs.recovery,
    capture: dropObs.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(dropMedia.ok, true);
  assert.equal(dropMedia.measured.activeWindow.lostPacketCount, 1);
  assert.equal(assessRecovery(trigger, dropObs, NOW_MS).ok, true);

  // Optional rtp_frame.sequenceNumber pinning excludes losses before pinned seq
  const [pinnedTrigger] = scheduleFaults(
    buildPlan("rtp_loss", "caller"),
    [
      {
        ...SCOPE,
        eventId: "caller-rtp-seq-1002",
        type: "rtp_frame",
        direction: "caller",
        channelIdHash: CHANNEL_ID_HASH,
        source: "ua_to_pbx_rtp",
        sequenceNumber: 1002,
        atMs: 40,
      },
    ],
    NOW_MS,
  );
  assert.equal(pinnedTrigger.sequenceNumber, 1002);
  assert.equal(
    assessRecovery(
      pinnedTrigger,
      buildObserved(pinnedTrigger, {
        mediaCapture: buildCapture(preOnlyCaller, cleanCallee),
      }),
      NOW_MS,
    ).ok,
    false,
  );
  assert.equal(
    assessRecovery(
      pinnedTrigger,
      buildObserved(pinnedTrigger, {
        mediaCapture: buildCapture(triggerDropCaller, cleanCallee),
      }),
      NOW_MS,
    ).ok,
    true,
  );
});

test("rework #2: floating-point jitter residual on evenly spaced 20 ms packets is rejected while real jitter passes", () => {
  const caller211 = buildTrack("caller", { count: 211 });
  const callee211 = buildTrack("callee", { count: 211 });
  const plan = buildPlan("rtp_jitter", "caller", { startedAtMs: 4000 });
  const event = {
    ...SCOPE,
    eventId: "caller-rtp-4000",
    type: "rtp_frame",
    direction: "caller",
    channelIdHash: CHANNEL_ID_HASH,
    source: "ua_to_pbx_rtp",
    atMs: 4000,
  };
  const [trigger] = scheduleFaults(plan, [event], 4400);

  for (const faultOverrides of [{}, { jitterMs: 0 }]) {
    const obs = buildObserved(trigger, {
      mediaCapture: buildCapture(caller211, callee211),
      faultOverrides,
    });
    const media = assessRtpFaultMedia({
      trigger,
      fault: obs.fault,
      recovery: obs.recovery,
      capture: obs.mediaCapture,
      nowMs: 4400,
    });
    assert.equal(media.ok, false);
    assert.equal(media.reason, "unverified_rtp_fault");
    assert.equal(assessRecovery(trigger, obs, 4400).ok, false);
  }

  // Genuine jitter still passes
  const realJitter = applyJitter(buildTrack("caller"), 3, [1, 0, 0]);
  const realTrigger = triggerFor("rtp_jitter", "caller");
  const realObs = buildObserved(realTrigger, {
    mediaCapture: buildCapture(realJitter, buildTrack("callee")),
  });
  assert.equal(assessRecovery(realTrigger, realObs, NOW_MS).ok, true);
});

test("rework #3: late duplicates of pre-trigger packets cannot prove active reorder/jitter or non-silent recovery", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");

  // Pre-trigger reorder + duplicate of c[1] at 50 ms
  {
    const t = triggerFor("rtp_reorder", "caller");
    const pre = applyReorder(c, 0, 10);
    const dup = {
      ...c[1],
      arrivalMs: 50,
      payload: new Uint8Array(c[1].payload),
    };
    const withDup = [...pre, dup].sort((a, b) => a.arrivalMs - b.arrivalMs);
    const obs = buildObserved(t, { mediaCapture: buildCapture(withDup, d) });
    const media = assessRtpFaultMedia({
      trigger: t,
      fault: obs.fault,
      recovery: obs.recovery,
      capture: obs.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(media.ok, false);
    assert.equal(media.stage, "fault");
    assert.equal(media.reason, "unverified_rtp_fault");
    assert.equal(assessRecovery(t, obs, NOW_MS).ok, false);
  }

  // Pre-trigger jitter + duplicate of c[1] at 50 ms
  {
    const t = triggerFor("rtp_jitter", "caller");
    const pre = applyJitter(c, 0, [0, 8]);
    const dup = {
      ...c[1],
      arrivalMs: 50,
      payload: new Uint8Array(c[1].payload),
    };
    const withDup = [...pre, dup].sort((a, b) => a.arrivalMs - b.arrivalMs);
    const obs = buildObserved(t, { mediaCapture: buildCapture(withDup, d) });
    const media = assessRtpFaultMedia({
      trigger: t,
      fault: obs.fault,
      recovery: obs.recovery,
      capture: obs.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(media.ok, false);
    assert.equal(media.stage, "fault");
    assert.equal(media.reason, "unverified_rtp_fault");
    assert.equal(assessRecovery(t, obs, NOW_MS).ok, false);
  }

  // Silent recovery + duplicate of c[1] at 85 ms
  {
    const t = triggerFor("rtp_loss", "caller");
    const imp = applyLoss(c, 2, 1).map((p) =>
      p.arrivalMs > 60
        ? {
            ...p,
            payload: new Uint8Array(SAMPLES_PER_PACKET).fill(PCMU_SILENCE_BYTE),
          }
        : p,
    );
    const dup = {
      ...c[1],
      arrivalMs: 85,
      payload: new Uint8Array(c[1].payload),
    };
    const withDup = [...imp, dup].sort((a, b) => a.arrivalMs - b.arrivalMs);
    const obs = buildObserved(t, { mediaCapture: buildCapture(withDup, d) });
    const media = assessRtpFaultMedia({
      trigger: t,
      fault: obs.fault,
      recovery: obs.recovery,
      capture: obs.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(media.ok, false);
    assert.equal(media.stage, "recovery");
    assert.equal(media.reason, "silent_recovery_audio");
    assert.equal(assessRecovery(t, obs, NOW_MS).firstFailedStage, "recovery");
  }
});

test("rework #4: recovery requires new non-silent frames after measured impairment and continuous opposite-direction coverage", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");
  const t = triggerFor("rtp_loss", "caller");

  // Loss at 140 ms (index 7); all >= 140 ms received packets silent -> cannot reuse 80-120 ms audio
  const lateLossSilent = applyLoss(c, 7, 1).map((p) =>
    p.arrivalMs >= 140
      ? {
          ...p,
          payload: new Uint8Array(SAMPLES_PER_PACKET).fill(PCMU_SILENCE_BYTE),
        }
      : p,
  );
  const obs4a = buildObserved(t, {
    mediaCapture: buildCapture(lateLossSilent, d),
  });
  const media4a = assessRtpFaultMedia({
    trigger: t,
    fault: obs4a.fault,
    recovery: obs4a.recovery,
    capture: obs4a.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(media4a.ok, false);
  assert.equal(media4a.stage, "recovery");
  assert.equal(media4a.reason, "silent_recovery_audio");
  assert.equal(assessRecovery(t, obs4a, NOW_MS).firstFailedStage, "recovery");

  // Opposite track truncated to d[0] only
  const imp = applyLoss(c, 2, 1);
  const obs4b = buildObserved(t, { mediaCapture: buildCapture(imp, [d[0]]) });
  const media4b = assessRtpFaultMedia({
    trigger: t,
    fault: obs4b.fault,
    recovery: obs4b.recovery,
    capture: obs4b.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(media4b.ok, false);
  assert.equal(media4b.stage, "fault");
  assert.equal(media4b.reason, "incomplete_bidirectional_capture");
  assert.equal(assessRecovery(t, obs4b, NOW_MS).ok, false);

  // Opposite track stops before recovery window (only 0..60 ms)
  const shortCallee = d.filter((p) => p.arrivalMs <= 60);
  const obs4c = buildObserved(t, {
    mediaCapture: buildCapture(imp, shortCallee),
  });
  const media4c = assessRtpFaultMedia({
    trigger: t,
    fault: obs4c.fault,
    recovery: obs4c.recovery,
    capture: obs4c.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(media4c.ok, false);
  assert.equal(media4c.stage, "recovery");
  assert.equal(media4c.reason, "incomplete_bidirectional_capture");
  assert.equal(assessRecovery(t, obs4c, NOW_MS).firstFailedStage, "recovery");
});

test("rework #5: official trackEvidence provenance, expected channel, and mandatory per-packet session/generation are enforced", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");
  const imp = applyLoss(c, 2, 1);
  const t = triggerFor("rtp_loss", "caller");
  const te = buildOfficialTrackEvidence(mergePackets(imp, d));
  const prov = OFFICIAL_TRACK_EVIDENCE_PROVENANCE;

  // Missing provenance rejected
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(imp, d, { trackEvidence: te }),
      { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
      NOW_MS,
    ).reason,
    "track_evidence_mismatch",
  );

  // Orphan provenance without trackEvidence rejected
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(imp, d, { trackEvidenceProvenance: prov }),
      { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
      NOW_MS,
    ).reason,
    "track_evidence_mismatch",
  );

  // Swapped SSRC 1111 -> 3333 with old trackEvidence rejected
  const swapped = imp.map((p) => ({ ...p, ssrc: 3333 }));
  assert.equal(
    assessRecovery(
      t,
      buildObserved(t, {
        mediaCapture: buildCapture(swapped, d, {
          trackEvidence: te,
          trackEvidenceProvenance: prov,
        }),
      }),
      NOW_MS,
    ).ok,
    false,
  );

  // Deleted trace rejected
  const noTrace = structuredClone(te);
  delete noTrace.caller.trace;
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(imp, d, {
        trackEvidence: noTrace,
        trackEvidenceProvenance: prov,
      }),
      { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
      NOW_MS,
    ).reason,
    "track_evidence_mismatch",
  );

  // Tampered trace digest rejected
  const badTrace = structuredClone(te);
  badTrace.caller.trace = artifactRef("f".repeat(64));
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(imp, d, {
        trackEvidence: badTrace,
        trackEvidenceProvenance: prov,
      }),
      { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
      NOW_MS,
    ).reason,
    "track_evidence_mismatch",
  );

  // Shared ssrcHash across directions rejected
  const sharedSsrc = structuredClone(te);
  sharedSsrc.assistant.ssrcHash = sharedSsrc.caller.ssrcHash;
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(imp, d, {
        trackEvidence: sharedSsrc,
        trackEvidenceProvenance: prov,
      }),
      { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
      NOW_MS,
    ).reason,
    "track_evidence_mismatch",
  );

  // Tampered assistantOutput.pcmSha256 rejected
  const badOutput = structuredClone(te);
  badOutput.assistantOutput.pcmSha256 = "e".repeat(64);
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(imp, d, {
        trackEvidence: badOutput,
        trackEvidenceProvenance: prov,
      }),
      { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
      NOW_MS,
    ).reason,
    "track_evidence_mismatch",
  );

  // Channel A in plan/event vs channel B in capture rejected
  const chanBCapture = {
    ...buildCapture(imp, d),
    channelIdHash: OTHER_CHANNEL_ID_HASH,
    packets: mergePackets(imp, d).map((p) => ({
      ...p,
      channelIdHash: OTHER_CHANNEL_ID_HASH,
    })),
  };
  assert.equal(
    verifyBidirectionalRtpCapture(
      chanBCapture,
      { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
      NOW_MS,
    ).reason,
    "capture_channel_mismatch",
  );
  assert.equal(
    assessRecovery(t, buildObserved(t, { mediaCapture: chanBCapture }), NOW_MS)
      .ok,
    false,
  );

  // Missing sessionIdHash or generation on packets rejected
  const noSessionPackets = imp.map((p) => {
    const copy = clonePacket(p);
    delete copy.sessionIdHash;
    return copy;
  });
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(noSessionPackets, d),
      { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
      NOW_MS,
    ).reason,
    "packet_session_mismatch",
  );
  const noGenPackets = imp.map((p) => {
    const copy = clonePacket(p);
    delete copy.generation;
    return copy;
  });
  assert.equal(
    verifyBidirectionalRtpCapture(
      buildCapture(noGenPackets, d),
      { ...SCOPE, channelIdHash: CHANNEL_ID_HASH },
      NOW_MS,
    ).reason,
    "packet_generation_mismatch",
  );

  // Replaying gen-3 packets + gen-3 trackEvidence under gen-4 plan/capture/observed rejected
  const [t4] = scheduleFaults(
    buildPlan("rtp_loss", "caller", { generation: 4 }),
    [
      {
        ...SCOPE,
        generation: 4,
        eventId: "caller-rtp-g4",
        type: "rtp_frame",
        direction: "caller",
        channelIdHash: CHANNEL_ID_HASH,
        source: "ua_to_pbx_rtp",
        atMs: 40,
      },
    ],
    NOW_MS,
  );
  const obs4 = buildObserved(t4, {
    mediaCapture: buildCapture(imp, d, {
      generation: 4,
      trackEvidence: te,
      trackEvidenceProvenance: prov,
    }),
  });
  obs4.confirmation.generation = 4;
  obs4.before.generation = 4;
  obs4.fault.generation = 4;
  obs4.recovery.generation = 4;
  assert.equal(assessRecovery(t4, obs4, NOW_MS).ok, false);

  // Valid structuredClone round-trip with provenance passes and does not leak runKey
  const validCapture = structuredClone(
    buildCapture(imp, d, {
      trackEvidence: te,
      trackEvidenceProvenance: prov,
    }),
  );
  const validMedia = assessRtpFaultMedia({
    trigger: t,
    fault: buildObserved(t).fault,
    recovery: buildObserved(t).recovery,
    capture: validCapture,
    nowMs: NOW_MS,
  });
  assert.equal(validMedia.ok, true);
  assert.doesNotMatch(JSON.stringify(validMedia), /runKey|provenance/u);
});

test("rework #6 (policy/media layer): dispatchedAtMs lower bound rejects pre-dispatch loss and accepts post-dispatch loss", () => {
  const scope = {
    callIdHash: CALL_ID_HASH,
    sessionIdHash: SESSION_ID_HASH,
    generation: 3,
    operationRef: "operation-dispatch",
  };
  const [trigger] = scheduleFaults(
    {
      ...scope,
      channelIdHash: CHANNEL_ID_HASH,
      seed: "dispatch-bound",
      startedAtMs: 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 200,
      cleanupTimeoutMs: 10,
      faults: ["rtp_loss"],
      handoff: null,
    },
    [
      {
        ...scope,
        type: "rtp_frame",
        eventId: "frame",
        direction: "caller",
        channelIdHash: CHANNEL_ID_HASH,
        atMs: 20,
      },
    ],
    20,
  );
  const mkCap = (dropIdx) => {
    const caller = [];
    const callee = [];
    for (let i = 0; i <= 7; i += 1) {
      callee.push({
        direction: "callee",
        source: "pbx_to_ua_rtp",
        callIdHash: scope.callIdHash,
        sessionIdHash: scope.sessionIdHash,
        generation: scope.generation,
        channelIdHash: CHANNEL_ID_HASH,
        ssrc: CALLEE_SSRC,
        payloadType: 0,
        sequenceNumber: BASE_SEQ + i,
        timestamp: BASE_TS + i * SAMPLES_PER_PACKET,
        arrivalMs: i * 20,
        payload: new Uint8Array(SAMPLES_PER_PACKET).fill(calleeByteAt(i)),
      });
      if (i !== dropIdx) {
        caller.push({
          direction: "caller",
          source: "ua_to_pbx_rtp",
          callIdHash: scope.callIdHash,
          sessionIdHash: scope.sessionIdHash,
          generation: scope.generation,
          channelIdHash: CHANNEL_ID_HASH,
          ssrc: CALLER_SSRC,
          payloadType: 0,
          sequenceNumber: BASE_SEQ + i,
          timestamp: BASE_TS + i * SAMPLES_PER_PACKET,
          arrivalMs: i * 20,
          payload: new Uint8Array(SAMPLES_PER_PACKET).fill(callerByteAt(i)),
        });
      }
    }
    return buildCapture(caller, callee);
  };
  const makeObs = (capture) => {
    const obs = buildObserved(trigger, {
      mediaCapture: capture,
      faultOverrides: { atMs: 85, lostPacketCount: 1 },
      recoveryOverrides: { atMs: 140 },
      cleanupOverrides: { atMs: 145 },
    });
    return obs;
  };

  assert.equal(
    assessRecovery(trigger, makeObs(mkCap(2)), 150, undefined, {
      dispatchedAtMs: 85,
    }).reason,
    "invalid_fault",
  );
  assert.equal(
    assessRecovery(trigger, makeObs(mkCap(-1)), 150, undefined, {
      dispatchedAtMs: 85,
    }).reason,
    "invalid_fault",
  );
  assert.equal(
    assessRecovery(trigger, makeObs(mkCap(5)), 150, undefined, {
      dispatchedAtMs: 85,
    }).ok,
    true,
  );

  // fault.atMs < dispatchedAtMs returns fault_before_dispatch while preserving cleanup
  const earlyObs = makeObs(mkCap(5));
  earlyObs.fault.atMs = 84;
  earlyObs.cleanup.openChannels = 1;
  const earlyRes = assessRecovery(trigger, earlyObs, 150, undefined, {
    dispatchedAtMs: 85,
  });
  assert.equal(earlyRes.ok, false);
  assert.equal(earlyRes.firstFailedStage, "fault");
  assert.equal(earlyRes.reason, "fault_before_dispatch");
  assert.equal(earlyRes.cleanup, "leaked");

  // Missing pre-trigger packets (< triggeredAtMs=20) must be rejected even when dispatchedAtMs=85
  const noPreTriggerCap = mkCap(5);
  noPreTriggerCap.packets = noPreTriggerCap.packets.filter(
    (packet) => packet.arrivalMs >= 20,
  );
  const noPreTriggerMedia = assessRtpFaultMedia({
    trigger,
    fault: makeObs(noPreTriggerCap).fault,
    recovery: makeObs(noPreTriggerCap).recovery,
    capture: noPreTriggerCap,
    nowMs: 150,
    dispatchedAtMs: 85,
  });
  assert.equal(noPreTriggerMedia.ok, false);
  assert.equal(noPreTriggerMedia.reason, "missing_pre_trigger_window");
});

// --- PR #4133 Codex rework regressions (Findings #1-#4) ---

test("PR #4133 rework #1: opposite-direction active-fault coverage and recovery coverage are verified separately", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");
  const [t] = scheduleFaults(
    buildPlan("rtp_loss", "caller"),
    [
      {
        ...SCOPE,
        eventId: "f",
        type: "rtp_frame",
        direction: "caller",
        source: "ua_to_pbx_rtp",
        channelIdHash: CHANNEL_ID_HASH,
        atMs: 40,
        sequenceNumber: 1002,
      },
    ],
    NOW_MS,
  );

  // Opposite track has only 0 ms and 180 ms (gap across 40..160 ms); single recovery packet cannot cover active fault
  const obsCalleeSparse = buildObserved(t, {
    mediaCapture: buildCapture(applyLoss(c, 2, 1), [d[0], d[9]]),
  });
  const mediaCalleeSparse = assessRtpFaultMedia({
    trigger: t,
    fault: obsCalleeSparse.fault,
    recovery: obsCalleeSparse.recovery,
    capture: obsCalleeSparse.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(mediaCalleeSparse.ok, false);
  assert.equal(mediaCalleeSparse.stage, "fault");
  assert.equal(mediaCalleeSparse.reason, "incomplete_bidirectional_capture");
  const resCalleeSparse = assessRecovery(t, obsCalleeSparse, NOW_MS);
  assert.equal(resCalleeSparse.ok, false);
  assert.equal(resCalleeSparse.firstFailedStage, "fault");
  assert.equal(resCalleeSparse.reason, "invalid_fault");

  // Both tracks truncated to [0, 9]
  const obsBothSparse = buildObserved(t, {
    mediaCapture: buildCapture([c[0], c[9]], [d[0], d[9]]),
  });
  const mediaBothSparse = assessRtpFaultMedia({
    trigger: t,
    fault: obsBothSparse.fault,
    recovery: obsBothSparse.recovery,
    capture: obsBothSparse.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(mediaBothSparse.ok, false);
  assert.equal(mediaBothSparse.stage, "fault");
  assert.equal(mediaBothSparse.reason, "incomplete_bidirectional_capture");
  assert.equal(assessRecovery(t, obsBothSparse, NOW_MS).ok, false);

  // Positive control: full opposite track passes; distinct active+recovery packets pass
  assert.equal(
    assessRecovery(
      t,
      buildObserved(t, { mediaCapture: buildCapture(applyLoss(c, 2, 1), d) }),
      NOW_MS,
    ).ok,
    true,
  );
  assert.equal(
    assessRecovery(
      t,
      buildObserved(t, {
        mediaCapture: buildCapture(applyLoss(c, 2, 1), [d[0], d[2], d[9]]),
      }),
      NOW_MS,
    ).ok,
    true,
  );

  // Opposite track covering active fault (0..60 ms) but missing recovery (>60 ms) still fails at recovery
  const shortCallee = d.filter((p) => p.arrivalMs <= 60);
  const mediaShort = assessRtpFaultMedia({
    trigger: t,
    fault: buildObserved(t).fault,
    recovery: buildObserved(t).recovery,
    capture: buildCapture(applyLoss(c, 2, 1), shortCallee),
    nowMs: NOW_MS,
  });
  assert.equal(mediaShort.ok, false);
  assert.equal(mediaShort.faultVerified, true);
  assert.equal(mediaShort.stage, "recovery");
  assert.equal(mediaShort.reason, "incomplete_bidirectional_capture");
});

test("PR #4133 rework #2: pinned trigger sequence rejects unrelated pins and pre-pin delayed frames while preserving wraparound, dropped trigger, and late arrivals", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");
  const makePinned = (kind, sequenceNumber, atMs = 40) => {
    const [t] = scheduleFaults(
      buildPlan(kind, "caller", { startedAtMs: atMs }),
      [
        {
          ...SCOPE,
          eventId: "f",
          type: "rtp_frame",
          direction: "caller",
          source: "ua_to_pbx_rtp",
          channelIdHash: CHANNEL_ID_HASH,
          atMs,
          sequenceNumber,
        },
      ],
      NOW_MS,
    );
    assert.equal(t.status, "triggered");
    return t;
  };

  const specs = [
    ["rtp_loss", applyLoss(c, 2, 1)],
    ["rtp_jitter", applyJitter(c, 3, [8])],
    ["rtp_reorder", applyReorder(c, 3)],
  ];
  for (const [kind, impaired] of specs) {
    // Correct pin=1002 passes
    const tGood = makePinned(kind, 1002);
    assert.equal(
      assessRecovery(
        tGood,
        buildObserved(tGood, { mediaCapture: buildCapture(impaired, d) }),
        NOW_MS,
      ).ok,
      true,
      `good:${kind}`,
    );

    // Unrelated pin=500 outside capture range 1000..1011 fails across all three kinds
    const tBad = makePinned(kind, 500);
    const badMedia = assessRtpFaultMedia({
      trigger: tBad,
      fault: buildObserved(tBad).fault,
      recovery: buildObserved(tBad).recovery,
      capture: buildCapture(impaired, d),
      nowMs: NOW_MS,
    });
    assert.equal(badMedia.ok, false, `pin500:${kind}`);
    assert.equal(badMedia.stage, "fault", `pin500:${kind}`);
    assert.equal(badMedia.reason, "unverified_rtp_fault", `pin500:${kind}`);
    assert.equal(
      assessRecovery(
        tBad,
        buildObserved(tBad, { mediaCapture: buildCapture(impaired, d) }),
        NOW_MS,
      ).ok,
      false,
      `pin500:${kind}`,
    );

    // Wrong-time present pins (off-by-1 1001 and distant 1005 for atMs=40) fail
    for (const wrongSeq of [1001, 1005]) {
      const tWrong = makePinned(kind, wrongSeq);
      assert.equal(
        assessRecovery(
          tWrong,
          buildObserved(tWrong, { mediaCapture: buildCapture(impaired, d) }),
          NOW_MS,
        ).ok,
        false,
        `wrongPin:${wrongSeq}:${kind}`,
      );
    }
  }

  // Pre-pin frame 1001 delayed from 20 ms to 70 ms while 1002+ are clean fails for all three kinds
  const delayedPreOnly = applyJitter(c, 1, [50]);
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    const tPin = makePinned(kind, 1002);
    const res = assessRtpFaultMedia({
      trigger: tPin,
      fault: buildObserved(tPin).fault,
      recovery: buildObserved(tPin).recovery,
      capture: buildCapture(delayedPreOnly, d),
      nowMs: NOW_MS,
    });
    assert.equal(res.ok, false, `preDelay:${kind}`);
    assert.equal(res.stage, "fault", `preDelay:${kind}`);
    assert.equal(res.reason, "unverified_rtp_fault", `preDelay:${kind}`);
  }

  // Preserved positive: 16-bit wraparound with dropped pinned trigger frame (seq 0 @ 40 ms)
  const wrapBaseTs = (TS_MOD - 2 * SAMPLES_PER_PACKET) >>> 0;
  const wrapCaller = buildTrack("caller", {
    baseSeq: 65534,
    baseTs: wrapBaseTs,
  });
  const wrapCallee = buildTrack("callee", {
    baseSeq: 65534,
    baseTs: wrapBaseTs,
  });
  const wrapDropTrigger = applyLoss(wrapCaller, 2, 1); // drops seq 0
  const tWrapGood = makePinned("rtp_loss", 0);
  assert.equal(
    assessRecovery(
      tWrapGood,
      buildObserved(tWrapGood, {
        mediaCapture: buildCapture(wrapDropTrigger, wrapCallee),
      }),
      NOW_MS,
    ).ok,
    true,
  );
  const tWrapBad = makePinned("rtp_loss", 500);
  assert.equal(
    assessRecovery(
      tWrapBad,
      buildObserved(tWrapBad, {
        mediaCapture: buildCapture(wrapDropTrigger, wrapCallee),
      }),
      NOW_MS,
    ).ok,
    false,
  );

  // Preserved positive: valid reorder of pinned trigger frame itself (1002 arrives at 70 ms)
  const reorderedTrigger = applyReorder(c, 2, 10);
  const tReorderSelf = makePinned("rtp_reorder", 1002);
  assert.equal(
    assessRecovery(
      tReorderSelf,
      buildObserved(tReorderSelf, {
        mediaCapture: buildCapture(reorderedTrigger, d),
      }),
      NOW_MS,
    ).ok,
    true,
  );

  // Preserved positive: late-arriving pinned trigger frame (1002 delayed to 110 ms) proves reorder, not loss
  const lateTrigger = c
    .map((p) => (p.sequenceNumber === 1002 ? { ...p, arrivalMs: 110 } : p))
    .sort((a, b) => a.arrivalMs - b.arrivalMs);
  assert.equal(
    assessRecovery(
      tReorderSelf,
      buildObserved(tReorderSelf, {
        mediaCapture: buildCapture(lateTrigger, d),
      }),
      NOW_MS,
    ).ok,
    true,
  );
  const tLossPin = makePinned("rtp_loss", 1002);
  assert.equal(
    assessRecovery(
      tLossPin,
      buildObserved(tLossPin, { mediaCapture: buildCapture(lateTrigger, d) }),
      NOW_MS,
    ).ok,
    false,
  );

  // Preserved positive: pre-pin 1001 delayed to 70 ms PLUS genuine post-pin impairment at 1004 passes
  const delayedPrePlusLoss = applyLoss(delayedPreOnly, 4, 1);
  const delayedPrePlusJitter = applyJitter(delayedPreOnly, 4, [8]);
  const delayedPrePlusReorder = applyReorder(delayedPreOnly, 4);
  for (const [kind, combined] of [
    ["rtp_loss", delayedPrePlusLoss],
    ["rtp_jitter", delayedPrePlusJitter],
    ["rtp_reorder", delayedPrePlusReorder],
  ]) {
    const tPin = makePinned(kind, 1002);
    assert.equal(
      assessRecovery(
        tPin,
        buildObserved(tPin, { mediaCapture: buildCapture(combined, d) }),
        NOW_MS,
      ).ok,
      true,
      `combined:${kind}`,
    );
  }
});

test("PR #4133 rework #3: recovery frames must follow the last measured active-window jitter impairment", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");
  const [t] = scheduleFaults(
    buildPlan("rtp_jitter", "caller"),
    [
      {
        ...SCOPE,
        eventId: "f",
        type: "rtp_frame",
        direction: "caller",
        source: "ua_to_pbx_rtp",
        channelIdHash: CHANNEL_ID_HASH,
        atMs: 40,
        sequenceNumber: 1002,
      },
    ],
    NOW_MS,
  );

  const dbl = applyJitter(applyJitter(c, 3, [8]), 7, [8]);
  const silentFrom140 = dbl.map((p) =>
    p.arrivalMs >= 140
      ? {
          ...p,
          payload: new Uint8Array(SAMPLES_PER_PACKET).fill(PCMU_SILENCE_BYTE),
        }
      : p,
  );
  const obsSilent140 = buildObserved(t, {
    mediaCapture: buildCapture(silentFrom140, d),
  });
  const mediaSilent140 = assessRtpFaultMedia({
    trigger: t,
    fault: obsSilent140.fault,
    recovery: obsSilent140.recovery,
    capture: obsSilent140.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(mediaSilent140.ok, false);
  assert.equal(mediaSilent140.faultVerified, true);
  assert.equal(mediaSilent140.stage, "recovery");
  assert.equal(mediaSilent140.reason, "silent_recovery_audio");
  assert.equal(
    assessRecovery(t, obsSilent140, NOW_MS).firstFailedStage,
    "recovery",
  );

  // Full non-silent audio passes with only frames strictly after 148 ms (seq 1008, 1009)
  const obsFull = buildObserved(t, { mediaCapture: buildCapture(dbl, d) });
  const mediaFull = assessRtpFaultMedia({
    trigger: t,
    fault: obsFull.fault,
    recovery: obsFull.recovery,
    capture: obsFull.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(mediaFull.ok, true);
  assert.equal(mediaFull.measured.recoveryWindow.receivedFrameCount, 2);
  assert.equal(assessRecovery(t, obsFull, NOW_MS).ok, true);

  // Silent after first jitter pulse (68 ms) is also rejected
  const silentAfter68 = dbl.map((p) =>
    p.arrivalMs > 68
      ? {
          ...p,
          payload: new Uint8Array(SAMPLES_PER_PACKET).fill(PCMU_SILENCE_BYTE),
        }
      : p,
  );
  const obsSilent68 = buildObserved(t, {
    mediaCapture: buildCapture(silentAfter68, d),
  });
  assert.equal(
    assessRecovery(t, obsSilent68, NOW_MS).firstFailedStage,
    "recovery",
  );

  // Persistent step shift ending with silence in recovery rejects; non-silent tail passes
  const stepShift = c.map((p, idx) =>
    idx >= 7 ? { ...p, arrivalMs: p.arrivalMs + 8 } : clonePacket(p),
  );
  const stepSilent = stepShift.map((p) =>
    p.arrivalMs >= 168
      ? {
          ...p,
          payload: new Uint8Array(SAMPLES_PER_PACKET).fill(PCMU_SILENCE_BYTE),
        }
      : p,
  );
  const obsStepSilent = buildObserved(t, {
    mediaCapture: buildCapture(stepSilent, d),
    recoveryOverrides: { atMs: 220 },
    cleanupOverrides: { atMs: 240 },
  });
  assert.equal(
    assessRtpFaultMedia({
      trigger: t,
      fault: obsStepSilent.fault,
      recovery: obsStepSilent.recovery,
      capture: obsStepSilent.mediaCapture,
      nowMs: NOW_MS,
    }).reason,
    "silent_recovery_audio",
  );
  const obsStepOk = buildObserved(t, {
    mediaCapture: buildCapture(stepShift, d),
    recoveryOverrides: { atMs: 220 },
    cleanupOverrides: { atMs: 240 },
  });
  assert.equal(assessRecovery(t, obsStepOk, NOW_MS).ok, true);
});

test("PR #4133 rework #4: clean long tail decaying full-track RFC jitter does not erase valid active-window jitter", () => {
  const t = triggerFor("rtp_jitter", "caller", { cleanupTimeoutMs: 12000 });
  const measuredByCount = new Map();
  for (const count of [12, 500]) {
    const c = buildTrack("caller", { count });
    const d = buildTrack("callee", { count });
    const a = applyJitter(c, 3, [8]);
    const obs = buildObserved(t, {
      mediaCapture: buildCapture(a, d),
      cleanupOverrides: { atMs: 10000 },
    });
    const media = assessRtpFaultMedia({
      trigger: t,
      fault: obs.fault,
      recovery: obs.recovery,
      capture: obs.mediaCapture,
      nowMs: 10000,
    });
    assert.equal(media.ok, true, `count=${count}`);
    assert.equal(assessRecovery(t, obs, 10000).ok, true, `count=${count}`);
    measuredByCount.set(count, media.measured);
  }
  assert.equal(
    measuredByCount.get(500).activeWindow.jitterMs,
    measuredByCount.get(12).activeWindow.jitterMs,
  );
  assert.ok(
    measuredByCount.get(500).fullTrack.caller.analysis.jitterMs < 1e-12,
  );

  // Clean 500-packet track still fails closed
  const cleanObs = buildObserved(t, {
    mediaCapture: buildCapture(
      buildTrack("caller", { count: 500 }),
      buildTrack("callee", { count: 500 }),
    ),
    cleanupOverrides: { atMs: 10000 },
  });
  const cleanMedia = assessRtpFaultMedia({
    trigger: t,
    fault: cleanObs.fault,
    recovery: cleanObs.recovery,
    capture: cleanObs.mediaCapture,
    nowMs: 10000,
  });
  assert.equal(cleanMedia.ok, false);
  assert.equal(cleanMedia.reason, "unverified_rtp_fault");
});

// --- PR #4133 round-2 Codex rework regressions (HEAD 5fd28fb6e, Findings #1-#3) ---

test("PR #4133 round-2 #1: unpinned pre-trigger delayed frames are excluded while preserving active, reorder, late trigger, and wraparound positives", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");
  const delayedPre = applyJitter(c, 1, [50]); // 1001 delayed 20 -> 70 ms
  const nonReorderPreDelay = applyJitter(c, 1, [20]); // 1001 delayed 20 -> 40 ms
  const delayedActive = applyJitter(c, 3, [50]); // 1003 delayed 60 -> 110 ms

  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    const t = triggerFor(kind); // 40 ms, no sequenceNumber
    const obsDelayedPre = buildObserved(t, {
      mediaCapture: buildCapture(delayedPre, d),
    });
    const mediaPre = assessRtpFaultMedia({
      trigger: t,
      fault: obsDelayedPre.fault,
      recovery: obsDelayedPre.recovery,
      capture: obsDelayedPre.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(mediaPre.ok, false, `unpinned:${kind}`);
    assert.equal(mediaPre.stage, "fault", `unpinned:${kind}`);
    assert.equal(mediaPre.reason, "unverified_rtp_fault", `unpinned:${kind}`);
    const resPre = assessRecovery(t, obsDelayedPre, NOW_MS);
    assert.equal(resPre.ok, false, `assess:${kind}`);
    assert.equal(resPre.firstFailedStage, "fault", `assess:${kind}`);
    assert.equal(resPre.reason, "invalid_fault", `assess:${kind}`);

    // Clean track still fails closed
    assert.equal(
      assessRecovery(
        t,
        buildObserved(t, { mediaCapture: buildCapture(c, d) }),
        NOW_MS,
      ).ok,
      false,
      `clean:${kind}`,
    );

    // Pinned sequenceNumber=1002 still fails closed
    const [tPin] = scheduleFaults(
      buildPlan(kind, "caller"),
      [
        {
          ...SCOPE,
          eventId: `pin-${kind}`,
          type: "rtp_frame",
          direction: "caller",
          source: "ua_to_pbx_rtp",
          channelIdHash: CHANNEL_ID_HASH,
          atMs: 40,
          sequenceNumber: 1002,
        },
      ],
      NOW_MS,
    );
    assert.equal(
      assessRecovery(
        tPin,
        buildObserved(tPin, { mediaCapture: buildCapture(delayedPre, d) }),
        NOW_MS,
      ).ok,
      false,
      `pinned:${kind}`,
    );
  }

  // Non-reordering pre-trigger delay (1001 delayed 20 -> 40 ms) rejected for rtp_jitter
  {
    const tJit = triggerFor("rtp_jitter");
    const mediaNonReorder = assessRtpFaultMedia({
      trigger: tJit,
      fault: buildObserved(tJit).fault,
      recovery: buildObserved(tJit).recovery,
      capture: buildCapture(nonReorderPreDelay, d),
      nowMs: NOW_MS,
    });
    assert.equal(mediaNonReorder.ok, false);
    assert.equal(mediaNonReorder.reason, "unverified_rtp_fault");
  }

  // Genuine active delay (index 3 +50 ms) passes for rtp_jitter and rtp_reorder
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    const t = triggerFor(kind);
    assert.equal(
      assessRecovery(
        t,
        buildObserved(t, { mediaCapture: buildCapture(delayedActive, d) }),
        NOW_MS,
      ).ok,
      true,
      `active:${kind}`,
    );
  }

  // Unpinned legitimate trigger-frame reorder and late trigger-frame arrival pass rtp_reorder and fail rtp_loss
  const reorderedTrigger = applyReorder(c, 2, 10); // 1002 arrives at 70 ms
  const lateTrigger = c
    .map((p) => (p.sequenceNumber === 1002 ? { ...p, arrivalMs: 110 } : p))
    .sort((a, b) => a.arrivalMs - b.arrivalMs);
  for (const [label, capture] of [
    ["reordered_trigger", reorderedTrigger],
    ["late_trigger", lateTrigger],
  ]) {
    const tReorder = triggerFor("rtp_reorder");
    assert.equal(
      assessRecovery(
        tReorder,
        buildObserved(tReorder, { mediaCapture: buildCapture(capture, d) }),
        NOW_MS,
      ).ok,
      true,
      `${label}:rtp_reorder`,
    );
    const tLoss = triggerFor("rtp_loss");
    assert.equal(
      assessRecovery(
        tLoss,
        buildObserved(tLoss, { mediaCapture: buildCapture(capture, d) }),
        NOW_MS,
      ).ok,
      false,
      `${label}:rtp_loss`,
    );
  }

  // 16-bit wraparound: old frame 65535 delayed to 70 ms rejected; trigger seq 0 reordered to 70 ms passes
  const wrapBaseTs = (TS_MOD - 2 * SAMPLES_PER_PACKET) >>> 0;
  const wrapCaller = buildTrack("caller", {
    baseSeq: 65534,
    baseTs: wrapBaseTs,
  });
  const wrapCallee = buildTrack("callee", {
    baseSeq: 65534,
    baseTs: wrapBaseTs,
  });
  const wrapPreDelay = applyJitter(wrapCaller, 1, [50]); // seq 65535: 20 -> 70 ms
  const wrapTriggerReorder = applyReorder(wrapCaller, 2, 10); // seq 0: 40 -> 70 ms
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    const t = triggerFor(kind);
    assert.equal(
      assessRecovery(
        t,
        buildObserved(t, {
          mediaCapture: buildCapture(wrapPreDelay, wrapCallee),
        }),
        NOW_MS,
      ).ok,
      false,
      `wrapPreDelay:${kind}`,
    );
    assert.equal(
      assessRecovery(
        t,
        buildObserved(t, {
          mediaCapture: buildCapture(wrapTriggerReorder, wrapCallee),
        }),
        NOW_MS,
      ).ok,
      true,
      `wrapTriggerReorder:${kind}`,
    );
  }

  // Delayed pre-trigger frame PLUS genuine active impairment passes
  for (const [kind, combined] of [
    ["rtp_loss", applyLoss(delayedPre, 4, 1)],
    ["rtp_jitter", applyJitter(delayedPre, 4, [8])],
    ["rtp_reorder", applyReorder(delayedPre, 4)],
  ]) {
    const t = triggerFor(kind);
    assert.equal(
      assessRecovery(
        t,
        buildObserved(t, { mediaCapture: buildCapture(combined, d) }),
        NOW_MS,
      ).ok,
      true,
      `combined:${kind}`,
    );
  }
});

test("PR #4133 round-2 #2: opposite-direction late gap-fill packets cannot cover active-fault or recovery windows", () => {
  const [t] = scheduleFaults(
    {
      ...SCOPE,
      seed: "round2-opposite-gapfill",
      operationRef: "operation-media",
      startedAtMs: 10,
      triggerTimeoutMs: 20,
      recoveryTimeoutMs: 200,
      cleanupTimeoutMs: 10,
      faults: ["rtp_loss"],
      handoff: null,
      direction: "caller",
      channelIdHash: CHANNEL_ID_HASH,
    },
    [
      {
        ...SCOPE,
        eventId: "frame",
        type: "rtp_frame",
        direction: "caller",
        source: "ua_to_pbx_rtp",
        channelIdHash: CHANNEL_ID_HASH,
        atMs: 20,
        sequenceNumber: 1001,
      },
    ],
    20,
  );
  const caller = buildTrack("caller", { count: 8 }).filter((_, i) => i !== 5);
  const d = buildTrack("callee", { count: 8 });
  const makeObs = (callee) =>
    buildObserved(t, {
      mediaCapture: buildCapture(caller, callee),
      faultOverrides: { atMs: 85 },
      recoveryOverrides: { atMs: 140 },
      cleanupOverrides: { atMs: 145 },
    });

  for (const [label, callee] of [
    ["0_4", [d[0], d[4]]],
    [
      "0_4_late1@100_late2@120",
      [d[0], d[4], { ...d[1], arrivalMs: 100 }, { ...d[2], arrivalMs: 120 }],
    ],
    [
      "0_late1@100_late2@120",
      [d[0], { ...d[1], arrivalMs: 100 }, { ...d[2], arrivalMs: 120 }],
    ],
  ]) {
    const obs = makeObs(callee);
    const media = assessRtpFaultMedia({
      trigger: t,
      fault: obs.fault,
      recovery: obs.recovery,
      capture: obs.mediaCapture,
      nowMs: 150,
      dispatchedAtMs: 85,
    });
    assert.equal(media.ok, false, label);
    assert.equal(media.stage, "fault", label);
    assert.equal(media.reason, "incomplete_bidirectional_capture", label);
    assert.equal(
      assessRecovery(t, obs, 150, undefined, { dispatchedAtMs: 85 }).ok,
      false,
      `assess:${label}`,
    );
  }

  // Valid active coverage (d[5]) with only an old late packet (d[2]@120) in recovery fails at recovery
  {
    const obs = makeObs([d[0], d[4], d[5], { ...d[2], arrivalMs: 120 }]);
    const media = assessRtpFaultMedia({
      trigger: t,
      fault: obs.fault,
      recovery: obs.recovery,
      capture: obs.mediaCapture,
      nowMs: 150,
      dispatchedAtMs: 85,
    });
    assert.equal(media.ok, false);
    assert.equal(media.faultVerified, true);
    assert.equal(media.stage, "recovery");
    assert.equal(media.reason, "incomplete_bidirectional_capture");
  }

  // Positive controls: full d and [d[0], d[4], d[5], d[6]] pass
  for (const [label, callee] of [
    ["full", d],
    ["0_4_5_6", [d[0], d[4], d[5], d[6]]],
  ]) {
    const obs = makeObs(callee);
    assert.equal(
      assessRecovery(t, obs, 150, undefined, { dispatchedAtMs: 85 }).ok,
      true,
      `positive:${label}`,
    );
  }
});

test("PR #4133 round-2 #3: pre-trigger packet matching a new step-shift offset cannot roll back jitter recovery floor", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");
  const [t] = scheduleFaults(
    buildPlan("rtp_jitter", "caller"),
    [
      {
        ...SCOPE,
        eventId: "f",
        type: "rtp_frame",
        direction: "caller",
        source: "ua_to_pbx_rtp",
        channelIdHash: CHANNEL_ID_HASH,
        atMs: 40,
        sequenceNumber: 1002,
      },
    ],
    NOW_MS,
  );
  const stepShift = c.map((p, idx) =>
    idx >= 7 ? { ...p, arrivalMs: p.arrivalMs + 8 } : clonePacket(p),
  );
  const stepSilent = stepShift.map((p) =>
    p.arrivalMs >= 168
      ? {
          ...p,
          payload: new Uint8Array(SAMPLES_PER_PACKET).fill(PCMU_SILENCE_BYTE),
        }
      : p,
  );

  for (const offset of [0, 7, 8, 9]) {
    const obsSilent = buildObserved(t, {
      mediaCapture: buildCapture(applyJitter(stepSilent, 1, [offset]), d),
      recoveryOverrides: { atMs: 220 },
      cleanupOverrides: { atMs: 240 },
    });
    const mediaSilent = assessRtpFaultMedia({
      trigger: t,
      fault: obsSilent.fault,
      recovery: obsSilent.recovery,
      capture: obsSilent.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(mediaSilent.ok, false, `silent:${offset}`);
    assert.equal(mediaSilent.faultVerified, true, `silent:${offset}`);
    assert.equal(mediaSilent.stage, "recovery", `silent:${offset}`);
    assert.equal(
      mediaSilent.reason,
      "silent_recovery_audio",
      `silent:${offset}`,
    );
    const resSilent = assessRecovery(t, obsSilent, NOW_MS);
    assert.equal(resSilent.ok, false, `assessSilent:${offset}`);
    assert.equal(
      resSilent.firstFailedStage,
      "recovery",
      `assessSilent:${offset}`,
    );
    assert.equal(
      resSilent.reason,
      "missing_recovery_proof",
      `assessSilent:${offset}`,
    );

    const obsOk = buildObserved(t, {
      mediaCapture: buildCapture(applyJitter(stepShift, 1, [offset]), d),
      recoveryOverrides: { atMs: 220 },
      cleanupOverrides: { atMs: 240 },
    });
    const mediaOk = assessRtpFaultMedia({
      trigger: t,
      fault: obsOk.fault,
      recovery: obsOk.recovery,
      capture: obsOk.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(mediaOk.ok, true, `voiced:${offset}`);
    assert.equal(
      mediaOk.measured.recoveryWindow.receivedFrameCount,
      3,
      `voicedFrames:${offset}`,
    );
    assert.equal(
      assessRecovery(t, obsOk, NOW_MS).ok,
      true,
      `assessOk:${offset}`,
    );
  }

  // Pulse right on first active packet (1002 +8, then baseline) still passes
  assert.equal(
    assessRecovery(
      t,
      buildObserved(t, {
        mediaCapture: buildCapture(applyJitter(c, 2, [8]), d),
      }),
      NOW_MS,
    ).ok,
    true,
  );

  // Pulse at 1002 (+8) -> return at 1003 (0) -> persistent shift at 1004+ (+8) ending in silence from 1005+ fails
  const pulseThenStepSilent = c.map((p, idx) => {
    const copy = clonePacket(p);
    if (idx === 2 || idx >= 4) copy.arrivalMs += 8;
    if (idx >= 5) {
      copy.payload = new Uint8Array(SAMPLES_PER_PACKET).fill(PCMU_SILENCE_BYTE);
    }
    return copy;
  });
  const obsPulseStepSilent = buildObserved(t, {
    mediaCapture: buildCapture(pulseThenStepSilent, d),
    recoveryOverrides: { atMs: 220 },
    cleanupOverrides: { atMs: 240 },
  });
  const mediaPulseStepSilent = assessRtpFaultMedia({
    trigger: t,
    fault: obsPulseStepSilent.fault,
    recovery: obsPulseStepSilent.recovery,
    capture: obsPulseStepSilent.mediaCapture,
    nowMs: NOW_MS,
  });
  assert.equal(mediaPulseStepSilent.ok, false);
  assert.equal(mediaPulseStepSilent.faultVerified, true);
  assert.equal(mediaPulseStepSilent.stage, "recovery");
  assert.equal(mediaPulseStepSilent.reason, "silent_recovery_audio");
});

test("PR #4165: unpinned RTP event and adjacent wrong pin use an independently corroborated media clock", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");
  const media = (trigger, caller, faultAtMs, dispatchedAtMs) => {
    const observed = buildObserved(trigger, {
      mediaCapture: buildCapture(caller, d),
      faultOverrides: { atMs: faultAtMs },
    });
    const args = {
      trigger,
      fault: observed.fault,
      recovery: observed.recovery,
      capture: observed.mediaCapture,
      nowMs: NOW_MS,
      dispatchedAtMs,
    };
    return [
      assessRtpFaultMedia(args),
      assessRecovery(trigger, observed, NOW_MS, undefined, { dispatchedAtMs }),
    ];
  };
  for (const [drop, expected] of [
    [4, false],
    [5, true],
  ]) {
    for (const offset of [0, 4, 5, 6]) {
      const caller = c
        .map((p, i) => ({
          ...p,
          arrivalMs: p.arrivalMs + ([3, 5].includes(i) ? offset : 0),
        }))
        .filter((_, i) => i !== drop);
      const [direct, policy] = media(triggerFor("rtp_loss"), caller, 100, 85);
      assert.equal(direct.ok, expected, `loss:${drop}:${offset}:direct`);
      assert.equal(policy.ok, expected, `loss:${drop}:${offset}:policy`);
    }
  }
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    for (const offset of [0, 1, 2]) {
      const caller = c.map((p, i) => ({
        ...p,
        arrivalMs:
          i === 5
            ? kind === "rtp_jitter"
              ? 110
              : 130
            : p.arrivalMs + ([0, 2, 3, 4].includes(i) ? offset : 0),
      }));
      const [direct, policy] = media(triggerFor(kind), caller, 120, 101);
      assert.equal(direct.ok, false, `${kind}:${offset}:direct`);
      assert.equal(policy.ok, false, `${kind}:${offset}:policy`);
    }
  }
  for (const offset of [0, 1, 2, 3]) {
    for (const voiced of [false, true]) {
      const caller = c
        .map((p, i) => ({
          ...p,
          arrivalMs:
            i === 5 ? 115 : p.arrivalMs + ([0, 2].includes(i) ? offset : 0),
          payload:
            !voiced && i >= 6 ? new Uint8Array(160).fill(0xff) : p.payload,
        }))
        .filter((_, i) => i !== 3);
      const [direct, policy] = media(triggerFor("rtp_loss"), caller, 101, 45);
      assert.equal(direct.ok, voiced, `recovery:${offset}:${voiced}:direct`);
      assert.equal(policy.ok, voiced, `recovery:${offset}:${voiced}:policy`);
      if (!voiced) assert.equal(direct.reason, "silent_recovery_audio");
    }
  }
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    const [trigger] = scheduleFaults(
      buildPlan(kind),
      [
        {
          ...SCOPE,
          eventId: "wrong-neighbor",
          type: "rtp_frame",
          direction: "caller",
          source: "ua_to_pbx_rtp",
          channelIdHash: CHANNEL_ID_HASH,
          atMs: 40,
          sequenceNumber: 1001,
        },
      ],
      NOW_MS,
    );
    for (const offset of [0, 1, 2]) {
      const caller = c
        .map((p, i) => ({
          ...p,
          arrivalMs:
            i === 0
              ? offset
              : i === 4 && kind !== "rtp_loss"
                ? kind === "rtp_jitter"
                  ? 90
                  : 110
                : p.arrivalMs,
        }))
        .filter((_, i) => kind !== "rtp_loss" || i !== 4);
      const [direct, policy] = media(trigger, caller, 100, 85);
      assert.equal(direct.ok, false, `wrong-pin:${kind}:${offset}:direct`);
      assert.equal(policy.ok, false, `wrong-pin:${kind}:${offset}:policy`);
    }
  }
});

test("PR #4133 round-3 #1: post-window tail timing cannot alter active-window frame attribution", () => {
  const c0 = buildTrack("caller", { count: 20 });
  const d0 = buildTrack("callee", { count: 20 });
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    const t = triggerFor(kind);
    for (const tailShift of [0, 19, 20]) {
      // Pre-trigger c[1] 20 -> 70 ms only + post-window tail shift must remain rejected
      const cBad = c0.map((p, i) => {
        const copy = clonePacket(p);
        if (i === 1) copy.arrivalMs = 70;
        if (i >= 10) copy.arrivalMs += tailShift;
        return copy;
      });
      const oBad = buildObserved(t, { mediaCapture: buildCapture(cBad, d0) });
      const mBad = assessRtpFaultMedia({
        trigger: t,
        fault: oBad.fault,
        recovery: oBad.recovery,
        capture: oBad.mediaCapture,
        nowMs: NOW_MS,
      });
      assert.equal(mBad.ok, false, `${kind}:c1=70:tail+${tailShift}`);
      assert.equal(mBad.stage, "fault", `${kind}:c1=70:tail+${tailShift}`);
      assert.equal(
        mBad.reason,
        "unverified_rtp_fault",
        `${kind}:c1=70:tail+${tailShift}`,
      );
      const pBad = assessRecovery(t, oBad, NOW_MS);
      assert.equal(pBad.ok, false, `policy:${kind}:c1=70:tail+${tailShift}`);
      assert.equal(
        pBad.firstFailedStage,
        "fault",
        `policy:${kind}:c1=70:tail+${tailShift}`,
      );
      assert.equal(
        pBad.reason,
        "invalid_fault",
        `policy:${kind}:c1=70:tail+${tailShift}`,
      );

      // Genuine active delay c[3] +50 ms with any tail shift passes
      const cGood = c0.map((p, i) => {
        const copy = clonePacket(p);
        if (i === 3) copy.arrivalMs += 50;
        if (i >= 10) copy.arrivalMs += tailShift;
        return copy;
      });
      const oGood = buildObserved(t, { mediaCapture: buildCapture(cGood, d0) });
      assert.equal(
        assessRecovery(t, oGood, NOW_MS).ok,
        true,
        `${kind}:c3+50:tail+${tailShift}`,
      );
    }

    // Reverse false-reject: pinned trigger 1002 at 40 ms with c[2] 40 -> 70 ms and tail -1 ms passes
    const [tPin] = scheduleFaults(
      buildPlan(kind),
      [
        {
          ...SCOPE,
          eventId: "f",
          type: "rtp_frame",
          direction: "caller",
          source: "ua_to_pbx_rtp",
          channelIdHash: CHANNEL_ID_HASH,
          atMs: 40,
          sequenceNumber: 1002,
        },
      ],
      NOW_MS,
    );
    for (const tailShift of [0, -1]) {
      const cRev = c0.map((p, i) => {
        const copy = clonePacket(p);
        if (i === 2) copy.arrivalMs = 70;
        if (i >= 10) copy.arrivalMs += tailShift;
        return copy;
      });
      const oRev = buildObserved(tPin, {
        mediaCapture: buildCapture(cRev, d0),
      });
      assert.equal(
        assessRecovery(tPin, oRev, NOW_MS).ok,
        true,
        `rev:${kind}:c2=70:tail${tailShift}`,
      );
    }
  }

  // Active-window step shift does not admit reordered pre-trigger c[1] 20 -> 70 ms for rtp_reorder
  {
    const tReorder = triggerFor("rtp_reorder");
    const cStep = c0.map((p, i) => {
      const copy = clonePacket(p);
      if (i === 1) copy.arrivalMs = 70;
      else if (i >= 2 && i <= 9) copy.arrivalMs += 20;
      return copy;
    });
    const oStep = buildObserved(tReorder, {
      mediaCapture: buildCapture(cStep, d0),
    });
    const mStep = assessRtpFaultMedia({
      trigger: tReorder,
      fault: oStep.fault,
      recovery: oStep.recovery,
      capture: oStep.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(mStep.ok, false);
    assert.equal(mStep.stage, "fault");
    assert.equal(mStep.reason, "unverified_rtp_fault");
  }
});

test("PR #4133 round-3 #2: single pre-trigger offset cannot rehabilitate pulse-then-step silence as recovery", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");
  const [t] = scheduleFaults(
    buildPlan("rtp_jitter", "caller"),
    [
      {
        ...SCOPE,
        eventId: "f",
        type: "rtp_frame",
        direction: "caller",
        source: "ua_to_pbx_rtp",
        channelIdHash: CHANNEL_ID_HASH,
        atMs: 40,
        sequenceNumber: 1002,
      },
    ],
    NOW_MS,
  );
  for (const offset of [0, 1, 7, 8, 9, -1]) {
    const buildPulseStep = (silent) =>
      c.map((p, idx) => {
        const copy = clonePacket(p);
        if (idx === 1) copy.arrivalMs += offset;
        if (idx === 2 || idx >= 4) copy.arrivalMs += 8;
        if (silent && idx >= 5) {
          copy.payload = new Uint8Array(SAMPLES_PER_PACKET).fill(
            PCMU_SILENCE_BYTE,
          );
        }
        return copy;
      });
    const oSil = buildObserved(t, {
      mediaCapture: buildCapture(buildPulseStep(true), d),
      recoveryOverrides: { atMs: 220 },
      cleanupOverrides: { atMs: 240 },
    });
    const mSil = assessRtpFaultMedia({
      trigger: t,
      fault: oSil.fault,
      recovery: oSil.recovery,
      capture: oSil.mediaCapture,
      nowMs: NOW_MS,
    });
    assert.equal(mSil.ok, false, `silent:${offset}`);
    assert.equal(mSil.faultVerified, true, `silent:${offset}`);
    assert.equal(mSil.stage, "recovery", `silent:${offset}`);
    assert.equal(mSil.reason, "silent_recovery_audio", `silent:${offset}`);
    const pSil = assessRecovery(t, oSil, NOW_MS);
    assert.equal(pSil.ok, false, `policySilent:${offset}`);
    assert.equal(pSil.firstFailedStage, "recovery", `policySilent:${offset}`);
    assert.equal(
      pSil.reason,
      "missing_recovery_proof",
      `policySilent:${offset}`,
    );

    const oOk = buildObserved(t, {
      mediaCapture: buildCapture(buildPulseStep(false), d),
      recoveryOverrides: { atMs: 220 },
      cleanupOverrides: { atMs: 240 },
    });
    assert.equal(assessRecovery(t, oOk, NOW_MS).ok, true, `voiced:${offset}`);
  }

  // First-packet single pulse (+8, then baseline) still passes
  assert.equal(
    assessRecovery(
      t,
      buildObserved(t, {
        mediaCapture: buildCapture(applyJitter(c, 2, [8]), d),
      }),
      NOW_MS,
    ).ok,
    true,
  );
});

test("PR #4165: one pre-event packet cannot prove a new jitter step has returned to baseline", () => {
  const d = buildTrack("callee");
  for (const seq of [undefined, 1001]) {
    const [trigger] = scheduleFaults(
      buildPlan("rtp_jitter", "caller", { startedAtMs: 20 }),
      [
        {
          ...SCOPE,
          eventId: `single-pre-${seq}`,
          type: "rtp_frame",
          direction: "caller",
          source: RTP_SOURCE_BY_DIRECTION.caller,
          channelIdHash: CHANNEL_ID_HASH,
          atMs: 20,
          ...(seq === undefined ? {} : { sequenceNumber: seq }),
        },
      ],
      NOW_MS,
    );
    for (const [tail, reason] of [
      ["silent", "silent_recovery_audio"],
      ["missing", "missing_recovery_audio"],
      ["voiced", null],
    ]) {
      const caller = buildTrack("caller")
        .slice(0, 7)
        .map((p, i) => ({
          ...p,
          arrivalMs: [2, 20, 40, 68, 80, 102, 122][i],
          payload:
            i === 6 && tail === "silent"
              ? new Uint8Array(160).fill(PCMU_SILENCE_BYTE)
              : p.payload,
        }))
        .filter((_, i) => tail !== "missing" || i !== 6);
      const observed = buildObserved(trigger, {
        mediaCapture: buildCapture(caller, d),
        faultOverrides: { atMs: 60 },
        recoveryOverrides: { atMs: 140 },
      });
      const media = assessRtpFaultMedia({
        trigger,
        fault: observed.fault,
        recovery: observed.recovery,
        capture: observed.mediaCapture,
        nowMs: NOW_MS,
        dispatchedAtMs: 20,
      });
      assert.equal(
        media.ok,
        tail === "voiced",
        `${seq}:${tail}:${media.reason}`,
      );
      if (reason) assert.equal(media.reason, reason, `${seq}:${tail}`);
    }
  }
});

test("PR #4165: a delayed older sequence is not a competing event when the pinned event clock is independently supported", () => {
  const d = buildTrack("callee");
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    const [trigger] = scheduleFaults(
      buildPlan(kind, "caller", { triggerTimeoutMs: 50 }),
      [
        {
          ...SCOPE,
          eventId: `late-pre-${kind}`,
          type: "rtp_frame",
          direction: "caller",
          source: RTP_SOURCE_BY_DIRECTION.caller,
          channelIdHash: CHANNEL_ID_HASH,
          atMs: 40,
          sequenceNumber: 1002,
        },
      ],
      NOW_MS,
    );
    for (const late of [35, 39, 41, 45, 70]) {
      const c = buildTrack("caller").map((p, i) => ({
        ...p,
        arrivalMs: i === 1 ? late : p.arrivalMs,
      }));
      const impaired =
        kind === "rtp_loss"
          ? applyLoss(c, 4, 1)
          : kind === "rtp_jitter"
            ? applyJitter(c, 4, [8])
            : applyReorder(c, 4, 10);
      const o = buildObserved(trigger, {
        mediaCapture: buildCapture(impaired, d),
        faultOverrides: { atMs: 100 },
      });
      const media = assessRtpFaultMedia({
        trigger,
        fault: o.fault,
        recovery: o.recovery,
        capture: o.mediaCapture,
        nowMs: NOW_MS,
        dispatchedAtMs: 65,
      });
      assert.equal(media.ok, true, `${kind}:${late}:${media.reason}`);
    }
  }
});

test("PR #4133 round-4: pinned RTP time excludes old loss, jitter, reorder and recovery audio despite neighbor offsets", () => {
  const d = buildTrack("callee");
  const pinnedAt20 = (kind) => {
    const [t] = scheduleFaults(
      buildPlan(kind, "caller", { startedAtMs: 20 }),
      [
        {
          ...SCOPE,
          eventId: `at20-${kind}`,
          type: "rtp_frame",
          direction: "caller",
          source: RTP_SOURCE_BY_DIRECTION.caller,
          channelIdHash: CHANNEL_ID_HASH,
          atMs: 20,
          sequenceNumber: 1001,
        },
      ],
      NOW_MS,
    );
    assert.equal(t.status, "triggered");
    return t;
  };
  const assess = (t, packets, dispatchedAtMs, faultAtMs) => {
    const o = buildObserved(t, {
      mediaCapture: buildCapture(packets, d),
      faultOverrides: { atMs: faultAtMs },
      recoveryOverrides: { atMs: 180 },
    });
    return assessRtpFaultMedia({
      trigger: t,
      fault: o.fault,
      recovery: o.recovery,
      capture: o.mediaCapture,
      nowMs: NOW_MS,
      dispatchedAtMs,
    });
  };
  const loss = pinnedAt20("rtp_loss");
  for (const delta of [0, 4, 5, 6]) {
    const shifted = buildTrack("caller").map((p, i) => ({
      ...p,
      arrivalMs: p.arrivalMs + ([3, 5].includes(i) ? delta : 0),
    }));
    assert.equal(
      assess(loss, applyLoss(shifted, 4, 1), 85, 100).ok,
      false,
      `loss:${delta}`,
    );
    assert.equal(
      assess(loss, applyLoss(shifted, 5, 1), 85, 100).ok,
      true,
      `loss-valid:${delta}`,
    );
  }
  for (const kind of ["rtp_jitter", "rtp_reorder"]) {
    const t = pinnedAt20(kind);
    for (const delta of [0, 1, 2]) {
      const old = buildTrack("caller").map((p, i) => ({
        ...p,
        arrivalMs:
          i === 5
            ? kind === "rtp_jitter"
              ? 110
              : 130
            : p.arrivalMs + ([0, 2, 3, 4].includes(i) ? delta : 0),
      }));
      assert.equal(assess(t, old, 101, 120).ok, false, `${kind}:${delta}`);
    }
  }
  for (const delta of [0, 1, 2, 3]) {
    const c = buildTrack("caller")
      .map((p, i) => ({
        ...p,
        arrivalMs:
          i === 5 ? 115 : p.arrivalMs + ([0, 2].includes(i) ? delta : 0),
        payload: i >= 6 ? new Uint8Array(160).fill(0xff) : p.payload,
      }))
      .filter((_, i) => i !== 3);
    const result = assess(loss, c, 45, 101);
    assert.equal(result.ok, false, `recovery:${delta}`);
    assert.equal(result.stage, "recovery", `recovery:${delta}`);
    assert.equal(result.reason, "silent_recovery_audio", `recovery:${delta}`);
  }
});

test("PR #4133 round-4: pinned RTP epoch preserves early neighbor and genuine trigger impairment", () => {
  const d = buildTrack("callee");
  for (const kind of ["rtp_loss", "rtp_jitter", "rtp_reorder"]) {
    const [t] = scheduleFaults(
      buildPlan(kind),
      [
        {
          ...SCOPE,
          eventId: `round4-${kind}`,
          type: "rtp_frame",
          direction: "caller",
          source: RTP_SOURCE_BY_DIRECTION.caller,
          channelIdHash: CHANNEL_ID_HASH,
          atMs: 40,
          sequenceNumber: 1002,
        },
      ],
      NOW_MS,
    );
    assert.equal(t.status, "triggered");
    for (const preOffset of [-1, 0, 1]) {
      const c = buildTrack("caller").map((p, i) => ({
        ...p,
        arrivalMs: i === 1 ? p.arrivalMs + preOffset : p.arrivalMs,
      }));
      const impaired =
        kind === "rtp_loss"
          ? applyLoss(c, 2, 1)
          : kind === "rtp_jitter"
            ? applyJitter(c, 2, [30])
            : applyReorder(c, 2, 10);
      const o = buildObserved(t, { mediaCapture: buildCapture(impaired, d) });
      const direct = assessRtpFaultMedia({
        trigger: t,
        fault: o.fault,
        recovery: o.recovery,
        capture: o.mediaCapture,
        nowMs: NOW_MS,
      });
      assert.equal(
        direct.ok,
        true,
        `${kind}:preOffset=${preOffset}:media:${direct.reason}`,
      );
      const policy = assessRecovery(t, o, NOW_MS);
      assert.equal(
        policy.ok,
        true,
        `${kind}:preOffset=${preOffset}:policy:${policy.reason}`,
      );
    }
  }
});

test("PR #4133 round-3 #3: own-direction recovery rejects nominally pre-floor delayed old audio frames", () => {
  const c = buildTrack("caller");
  const d = buildTrack("callee");
  const t = triggerFor("rtp_loss");
  for (const [label, delay, silent, expectedOk] of [
    ["undelayed_silent", false, true, false],
    ["delayed_silent", true, true, false],
    ["undelayed_voiced", false, false, true],
    ["delayed_voiced", true, false, true],
  ]) {
    const caller = c
      .map((p, idx) => {
        const copy = clonePacket(p);
        if (delay && idx === 4) copy.arrivalMs = 110;
        if (delay && idx === 5) copy.arrivalMs = 115;
        if (silent && idx >= 5) {
          copy.payload = new Uint8Array(SAMPLES_PER_PACKET).fill(
            PCMU_SILENCE_BYTE,
          );
        }
        return copy;
      })
      .filter((_, idx) => idx !== 2);
    const o = buildObserved(t, {
      mediaCapture: buildCapture(caller, d),
      faultOverrides: { atMs: 100 },
    });
    const m = assessRtpFaultMedia({
      trigger: t,
      fault: o.fault,
      recovery: o.recovery,
      capture: o.mediaCapture,
      nowMs: NOW_MS,
    });
    const p = assessRecovery(t, o, NOW_MS);
    if (expectedOk) {
      assert.equal(m.ok, true, label);
      assert.equal(p.ok, true, label);
    } else {
      assert.equal(m.ok, false, label);
      assert.equal(m.faultVerified, true, label);
      assert.equal(m.stage, "recovery", label);
      assert.equal(m.reason, "silent_recovery_audio", label);
      assert.equal(p.ok, false, label);
      assert.equal(p.firstFailedStage, "recovery", label);
      assert.equal(p.reason, "missing_recovery_proof", label);
    }
  }
});

// ---- Packets of a real line --------------------------------------------------------
// Their arrivals always vary, and Asterisk sends nothing while it has no audio.

const REAL_TRIGGER = 150;
/** 0 to 1, the same in every run. */
const vary = (pos, salt = 0) =>
  (((pos + 1) * 7919 + salt * 104729) % 1009) / 1009;

/**
 * A caller's track whose packets come up to 1 ms late, and what the judge makes
 * of `impair` from the trigger on. The assistant pauses for `quiet` packets
 * from packet `from` on. The packets `held` arrive 18 ms late.
 */
function judgeRealLine(
  kind,
  impair,
  { pre = REAL_TRIGGER, quiet = 0, from = 20, held = [] } = {},
) {
  const late = (packets, salt) =>
    packets.map((packet, pos) => ({
      ...packet,
      arrivalMs: packet.arrivalMs + vary(pos, salt),
    }));
  const count = pre + 60;
  const triggeredAtMs = pre * PACKET_SPACING_MS;
  const caller = late(buildTrack("caller", { count }), 1);
  caller[pre].arrivalMs = triggeredAtMs;
  for (const at of held) caller[at].arrivalMs = at * PACKET_SPACING_MS + 18;
  const callee = late(buildTrack("callee", { count: count - quiet }), 2);
  for (const [at, packet] of callee.entries()) {
    if (at < from) continue;
    packet.arrivalMs += quiet * PACKET_SPACING_MS;
    packet.timestamp += quiet * SAMPLES_PER_PACKET;
    packet.marker = at === from && quiet > 0;
  }
  const nowMs = count * PACKET_SPACING_MS;
  const [trigger] = scheduleFaults(
    buildPlan(kind, "caller", {
      triggerTimeoutMs: triggeredAtMs,
      recoveryTimeoutMs: nowMs,
    }),
    [
      {
        ...SCOPE,
        eventId: "real",
        type: "rtp_frame",
        direction: "caller",
        channelIdHash: CHANNEL_ID_HASH,
        source: RTP_SOURCE_BY_DIRECTION.caller,
        atMs: triggeredAtMs,
        sequenceNumber: BASE_SEQ + pre,
      },
    ],
    nowMs,
  );
  assert.equal(trigger.status, "triggered");
  const mediaCapture = buildCapture(impair(caller, pre + 5), callee);
  const { fault, recovery } = buildObserved(trigger, {
    mediaCapture,
    faultOverrides: { atMs: triggeredAtMs + 30 * PACKET_SPACING_MS },
    recoveryOverrides: { atMs: triggeredAtMs + 55 * PACKET_SPACING_MS },
  });
  return assessRtpFaultMedia({
    trigger,
    fault,
    recovery,
    capture: mediaCapture,
    nowMs,
  });
}

/** Every second one of `count` packets waits `ms` longer. */
const delayed = (count, ms) => (packets, from) =>
  packets.map((packet, pos) =>
    pos >= from && pos < from + 2 * count && (pos - from) % 2 === 0
      ? { ...packet, arrivalMs: packet.arrivalMs + ms }
      : packet,
  );

test("jitter is told from how the arrivals of a real line vary by themselves", () => {
  const real = judgeRealLine("rtp_jitter", delayed(10, 15));
  assert.deepEqual([real.ok, real.reason], [true, null]);
  for (const [what, impair] of [
    ["nothing", (packets) => packets],
    ["a little more of the same", delayed(10, 1.5)],
    ["one stall of the sender", delayed(3, 15)],
  ]) {
    const { ok, stage, reason } = judgeRealLine("rtp_jitter", impair);
    assert.deepEqual(
      [ok, stage, reason],
      [false, "fault", "unverified_rtp_fault"],
      what,
    );
  }
  // Two seconds of packets do not show it. Then nothing can be told.
  const short = judgeRealLine("rtp_jitter", delayed(10, 15), { pre: 90 });
  assert.deepEqual(
    [short.ok, short.stage, short.reason],
    [false, "fault", "missing_pre_trigger_window"],
  );
});

test("loss and reordering are counted on a real line, and its own jitter is neither", () => {
  for (const [kind, impair] of [
    ["rtp_loss", (packets, from) => applyLoss(packets, from, 2)],
    ["rtp_reorder", (packets, from) => applyReorder(packets, from, 3)],
  ]) {
    const { ok, reason } = judgeRealLine(kind, impair);
    assert.deepEqual([ok, reason], [true, null], kind);
    const clean = judgeRealLine(kind, (packets) => packets);
    assert.deepEqual([clean.ok, clean.stage], [false, "fault"], kind);
  }
});

test("single packets that a real line holds back are no second clock", () => {
  for (const [kind, impair, held] of [
    // The delay ends with a packet that is as late as the one held before.
    ["rtp_jitter", delayed(10, 19), [60]],
    ["rtp_loss", (packets, from) => applyLoss(packets, from, 2), [60, 100]],
    ["rtp_reorder", (packets, at) => applyReorder(packets, at, 3), [60, 100]],
  ]) {
    const { ok, reason } = judgeRealLine(kind, impair, { held });
    assert.deepEqual([ok, reason], [true, null], kind);
  }
});

test("a pause of the PBX is no loss and moves no packet", () => {
  const lossy = (options) =>
    judgeRealLine(
      "rtp_loss",
      (packets, start) => applyLoss(packets, start, 2),
      options,
    );
  // Before the trigger, and from within the fault into the recovery.
  for (const options of [
    { quiet: 1 },
    { quiet: 40 },
    { quiet: 30, from: REAL_TRIGGER + 10 },
  ]) {
    const { ok, reason, measured } = lossy(options);
    assert.deepEqual([ok, reason], [true, null], JSON.stringify(options));
    assert.equal(measured.fullTrack.callee.analysis.lostPacketCount, 0);
  }
  // The assistant has to be heard while the caller's packets are hit.
  const silent = lossy({ quiet: REAL_TRIGGER + 20 });
  assert.deepEqual(
    [silent.ok, silent.stage, silent.reason],
    [false, "fault", "incomplete_bidirectional_capture"],
  );
});
