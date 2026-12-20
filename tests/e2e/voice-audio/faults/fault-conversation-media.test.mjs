import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  artifactRef,
  digestBytes,
  manifestBytes,
} from "../evidence/format.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import {
  PCMU_SILENCE_BYTE,
  analyzeBidirectionalCall,
} from "../rtp/track-analysis.mjs";
import { buildTrackEvidence } from "../rtp/track-evidence.mjs";
import {
  CONVERSATION_MEDIA_FAULT_KINDS,
  assessConversationFaultMedia,
  isConversationMediaFault,
} from "./fault-conversation-media.mjs";
import { scheduleFaults } from "./fault-policy.mjs";

register(
  `data:text/javascript,${encodeURIComponent(
    `export async function resolve(specifier, context, nextResolve) {
      if (specifier === "./audio-codec") return nextResolve(specifier + ".ts", context);
      return nextResolve(specifier, context);
    }`,
  )}`,
  import.meta.url,
);

const AUDIO_CODEC_URL = new URL(
  "../../../../apps/voice-media-worker/src/media/audio-codec.ts",
  import.meta.url,
);
const CONFIRMATION_ECHO_REFERENCE_URL = new URL(
  "../../../../apps/voice-media-worker/src/media/confirmation-echo-reference.ts",
  import.meta.url,
);
const TRANSFORM_TYPES_FLAG = "--experimental-transform-types";

async function importProductionModules() {
  try {
    return {
      ...(await import(AUDIO_CODEC_URL)),
      ...(await import(CONFIRMATION_ECHO_REFERENCE_URL)),
    };
  } catch (err) {
    if (
      err?.code !== "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" ||
      process.execArgv.includes(TRANSFORM_TYPES_FLAG)
    ) {
      throw err;
    }
    const child = spawnSync(
      process.execPath,
      [
        TRANSFORM_TYPES_FLAG,
        ...process.execArgv,
        fileURLToPath(import.meta.url),
        ...process.argv.slice(2),
      ],
      { stdio: "inherit" },
    );
    process.exit(child.status ?? 1);
  }
}

const { VoiceVadEchoGate, muLawToPcm16, ConfirmationEchoReference } =
  await importProductionModules();

const VAD_RMS_THRESHOLD = 400;
const SEQ_MOD = 0x10000;
const TS_MOD = 0x100000000;

const RUN_KEY = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const id = createCorrelationHasher(RUN_KEY);
const RUN_NAMESPACE_HASH = id("run", "conv-media");
const CALL_ID_HASH = id("call", "1");
const OTHER_CALL_ID_HASH = id("call", "2");
const SESSION_ID_HASH = id("session", "1");
const OTHER_SESSION_ID_HASH = id("session", "2");
const CHANNEL_ID_HASH = id("channel", "1");
const OTHER_CHANNEL_ID_HASH = id("channel", "2");
const EXTERNAL_MEDIA_ID_HASH = id("ext", "1");
const OLD_PLAYBACK_ID = id("playback", "old");
const NEW_PLAYBACK_ID = id("playback", "new");
const THIRD_PLAYBACK_ID = id("playback", "third");
const PROVIDER_SESSION_ID_HASH = id("provider", "1");
const RESPONSE_ID_HASH = id("response", "1");
const GENERATION = 3;
const OLD_PLAYBACK_GEN = 7;
const NEW_PLAYBACK_GEN = 8;

function alternatingPayload(a, b) {
  const payload = new Uint8Array(160);
  for (let i = 0; i < 160; i += 1) payload[i] = i % 2 === 0 ? a : b;
  return payload;
}

function silencePayload() {
  return new Uint8Array(160).fill(PCMU_SILENCE_BYTE);
}

// Distinct waveforms so ConfirmationEchoReference cleanly separates echo vs caller speech.
function sineMuLawPayload(freqHz, phaseOffset = 0, amplitude = 12000) {
  const payload = new Uint8Array(160);
  for (let i = 0; i < 160; i += 1) {
    const sample = Math.round(
      amplitude * Math.sin((2 * Math.PI * freqHz * (i + phaseOffset)) / 8000),
    );
    const sign = sample < 0 ? 0x80 : 0;
    let mag = Math.min(Math.abs(sample), 32635) + 0x84;
    let exp = 7;
    for (let mask = 0x4000; exp > 0 && (mag & mask) === 0; mask >>= 1) {
      exp -= 1;
    }
    const mantissa = (mag >> (exp + 3)) & 0x0f;
    payload[i] = ~(sign | (exp << 4) | mantissa) & 0xff;
  }
  return payload;
}

function buildEchoRef(sentFrames) {
  const reference = new ConfirmationEchoReference();
  for (const frame of sentFrames) reference.recordSent(frame);
  return reference;
}

function assessCallerSpeech(payload, echoReference, extra = {}) {
  const gate = new VoiceVadEchoGate({
    speechRmsThreshold: VAD_RMS_THRESHOLD,
    isLikelyEcho: echoReference
      ? (samples) => echoReference.isLikelyEcho(samples)
      : undefined,
  });
  const result = gate.assessPcm16(muLawToPcm16(payload));
  return {
    speechCandidate: result.speechCandidate,
    likelyEcho: result.likelyEcho,
    echoChecked: result.echoChecked,
    ...extra,
  };
}

function makePacket({
  direction,
  ssrc,
  seq,
  ts,
  arrivalMs,
  payload,
  attribution,
  speech,
  callIdHash = CALL_ID_HASH,
  sessionIdHash = SESSION_ID_HASH,
  generation = GENERATION,
  channelIdHash = CHANNEL_ID_HASH,
  source = direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
}) {
  return {
    direction,
    source,
    callIdHash,
    sessionIdHash,
    generation,
    channelIdHash,
    ssrc,
    payloadType: 0,
    sequenceNumber: ((seq % SEQ_MOD) + SEQ_MOD) % SEQ_MOD,
    timestamp: ((ts % TS_MOD) + TS_MOD) % TS_MOD,
    arrivalMs,
    payload,
    ...(attribution !== undefined ? { attribution } : {}),
    ...(speech !== undefined ? { speech } : {}),
  };
}

function sortPackets(packets) {
  return [...packets].sort(
    (a, b) =>
      a.arrivalMs - b.arrivalMs ||
      (a.direction < b.direction ? -1 : a.direction > b.direction ? 1 : 0),
  );
}

function buildAttr(
  playbackIdHash,
  playbackGeneration,
  callIdHash = CALL_ID_HASH,
) {
  return { callIdHash, playbackIdHash, playbackGeneration };
}

function buildTrigger(kind, overrides = {}) {
  const event = {
    callIdHash: CALL_ID_HASH,
    sessionIdHash: SESSION_ID_HASH,
    generation: GENERATION,
    operationRef: "operation",
    channelIdHash: CHANNEL_ID_HASH,
    playbackIdHash: OLD_PLAYBACK_ID,
    playbackGeneration: OLD_PLAYBACK_GEN,
    eventId: `${kind}-evt`,
    type: "assistant_audio_started",
    atMs: 20,
    ...overrides.event,
  };
  const plan = {
    seed: `conv-${kind}`,
    callIdHash: CALL_ID_HASH,
    sessionIdHash: SESSION_ID_HASH,
    generation: GENERATION,
    operationRef: "operation",
    channelIdHash: CHANNEL_ID_HASH,
    startedAtMs: 10,
    triggerTimeoutMs: 20,
    recoveryTimeoutMs: 120,
    cleanupTimeoutMs: 20,
    faults: [kind],
    handoff: null,
    ...overrides.plan,
  };
  return scheduleFaults(plan, [event], overrides.scheduleNowMs ?? 20)[0];
}

function buildBargeInFixture({
  baseSeqCallee = 1000,
  baseSeqCaller = 2000,
  baseTsCallee = 500000,
  baseTsCaller = 900000,
  bargeInAtMs = 40,
  withEchoBeforeBargeIn = false,
  oldResidualAtMs = null,
  newStartAtMs = 60,
  calleeTimes = [0, 20, 40, 60, 80, 100],
  callerTimes = [0, 20, 40, 60, 80, 100],
} = {}) {
  const oldWave = (idx) => sineMuLawPayload(440, idx * 160, 10000);
  const newWave = (idx) => sineMuLawPayload(660, idx * 160, 10000);
  const callerWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
  const oldFrames = calleeTimes.map((_, i) => oldWave(i));
  const echoRef = buildEchoRef(oldFrames.slice(0, 3));

  const calleePackets = calleeTimes.map((ms, idx) => {
    const isNew = ms >= newStartAtMs;
    const isOld = ms <= (oldResidualAtMs ?? bargeInAtMs);
    const useNew =
      isNew && !(oldResidualAtMs !== null && ms <= oldResidualAtMs);
    return makePacket({
      direction: "callee",
      ssrc: 2222,
      seq: baseSeqCallee + idx,
      ts: baseTsCallee + idx * 160,
      arrivalMs: ms,
      payload: useNew ? newWave(idx) : isOld ? oldFrames[idx] : newWave(idx),
      attribution: useNew
        ? buildAttr(NEW_PLAYBACK_ID, NEW_PLAYBACK_GEN)
        : buildAttr(OLD_PLAYBACK_ID, OLD_PLAYBACK_GEN),
    });
  });

  const callerPackets = callerTimes.map((ms, idx) => {
    let payload = silencePayload();
    let speech = assessCallerSpeech(payload, echoRef);
    if (withEchoBeforeBargeIn && ms === 20) {
      payload = oldFrames[1];
      speech = assessCallerSpeech(payload, echoRef);
      assert.equal(speech.likelyEcho, true);
    } else if (ms === bargeInAtMs) {
      payload = callerWave(idx);
      speech = assessCallerSpeech(payload, echoRef);
      assert.equal(speech.speechCandidate, true);
      assert.equal(speech.likelyEcho, false);
    }
    return makePacket({
      direction: "caller",
      ssrc: 1111,
      seq: baseSeqCaller + idx,
      ts: baseTsCaller + idx * 160,
      arrivalMs: ms,
      payload,
      speech,
    });
  });

  const capture = {
    callIdHash: CALL_ID_HASH,
    sessionIdHash: SESSION_ID_HASH,
    generation: GENERATION,
    channelIdHash: CHANNEL_ID_HASH,
    packets: sortPackets([...calleePackets, ...callerPackets]),
  };
  const trigger = buildTrigger("barge_in");
  const fault = {
    type: "barge_in",
    atMs: bargeInAtMs + 5,
    assistantPlaying: true,
    outputCleared: true,
  };
  const recovery = {
    type: "audio_resumed",
    atMs: 100,
    echoAssessment: "checked_non_echo",
    playbackIdHash: NEW_PLAYBACK_ID,
    playbackGeneration: NEW_PLAYBACK_GEN,
    receivedFrameCount: calleePackets.filter(
      (p) => p.arrivalMs > fault.atMs && p.arrivalMs <= 100,
    ).length,
  };
  return { trigger, fault, recovery, capture, echoRef };
}

function buildEchoFixture({
  echoAtMs = 40,
  recoverySpeechAtMs = 80,
  bindReference = false,
  calleeTimes = [0, 20, 40, 60, 80, 100],
  callerTimes = [0, 20, 40, 60, 80, 100],
} = {}) {
  const assistantWave = (idx) => sineMuLawPayload(440, idx * 160, 10000);
  const callerSpeechWave = (idx) => sineMuLawPayload(1100, idx * 160, 12000);
  const assistantFrames = calleeTimes.map((_, i) => assistantWave(i));
  const echoRef = buildEchoRef(assistantFrames.slice(0, 3));

  const calleePackets = calleeTimes.map((ms, idx) =>
    makePacket({
      direction: "callee",
      ssrc: 2222,
      seq: 3000 + idx,
      ts: 600000 + idx * 160,
      arrivalMs: ms,
      payload: assistantFrames[idx],
      attribution: buildAttr(OLD_PLAYBACK_ID, OLD_PLAYBACK_GEN),
    }),
  );

  const callerPackets = callerTimes.map((ms, idx) => {
    let payload = silencePayload();
    let extra = {};
    if (ms === echoAtMs) {
      payload = assistantFrames[1];
      if (bindReference) {
        extra = {
          referencePlaybackIdHash: OLD_PLAYBACK_ID,
          referencePlaybackGeneration: OLD_PLAYBACK_GEN,
        };
      }
    } else if (ms === recoverySpeechAtMs) {
      payload = callerSpeechWave(idx);
      if (bindReference) {
        extra = {
          referencePlaybackIdHash: OLD_PLAYBACK_ID,
          referencePlaybackGeneration: OLD_PLAYBACK_GEN,
        };
      }
    }
    const speech = assessCallerSpeech(payload, echoRef, extra);
    if (ms === echoAtMs) {
      assert.equal(speech.likelyEcho, true);
      assert.equal(speech.echoChecked, true);
    }
    if (ms === recoverySpeechAtMs) {
      assert.equal(speech.speechCandidate, true);
      assert.equal(speech.echoChecked, true);
      assert.equal(speech.likelyEcho, false);
    }
    return makePacket({
      direction: "caller",
      ssrc: 1111,
      seq: 4000 + idx,
      ts: 800000 + idx * 160,
      arrivalMs: ms,
      payload,
      speech,
    });
  });

  const capture = {
    callIdHash: CALL_ID_HASH,
    sessionIdHash: SESSION_ID_HASH,
    generation: GENERATION,
    channelIdHash: CHANNEL_ID_HASH,
    packets: sortPackets([...calleePackets, ...callerPackets]),
  };
  const trigger = buildTrigger("echo");
  const fault = {
    type: "echo_observed",
    atMs: echoAtMs + 5,
    echoFiltered: true,
    echoFrameCount: 1,
    echoObservedAtMs: echoAtMs,
  };
  const recovery = {
    type: "audio_resumed",
    atMs: 100,
    echoAssessment: "checked_non_echo",
    receivedFrameCount: calleePackets.filter(
      (p) => p.arrivalMs > fault.atMs && p.arrivalMs <= 100,
    ).length,
  };
  return { trigger, fault, recovery, capture, echoRef };
}

function attachTrackEvidence(capture) {
  const { packets } = capture;
  const bidirectional = analyzeBidirectionalCall(packets);
  const { tracks, profile } = bidirectional;
  const callerPackets = packets.filter((p) => p.direction === "caller");
  const calleePackets = packets.filter((p) => p.direction === "callee");
  const trace = (label) => artifactRef(digestBytes(Buffer.from(label)));
  const store = (bytes) => artifactRef(digestBytes(bytes));
  const makeCounters = (track) => ({
    packets: track.analysis.receivedPacketCount,
    payloadBytes: track.analysis.receivedPacketCount * profile.samplesPerPacket,
    lostPackets: track.analysis.lostPacketCount,
    jitterUs: Math.round(track.analysis.jitterMs * 1000),
    ssrcHash: id("ssrc", String(track.analysis.ssrc)),
  });
  const makeSpan = (dirPackets, track) => {
    const first = dirPackets[0];
    const tsAt = (seq) =>
      (first.timestamp +
        (seq - first.sequenceNumber) * profile.samplesPerPacket) >>>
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
  const trackEvidence = buildTrackEvidence({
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
      bridgeIdHash: id("bridge", "1"),
      externalMediaIdHash: EXTERNAL_MEDIA_ID_HASH,
      source: "asterisk_ari",
      channelStartedMs: 0,
      bridgeJoinedMs: 0,
      externalMediaStartedMs: 0,
      channelEndedMs: 400,
      timeline: trace("ari"),
    },
    rtp,
    packets: packets.map((p) => ({ ...p })),
    media,
  });
  return {
    ...capture,
    trackEvidence,
    trackEvidenceProvenance: {
      runKey: RUN_KEY,
      runNamespaceHash: RUN_NAMESPACE_HASH,
      externalMediaIdHash: EXTERNAL_MEDIA_ID_HASH,
      rtpTraceSha256: rtp.trace.sha256,
    },
  };
}

test("exports conversation media fault kinds accurately", () => {
  assert.deepEqual(CONVERSATION_MEDIA_FAULT_KINDS, ["barge_in", "echo"]);
  assert.equal(isConversationMediaFault("barge_in"), true);
  assert.equal(isConversationMediaFault("echo"), true);
  assert.equal(isConversationMediaFault("rtp_loss"), false);
  assert.equal(isConversationMediaFault("hangup"), false);
});

test("barge_in positive cases: clean cutoff, echo-ignored before real onset, 16-bit wraparound, and trackEvidence without runKey leak", () => {
  const clean = buildBargeInFixture();
  const resClean = assessConversationFaultMedia({ ...clean, nowMs: 120 });
  assert.equal(resClean.ok, true);
  assert.equal(resClean.faultVerified, true);
  assert.equal(resClean.recoveryVerified, true);
  assert.equal(Object.isFrozen(resClean), true);
  assert.equal(Object.isFrozen(resClean.measured), true);
  assert.equal(resClean.measured.cutoff.bargeInStartMs, 40);
  assert.equal(resClean.measured.recoveryWindow.receivedFrameCount, 3);
  assert.equal(JSON.stringify(resClean).includes("wavBytes"), false);
  assert.equal(JSON.stringify(resClean).includes("packets"), false);

  // Replay determinism & input non-mutation
  const snapshot = structuredClone(clean.capture);
  const resReplay = assessConversationFaultMedia({ ...clean, nowMs: 120 });
  assert.deepEqual(resReplay, resClean);
  assert.deepEqual(clean.capture, snapshot);

  // Real echo frame before genuine non-echo barge-in
  const withEcho = buildBargeInFixture({ withEchoBeforeBargeIn: true });
  const resEcho = assessConversationFaultMedia({ ...withEcho, nowMs: 120 });
  assert.equal(resEcho.ok, true);
  assert.equal(resEcho.measured.cutoff.bargeInStartMs, 40);
  assert.equal(resEcho.measured.cutoff.counts.callerLikelyEchoFrameCount, 1);

  // 16-bit sequence wraparound across boundary
  const wrapped = buildBargeInFixture({
    baseSeqCallee: 0xfffe,
    baseSeqCaller: 0xfffd,
    baseTsCallee: 0xfffff800,
    baseTsCaller: 0xfffff600,
  });
  const resWrapped = assessConversationFaultMedia({ ...wrapped, nowMs: 120 });
  assert.equal(resWrapped.ok, true);

  // Optional official buildTrackEvidence passes and never leaks runKey
  const withEvidence = {
    ...clean,
    capture: attachTrackEvidence(clean.capture),
  };
  const resEv = assessConversationFaultMedia({ ...withEvidence, nowMs: 120 });
  assert.equal(resEv.ok, true);
  assert.equal(JSON.stringify(resEv).includes(RUN_KEY.toString("hex")), false);
  assert.equal(JSON.stringify(resEv).includes(RUN_KEY.toString("utf8")), false);
});

test("barge_in rejects missing/corrupted captures, cross-scope splices, stale old playback, and contradictory observations", () => {
  const base = buildBargeInFixture();

  // Missing capture reports missingObservations
  const missing = assessConversationFaultMedia({
    ...base,
    capture: undefined,
    nowMs: 120,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.stage, "fault");
  assert.equal(missing.reason, "missing_capture");
  assert.deepEqual(missing.missingObservations, [
    "bidirectional_media_capture",
  ]);

  // Plain RTP capture without caller speech observations fails closed
  const plainCapture = structuredClone(base.capture);
  for (const p of plainCapture.packets) {
    if (p.direction === "caller") delete p.speech;
  }
  const plainRes = assessConversationFaultMedia({
    ...base,
    capture: plainCapture,
    nowMs: 120,
  });
  assert.equal(plainRes.ok, false);
  assert.equal(plainRes.stage, "fault");
  assert.deepEqual(plainRes.missingObservations, [
    "caller_vad_echo_observations",
  ]);

  // Cross-call, cross-session, cross-generation, cross-channel
  for (const [label, mut] of [
    [
      "cross_call",
      (c) => {
        c.callIdHash = OTHER_CALL_ID_HASH;
      },
    ],
    [
      "cross_session",
      (c) => {
        c.sessionIdHash = OTHER_SESSION_ID_HASH;
      },
    ],
    [
      "cross_generation",
      (c) => {
        c.generation = GENERATION + 1;
      },
    ],
    [
      "cross_channel",
      (c) => {
        c.channelIdHash = OTHER_CHANNEL_ID_HASH;
      },
    ],
    [
      "wrong_source",
      (c) => {
        c.packets[0].source = "ua_to_pbx_rtp";
      },
    ],
    [
      "shared_ssrc",
      (c) => {
        for (const p of c.packets) p.ssrc = 1111;
      },
    ],
    [
      "unattributed_callee",
      (c) => {
        const cp = c.packets.find((p) => p.direction === "callee");
        cp.attribution = null;
      },
    ],
    [
      "other_playback",
      (c) => {
        const cp = c.packets.find(
          (p) => p.direction === "callee" && p.arrivalMs === 0,
        );
        cp.attribution = buildAttr(THIRD_PLAYBACK_ID, 6);
      },
    ],
    [
      "packet_loss",
      (c) => {
        c.packets = c.packets.filter(
          (p) => !(p.direction === "callee" && p.arrivalMs === 20),
        );
      },
    ],
    [
      "silent_old_generation",
      (c) => {
        for (const p of c.packets) {
          if (p.direction === "callee" && p.arrivalMs <= 40) {
            p.payload = silencePayload();
          }
        }
      },
    ],
  ]) {
    const cap = structuredClone(base.capture);
    mut(cap);
    const res = assessConversationFaultMedia({
      ...base,
      capture: cap,
      nowMs: 120,
    });
    assert.equal(res.ok, false, label);
    assert.equal(res.stage, "fault", label);
  }

  // Contradictory fault booleans & self-reported metrics
  for (const faultOverride of [
    { assistantPlaying: false },
    { outputCleared: false },
    { bargeInStartMs: 41 },
    { bargeInCutoffMs: 999 },
    { channelIdHash: OTHER_CHANNEL_ID_HASH },
    { playbackIdHash: NEW_PLAYBACK_ID },
    { playbackGeneration: NEW_PLAYBACK_GEN },
    { newPlaybackIdHash: NEW_PLAYBACK_ID },
  ]) {
    const res = assessConversationFaultMedia({
      ...base,
      fault: { ...base.fault, ...faultOverride },
      nowMs: 120,
    });
    assert.equal(res.ok, false);
    assert.equal(res.stage, "fault");
  }

  // Pre-dispatch barge-in onset fails with fault_before_dispatch
  const preDispatch = assessConversationFaultMedia({
    ...base,
    fault: { ...base.fault, atMs: 55 },
    dispatchedAtMs: 50,
    nowMs: 120,
  });
  assert.equal(preDispatch.ok, false);
  assert.equal(preDispatch.stage, "fault");
  assert.equal(preDispatch.reason, "fault_before_dispatch");

  // Barge-in onset after fault.atMs fails
  const lateOnset = assessConversationFaultMedia({
    ...base,
    fault: { ...base.fault, atMs: 35 },
    nowMs: 120,
  });
  assert.equal(lateOnset.ok, false);
  assert.equal(lateOnset.stage, "fault");
  assert.equal(lateOnset.reason, "barge_in_after_fault_observation");

  // Stale old frame after new generation started fails at fault
  const staleCap = structuredClone(base.capture);
  const lateOld = staleCap.packets.find(
    (p) => p.direction === "callee" && p.arrivalMs === 80,
  );
  lateOld.attribution = buildAttr(OLD_PLAYBACK_ID, OLD_PLAYBACK_GEN);
  const staleRes = assessConversationFaultMedia({
    ...base,
    capture: staleCap,
    nowMs: 120,
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.stage, "fault");
  assert.equal(staleRes.reason, "stale_old_playback_after_new_generation");

  // Recovery-stage failures preserve faultVerified=true
  const silentRecCap = structuredClone(base.capture);
  for (const p of silentRecCap.packets) {
    if (p.direction === "callee" && p.arrivalMs >= 60) {
      p.payload = silencePayload();
    }
  }
  const silentRecRes = assessConversationFaultMedia({
    ...base,
    capture: silentRecCap,
    nowMs: 120,
  });
  assert.equal(silentRecRes.ok, false);
  assert.equal(silentRecRes.faultVerified, true);
  assert.equal(silentRecRes.stage, "recovery");
  assert.equal(silentRecRes.reason, "unverified_barge_in_recovery");

  // Silence-filled gap claiming inflated receivedFrameCount fails at recovery
  const inflatedRec = assessConversationFaultMedia({
    ...base,
    recovery: { ...base.recovery, receivedFrameCount: 9 },
    nowMs: 120,
  });
  assert.equal(inflatedRec.ok, false);
  assert.equal(inflatedRec.faultVerified, true);
  assert.equal(inflatedRec.stage, "recovery");
  assert.equal(inflatedRec.reason, "self_reported_metric_mismatch");

  // Missing recovery playback identity fails at recovery
  const missingRecId = assessConversationFaultMedia({
    ...base,
    recovery: {
      type: "audio_resumed",
      atMs: 100,
      echoAssessment: "checked_non_echo",
    },
    nowMs: 120,
  });
  assert.equal(missingRecId.ok, false);
  assert.equal(missingRecId.faultVerified, true);
  assert.equal(missingRecId.stage, "recovery");
  assert.equal(missingRecId.reason, "invalid_recovery_playback");

  // Residual echo in recovery window fails at recovery
  const echoRecCap = structuredClone(base.capture);
  const caller80 = echoRecCap.packets.find(
    (p) => p.direction === "caller" && p.arrivalMs === 80,
  );
  const sentFrame = base.capture.packets.find(
    (p) => p.direction === "callee" && p.arrivalMs === 20,
  ).payload;
  caller80.payload = sentFrame;
  caller80.speech = assessCallerSpeech(sentFrame, base.echoRef);
  assert.equal(caller80.speech.likelyEcho, true);
  const echoRecRes = assessConversationFaultMedia({
    ...base,
    capture: echoRecCap,
    nowMs: 120,
  });
  assert.equal(echoRecRes.ok, false);
  assert.equal(echoRecRes.faultVerified, true);
  assert.equal(echoRecRes.stage, "recovery");
  assert.equal(echoRecRes.reason, "residual_echo_in_recovery_window");

  // Missing caller coverage in recovery window fails at recovery
  const noCallerRecCap = structuredClone(base.capture);
  noCallerRecCap.packets = noCallerRecCap.packets.filter(
    (p) => !(p.direction === "caller" && p.arrivalMs > base.fault.atMs),
  );
  const noCallerRecRes = assessConversationFaultMedia({
    ...base,
    capture: noCallerRecCap,
    nowMs: 120,
  });
  assert.equal(noCallerRecRes.ok, false);
  assert.equal(noCallerRecRes.faultVerified, true);
  assert.equal(noCallerRecRes.stage, "recovery");
  assert.equal(noCallerRecRes.reason, "incomplete_bidirectional_capture");
  assert.deepEqual(noCallerRecRes.missingObservations, [
    "caller_capture_in_recovery_window",
  ]);
});

test("echo positive case uses real ConfirmationEchoReference + VoiceVadEchoGate observations and is deterministic", () => {
  const fx = buildEchoFixture({ bindReference: true });
  const res = assessConversationFaultMedia({ ...fx, nowMs: 120 });
  assert.equal(res.ok, true);
  assert.equal(res.faultVerified, true);
  assert.equal(res.recoveryVerified, true);
  assert.equal(res.measured.echoWindow.echoFrameCount, 1);
  assert.equal(res.measured.echoWindow.firstEchoAtMs, 40);
  assert.equal(res.measured.recoveryWindow.checkedNonEchoCallerFrameCount, 1);
  assert.equal(Object.isFrozen(res), true);
  assert.deepEqual(assessConversationFaultMedia({ ...fx, nowMs: 120 }), res);

  // Single-playback capture also passes without explicit reference binding
  const unbound = buildEchoFixture({ bindReference: false });
  assert.equal(
    assessConversationFaultMedia({ ...unbound, nowMs: 120 }).ok,
    true,
  );
});

test("echo fails closed with explicit missingObservations when observations are insufficient and never invents thresholds", () => {
  const base = buildEchoFixture();

  // Missing caller speech observations
  const noSpeech = structuredClone(base.capture);
  for (const p of noSpeech.packets) {
    if (p.direction === "caller") delete p.speech;
  }
  const r1 = assessConversationFaultMedia({
    ...base,
    capture: noSpeech,
    nowMs: 120,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, "missing_echo_observations");
  assert.deepEqual(r1.missingObservations, ["caller_vad_echo_observations"]);

  // Missing callee attribution
  const noAttr = structuredClone(base.capture);
  noAttr.packets.find((p) => p.direction === "callee").attribution = null;
  const r2 = assessConversationFaultMedia({
    ...base,
    capture: noAttr,
    nowMs: 120,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, "missing_echo_observations");
  assert.deepEqual(r2.missingObservations, ["callee_playback_attribution"]);

  // Both missing -> both listed
  const bothMissing = structuredClone(base.capture);
  bothMissing.packets.find((p) => p.direction === "callee").attribution = null;
  delete bothMissing.packets.find((p) => p.direction === "caller").speech;
  const r3 = assessConversationFaultMedia({
    ...base,
    capture: bothMissing,
    nowMs: 120,
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, "missing_echo_observations");
  assert.deepEqual(r3.missingObservations, [
    "callee_playback_attribution",
    "caller_vad_echo_observations",
  ]);

  // No verified echo frame in fault window (unchecked speech only)
  const unchecked = structuredClone(base.capture);
  const c40 = unchecked.packets.find(
    (p) => p.direction === "caller" && p.arrivalMs === 40,
  );
  c40.speech = { speechCandidate: true, echoChecked: false, likelyEcho: false };
  const r4 = assessConversationFaultMedia({
    ...base,
    capture: unchecked,
    nowMs: 120,
  });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, "unverified_echo_fault");
  assert.deepEqual(r4.missingObservations, [
    "verified_echo_frame_in_fault_window",
  ]);

  // Silent callee playback before echo -> missing audible_assistant_playback_before_echo
  const silentCallee = structuredClone(base.capture);
  for (const p of silentCallee.packets) {
    if (p.direction === "callee" && p.arrivalMs <= 40) {
      p.payload = silencePayload();
    }
  }
  const r5 = assessConversationFaultMedia({
    ...base,
    capture: silentCallee,
    nowMs: 120,
  });
  assert.equal(r5.ok, false);
  assert.equal(r5.reason, "missing_echo_observations");
  assert.deepEqual(r5.missingObservations, [
    "audible_assistant_playback_before_echo",
  ]);

  // Multiple playbacks before echo without explicit reference binding -> ambiguous
  const multiCap = structuredClone(base.capture);
  const earlyOther = multiCap.packets.find(
    (p) => p.direction === "callee" && p.arrivalMs === 0,
  );
  earlyOther.attribution = buildAttr(THIRD_PLAYBACK_ID, 6);
  const r6 = assessConversationFaultMedia({
    ...base,
    capture: multiCap,
    nowMs: 120,
  });
  assert.equal(r6.ok, false);
  assert.equal(r6.reason, "ambiguous_echo_reference_playback");
  assert.deepEqual(r6.missingObservations, [
    "unambiguous_echo_reference_playback",
  ]);

  // Binding reference disambiguates when matching triggered playback
  const boundMulti = structuredClone(multiCap);
  const boundCaller40 = boundMulti.packets.find(
    (p) => p.direction === "caller" && p.arrivalMs === 40,
  );
  boundCaller40.speech = {
    ...boundCaller40.speech,
    referencePlaybackIdHash: OLD_PLAYBACK_ID,
    referencePlaybackGeneration: OLD_PLAYBACK_GEN,
  };
  assert.equal(
    assessConversationFaultMedia({ ...base, capture: boundMulti, nowMs: 120 })
      .ok,
    true,
  );

  // Binding reference to wrong playback fails with cross_playback_echo_reference
  boundCaller40.speech = {
    ...boundCaller40.speech,
    referencePlaybackIdHash: THIRD_PLAYBACK_ID,
    referencePlaybackGeneration: 6,
  };
  const r7 = assessConversationFaultMedia({
    ...base,
    capture: boundMulti,
    nowMs: 120,
  });
  assert.equal(r7.ok, false);
  assert.equal(r7.reason, "cross_playback_echo_reference");
});

test("echo rejects pre-dispatch echo, contradictory speech/payload, duplicates, residual echo, unchecked recovery speech, and generation regression", () => {
  const base = buildEchoFixture();

  // Pre-dispatch echo fails with fault_before_dispatch
  const preDispatch = assessConversationFaultMedia({
    ...base,
    fault: { ...base.fault, atMs: 55 },
    dispatchedAtMs: 50,
    nowMs: 120,
  });
  assert.equal(preDispatch.ok, false);
  assert.equal(preDispatch.stage, "fault");
  assert.equal(preDispatch.reason, "fault_before_dispatch");

  // Silent payload claiming speechCandidate=true rejected
  const badPayload = structuredClone(base.capture);
  const caller40 = badPayload.packets.find(
    (p) => p.direction === "caller" && p.arrivalMs === 40,
  );
  caller40.payload = silencePayload();
  const rPayload = assessConversationFaultMedia({
    ...base,
    capture: badPayload,
    nowMs: 120,
  });
  assert.equal(rPayload.ok, false);
  assert.equal(rPayload.reason, "speech_evidence_contradicts_silent_payload");

  // Contradictory echoFiltered & metrics
  for (const faultOverride of [
    { echoFiltered: false },
    { echoFrameCount: 2 },
    { echoObservedAtMs: 20 },
  ]) {
    const r = assessConversationFaultMedia({
      ...base,
      fault: { ...base.fault, ...faultOverride },
      nowMs: 120,
    });
    assert.equal(r.ok, false);
    assert.equal(r.stage, "fault");
  }

  // Duplicate caller sequence with conflicting speech fails
  const dupCaller = structuredClone(base.capture);
  const orig40 = dupCaller.packets.find(
    (p) => p.direction === "caller" && p.arrivalMs === 40,
  );
  dupCaller.packets.push({
    ...orig40,
    arrivalMs: 42,
    speech: {
      speechCandidate: true,
      echoChecked: false,
      likelyEcho: false,
    },
  });
  dupCaller.packets = sortPackets(dupCaller.packets);
  const rDup = assessConversationFaultMedia({
    ...base,
    capture: dupCaller,
    nowMs: 120,
  });
  assert.equal(rDup.ok, false);
  assert.equal(rDup.reason, "conflicting_caller_speech_for_duplicate_sequence");

  // Residual echo in recovery window fails at recovery
  const resEchoCap = structuredClone(base.capture);
  const c80 = resEchoCap.packets.find(
    (p) => p.direction === "caller" && p.arrivalMs === 80,
  );
  c80.speech = { speechCandidate: true, echoChecked: true, likelyEcho: true };
  const rEchoRec = assessConversationFaultMedia({
    ...base,
    capture: resEchoCap,
    nowMs: 120,
  });
  assert.equal(rEchoRec.ok, false);
  assert.equal(rEchoRec.faultVerified, true);
  assert.equal(rEchoRec.stage, "recovery");
  assert.equal(rEchoRec.reason, "residual_echo_in_recovery_window");

  // Unchecked speech in recovery window fails at recovery
  const unchkRecCap = structuredClone(base.capture);
  const uc80 = unchkRecCap.packets.find(
    (p) => p.direction === "caller" && p.arrivalMs === 80,
  );
  uc80.speech = {
    speechCandidate: true,
    echoChecked: false,
    likelyEcho: false,
  };
  const rUnchkRec = assessConversationFaultMedia({
    ...base,
    capture: unchkRecCap,
    nowMs: 120,
  });
  assert.equal(rUnchkRec.ok, false);
  assert.equal(rUnchkRec.faultVerified, true);
  assert.equal(rUnchkRec.stage, "recovery");
  assert.equal(rUnchkRec.reason, "unchecked_speech_in_recovery_window");
  assert.deepEqual(rUnchkRec.missingObservations, [
    "echo_checked_recovery_frames",
  ]);

  // Recovery playback generation regression fails at recovery
  const rGen = assessConversationFaultMedia({
    ...base,
    recovery: {
      ...base.recovery,
      playbackIdHash: THIRD_PLAYBACK_ID,
      playbackGeneration: OLD_PLAYBACK_GEN - 1,
    },
    nowMs: 120,
  });
  assert.equal(rGen.ok, false);
  assert.equal(rGen.faultVerified, true);
  assert.equal(rGen.stage, "recovery");
  assert.equal(rGen.reason, "invalid_recovery_playback");

  // Stale playback in callee recovery window fails at recovery
  const staleCalleeRec = structuredClone(base.capture);
  const d80 = staleCalleeRec.packets.find(
    (p) => p.direction === "callee" && p.arrivalMs === 80,
  );
  d80.attribution = buildAttr(THIRD_PLAYBACK_ID, OLD_PLAYBACK_GEN - 1);
  const rStale = assessConversationFaultMedia({
    ...base,
    capture: staleCalleeRec,
    nowMs: 120,
  });
  assert.equal(rStale.ok, false);
  assert.equal(rStale.faultVerified, true);
  assert.equal(rStale.stage, "recovery");
  assert.equal(rStale.reason, "stale_playback_in_recovery_window");

  // Silent callee recovery audio fails at recovery
  const silentCalleeRec = structuredClone(base.capture);
  for (const p of silentCalleeRec.packets) {
    if (p.direction === "callee" && p.arrivalMs > base.fault.atMs) {
      p.payload = silencePayload();
    }
  }
  const rSilent = assessConversationFaultMedia({
    ...base,
    capture: silentCalleeRec,
    nowMs: 120,
  });
  assert.equal(rSilent.ok, false);
  assert.equal(rSilent.faultVerified, true);
  assert.equal(rSilent.stage, "recovery");
  assert.equal(rSilent.reason, "silent_recovery_audio");

  // Alternating non-zero waveform helper sanity check for non-regression
  assert.equal(alternatingPayload(0x3c, 0x3d).length, 160);
});

test("covers additional barge_in and echo boundary cases: residual cutoff, old/new timing, late pre-dispatch frames, silence-filled gaps, cross-scope echo, and expired recovery", () => {
  // In-flight residual old frame at bargeInAtMs (still before newStartAtMs=60)
  const residual = buildBargeInFixture({
    bargeInAtMs: 40,
    oldResidualAtMs: 40,
    newStartAtMs: 60,
  });
  const resResidual = assessConversationFaultMedia({ ...residual, nowMs: 120 });
  assert.equal(resResidual.ok, true);
  assert.equal(resResidual.measured.cutoff.residualAudibleFrameCount, 1);

  // Old playback ended before trigger (last old @ 0ms < triggeredAtMs 20)
  const endedEarly = buildBargeInFixture({
    bargeInAtMs: 0,
    newStartAtMs: 20,
    calleeTimes: [0, 20, 40, 60, 80, 100],
    callerTimes: [0, 20, 40, 60, 80, 100],
  });
  const endedEarlyCap = structuredClone(endedEarly.capture);
  for (const p of endedEarlyCap.packets) {
    if (p.direction === "callee" && p.arrivalMs >= 20) {
      p.attribution = buildAttr(NEW_PLAYBACK_ID, NEW_PLAYBACK_GEN);
    }
  }
  const rEndedEarly = assessConversationFaultMedia({
    ...endedEarly,
    capture: endedEarlyCap,
    fault: { ...endedEarly.fault, atMs: 25 },
    nowMs: 120,
  });
  assert.equal(rEndedEarly.ok, false);
  assert.equal(rEndedEarly.stage, "fault");

  // Old playback continuing past recovery.atMs
  const rNotStopped = assessConversationFaultMedia({
    ...residual,
    recovery: { ...residual.recovery, atMs: 55 },
    nowMs: 120,
  });
  assert.equal(rNotStopped.ok, false);
  assert.equal(rNotStopped.faultVerified, true);
  assert.equal(rNotStopped.stage, "recovery");
  assert.equal(rNotStopped.reason, "old_playback_not_stopped_by_recovery");

  // firstNewFrame before bargeInStartMs
  const earlyNew = buildBargeInFixture({
    bargeInAtMs: 40,
    newStartAtMs: 20,
  });
  const rEarlyNew = assessConversationFaultMedia({ ...earlyNew, nowMs: 120 });
  assert.equal(rEarlyNew.ok, false);
  assert.equal(rEarlyNew.stage, "fault");

  // Echo: silence-filled gap claiming totalFrameCount in receivedFrameCount rejected
  const echoBase = buildEchoFixture({ echoAtMs: 40, recoverySpeechAtMs: 80 });
  const gapCap = structuredClone(echoBase.capture);
  gapCap.packets = gapCap.packets.filter(
    (p) => !(p.direction === "callee" && p.arrivalMs === 80),
  );
  const rGap = assessConversationFaultMedia({
    ...echoBase,
    capture: gapCap,
    recovery: { ...echoBase.recovery, receivedFrameCount: 3 },
    nowMs: 120,
  });
  assert.equal(rGap.ok, false);
  assert.equal(rGap.faultVerified, true);
  assert.equal(rGap.stage, "recovery");
  assert.equal(rGap.reason, "self_reported_metric_mismatch");

  // Echo: late reordered pre-dispatch frame (seq <= maxPreActiveCallerSeq) fails fault_before_dispatch
  const lateEchoCap = structuredClone(echoBase.capture);
  const c40 = lateEchoCap.packets.find(
    (p) => p.direction === "caller" && p.arrivalMs === 40,
  );
  // Swap arrival order so seq 4002 (echo) arrives at 52ms after dispatchedAtMs=50,
  // while seq 4003 arrived at 40ms (< dispatchedAtMs=50) -> seq 4002 <= maxPreActiveCallerSeq (4003).
  const c60 = lateEchoCap.packets.find(
    (p) => p.direction === "caller" && p.arrivalMs === 60,
  );
  c40.arrivalMs = 52;
  c60.arrivalMs = 40;
  lateEchoCap.packets = sortPackets(lateEchoCap.packets);
  const rLateEcho = assessConversationFaultMedia({
    ...echoBase,
    capture: lateEchoCap,
    fault: { ...echoBase.fault, atMs: 55, echoObservedAtMs: 52 },
    dispatchedAtMs: 50,
    nowMs: 120,
  });
  assert.equal(rLateEcho.ok, false);
  assert.equal(rLateEcho.stage, "fault");
  assert.equal(rLateEcho.reason, "fault_before_dispatch");

  // Echo: cross-call/session/generation/channel, copied tracks, shared SSRC
  for (const [label, mut] of [
    [
      "cross_call",
      (c) => {
        c.callIdHash = OTHER_CALL_ID_HASH;
      },
    ],
    [
      "cross_session",
      (c) => {
        c.sessionIdHash = OTHER_SESSION_ID_HASH;
      },
    ],
    [
      "cross_generation",
      (c) => {
        c.generation = GENERATION + 1;
      },
    ],
    [
      "cross_channel",
      (c) => {
        c.channelIdHash = OTHER_CHANNEL_ID_HASH;
      },
    ],
    [
      "copied_tracks",
      (c) => {
        const callerList = c.packets.filter((p) => p.direction === "caller");
        const calleeList = c.packets.filter((p) => p.direction === "callee");
        callerList.forEach((p, i) => {
          p.payload = new Uint8Array(calleeList[i].payload);
        });
      },
    ],
    [
      "shared_ssrc",
      (c) => {
        for (const p of c.packets) p.ssrc = 2222;
      },
    ],
  ]) {
    const cap = structuredClone(echoBase.capture);
    mut(cap);
    const r = assessConversationFaultMedia({
      ...echoBase,
      capture: cap,
      nowMs: 120,
    });
    assert.equal(r.ok, false, label);
    assert.equal(r.stage, "fault", label);
  }

  // Expired recovery rejected for both barge_in and echo
  const rExpBarge = assessConversationFaultMedia({
    ...residual,
    recovery: {
      ...residual.recovery,
      atMs: residual.trigger.recoveryDeadlineMs,
    },
    nowMs: residual.trigger.recoveryDeadlineMs + 10,
  });
  assert.equal(rExpBarge.ok, false);
  assert.equal(rExpBarge.faultVerified, true);
  assert.equal(rExpBarge.stage, "recovery");
  assert.equal(rExpBarge.reason, "missing_recovery");

  const rExpEcho = assessConversationFaultMedia({
    ...echoBase,
    recovery: {
      ...echoBase.recovery,
      atMs: echoBase.trigger.recoveryDeadlineMs,
    },
    nowMs: echoBase.trigger.recoveryDeadlineMs + 10,
  });
  assert.equal(rExpEcho.ok, false);
  assert.equal(rExpEcho.faultVerified, true);
  assert.equal(rExpEcho.stage, "recovery");
  assert.equal(rExpEcho.reason, "missing_recovery");
});

test("PR #4181 rework #1: echo recovery validates traceable playback ID+generation and monotonic progression without filtering contradictions", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  // Same playback ID with wrong generation (track only has gen 7)
  const wrongGen = buildEchoFixture({ bindReference: true });
  byDir(wrongGen, "caller")[4].speech.referencePlaybackGeneration = 8;
  const rWrongGen = assessConversationFaultMedia({ ...wrongGen, nowMs: 120 });
  assert.equal(rWrongGen.ok, false);
  assert.equal(rWrongGen.faultVerified, true);
  assert.equal(rWrongGen.stage, "recovery");
  assert.equal(rWrongGen.reason, "invalid_echo_recovery_reference");
  assert.deepEqual(
    assessConversationFaultMedia({ ...wrongGen, nowMs: 120 }),
    rWrongGen,
  );

  // Fabricated THIRD_PLAYBACK_ID / 999 reference
  const fabricated = buildEchoFixture({ bindReference: true });
  const fabC = byDir(fabricated, "caller");
  fabC[4].speech.referencePlaybackIdHash = THIRD_PLAYBACK_ID;
  fabC[4].speech.referencePlaybackGeneration = 999;
  const rFab = assessConversationFaultMedia({ ...fabricated, nowMs: 120 });
  assert.equal(rFab.ok, false);
  assert.equal(rFab.faultVerified, true);
  assert.equal(rFab.stage, "recovery");
  assert.equal(rFab.reason, "invalid_echo_recovery_reference");

  // Future playback d[5]@100 referenced at c[4]@80
  const futureRef = buildEchoFixture({ bindReference: true });
  byDir(futureRef, "callee")[5].attribution = buildAttr(NEW_PLAYBACK_ID, 8);
  const futC = byDir(futureRef, "caller");
  futC[4].speech.referencePlaybackIdHash = NEW_PLAYBACK_ID;
  futC[4].speech.referencePlaybackGeneration = 8;
  const rFuture = assessConversationFaultMedia({ ...futureRef, nowMs: 120 });
  assert.equal(rFuture.ok, false);
  assert.equal(rFuture.faultVerified, true);
  assert.equal(rFuture.stage, "recovery");
  assert.equal(rFuture.reason, "invalid_echo_recovery_reference");

  // 8 -> 7 generation regression in callee track
  const regress = buildEchoFixture({ bindReference: true });
  byDir(regress, "callee")[3].attribution = buildAttr(NEW_PLAYBACK_ID, 8);
  const rRegress = assessConversationFaultMedia({ ...regress, nowMs: 120 });
  assert.equal(rRegress.ok, false);
  assert.equal(rRegress.faultVerified, true);
  assert.equal(rRegress.stage, "recovery");
  assert.equal(rRegress.reason, "stale_playback_in_recovery_window");

  // Contradictory reference on c[3]@60 is NOT silently filtered out even when c[4]@80 is valid
  const mixedRef = buildEchoFixture({ bindReference: true });
  const mixedC = byDir(mixedRef, "caller");
  mixedC[3].payload = sineMuLawPayload(1100, 3 * 160, 12000);
  mixedC[3].speech = assessCallerSpeech(mixedC[3].payload, mixedRef.echoRef, {
    referencePlaybackIdHash: THIRD_PLAYBACK_ID,
    referencePlaybackGeneration: 999,
  });
  const rMixed = assessConversationFaultMedia({ ...mixedRef, nowMs: 120 });
  assert.equal(rMixed.ok, false);
  assert.equal(rMixed.faultVerified, true);
  assert.equal(rMixed.stage, "recovery");
  assert.equal(rMixed.reason, "invalid_echo_recovery_reference");

  // Unbound recovery speech when callee transitioned from OLD/7 to NEW/8 is ambiguous
  const ambigRec = buildEchoFixture({ bindReference: false });
  for (const p of byDir(ambigRec, "callee")) {
    if (p.arrivalMs >= 60) p.attribution = buildAttr(NEW_PLAYBACK_ID, 8);
  }
  const rAmbig = assessConversationFaultMedia({ ...ambigRec, nowMs: 120 });
  assert.equal(rAmbig.ok, false);
  assert.equal(rAmbig.faultVerified, true);
  assert.equal(rAmbig.stage, "recovery");
  assert.equal(rAmbig.reason, "ambiguous_echo_reference_playback");
  assert.deepEqual(rAmbig.missingObservations, [
    "unambiguous_echo_reference_playback",
  ]);

  // Positive control: clean 7 -> 8 transition with explicit NEW/8 binding (and recovery pin)
  const cleanTrans = buildEchoFixture({ bindReference: true });
  for (const p of byDir(cleanTrans, "callee")) {
    if (p.arrivalMs >= 60) p.attribution = buildAttr(NEW_PLAYBACK_ID, 8);
  }
  const cleanC = byDir(cleanTrans, "caller");
  cleanC[4].speech.referencePlaybackIdHash = NEW_PLAYBACK_ID;
  cleanC[4].speech.referencePlaybackGeneration = 8;
  cleanTrans.recovery = {
    ...cleanTrans.recovery,
    playbackIdHash: NEW_PLAYBACK_ID,
    playbackGeneration: 8,
  };
  const rClean = assessConversationFaultMedia({ ...cleanTrans, nowMs: 120 });
  assert.equal(rClean.ok, true);
  assert.deepEqual(
    assessConversationFaultMedia({ ...cleanTrans, nowMs: 120 }),
    rClean,
  );
});

test("PR #4181 rework #2: echo rejects direct same-payload and verbatim-callee contradictions", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  // c[4].payload = c[2].payload.slice() -> recheck yields [true, true]
  const fxA = buildEchoFixture({ bindReference: true });
  const cA = byDir(fxA, "caller");
  cA[4].payload = cA[2].payload.slice();
  assert.deepEqual(
    [2, 4].map(
      (i) => assessCallerSpeech(cA[i].payload, fxA.echoRef).likelyEcho,
    ),
    [true, true],
  );
  const rA = assessConversationFaultMedia({ ...fxA, nowMs: 120 });
  assert.equal(rA.ok, false);
  assert.equal(rA.faultVerified, true);
  assert.equal(rA.stage, "recovery");
  assert.equal(rA.reason, "contradictory_echo_observation");
  assert.deepEqual(assessConversationFaultMedia({ ...fxA, nowMs: 120 }), rA);

  // c[2].payload = c[4].payload.slice() -> recheck yields [false, false]
  const fxB = buildEchoFixture({ bindReference: true });
  const cB = byDir(fxB, "caller");
  cB[2].payload = cB[4].payload.slice();
  assert.deepEqual(
    [2, 4].map(
      (i) => assessCallerSpeech(cB[i].payload, fxB.echoRef).likelyEcho,
    ),
    [false, false],
  );
  const rB = assessConversationFaultMedia({ ...fxB, nowMs: 120 });
  assert.equal(rB.ok, false);
  assert.equal(rB.faultVerified, false);
  assert.equal(rB.stage, "fault");
  assert.equal(rB.reason, "contradictory_echo_observation");

  // Verbatim copy of a different audible callee frame (d[0]) claimed non-echo
  const fxC = buildEchoFixture({ bindReference: true });
  byDir(fxC, "caller")[4].payload = byDir(fxC, "callee")[0].payload.slice();
  const rC = assessConversationFaultMedia({ ...fxC, nowMs: 120 });
  assert.equal(rC.ok, false);
  assert.equal(rC.faultVerified, true);
  assert.equal(rC.stage, "recovery");
  assert.equal(rC.reason, "contradictory_echo_observation");

  // Same payload with opposite speechCandidate (true vs false)
  const fxD = buildEchoFixture({ bindReference: true });
  const cD = byDir(fxD, "caller");
  cD[3].payload = cD[4].payload.slice();
  const rD = assessConversationFaultMedia({ ...fxD, nowMs: 120 });
  assert.equal(rD.ok, false);
  assert.equal(rD.faultVerified, true);
  assert.equal(rD.stage, "recovery");
  assert.equal(rD.reason, "contradictory_echo_observation");
});

test("PR #4181 rework #3: barge_in rejects reordered pre-dispatch onset frame including 16-bit sequence wraparound", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  const fx = buildBargeInFixture();
  const c = byDir(fx, "caller");
  c[2].arrivalMs = 52;
  c[3].arrivalMs = 40;
  fx.capture.packets = sortPackets(fx.capture.packets);
  fx.fault.atMs = 55;
  const r = assessConversationFaultMedia({
    ...fx,
    dispatchedAtMs: 50,
    nowMs: 120,
  });
  assert.equal(r.ok, false);
  assert.equal(r.faultVerified, false);
  assert.equal(r.stage, "fault");
  assert.equal(r.reason, "fault_before_dispatch");
  assert.deepEqual(
    assessConversationFaultMedia({ ...fx, dispatchedAtMs: 50, nowMs: 120 }),
    r,
  );

  // 16-bit sequence wraparound: baseSeqCaller=65534 -> c[2] is seq 0 delayed to 52, c[3] is seq 1 arriving at 40
  const wrap = buildBargeInFixture({ baseSeqCaller: 65534 });
  const wc = byDir(wrap, "caller");
  assert.equal(wc[2].sequenceNumber, 0);
  assert.equal(wc[3].sequenceNumber, 1);
  wc[2].arrivalMs = 52;
  wc[3].arrivalMs = 40;
  wrap.capture.packets = sortPackets(wrap.capture.packets);
  wrap.fault.atMs = 55;
  const rWrap = assessConversationFaultMedia({
    ...wrap,
    dispatchedAtMs: 50,
    nowMs: 120,
  });
  assert.equal(rWrap.ok, false);
  assert.equal(rWrap.faultVerified, false);
  assert.equal(rWrap.stage, "fault");
  assert.equal(rWrap.reason, "fault_before_dispatch");

  // Positive control: onset seq 2002 arrives at 52 >= dispatchedAtMs 50 with seq 2003 at 60
  const okFx = buildBargeInFixture();
  const okC = byDir(okFx, "caller");
  okC[2].arrivalMs = 52;
  okFx.capture.packets = sortPackets(okFx.capture.packets);
  okFx.fault.atMs = 55;
  const rOk = assessConversationFaultMedia({
    ...okFx,
    dispatchedAtMs: 50,
    nowMs: 120,
  });
  assert.equal(rOk.ok, true);
});

test("PR #4181 rework #4: barge_in rejects unchecked/contradictory recovery speech while preserving formal onset semantics", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  // Unchecked speech carrying echo payload in recovery window
  const fx = buildBargeInFixture();
  const c = byDir(fx, "caller");
  const d = byDir(fx, "callee");
  c[4].payload = d[1].payload.slice();
  c[4].speech = assessCallerSpeech(c[4].payload, undefined);
  assert.equal(c[4].speech.speechCandidate, true);
  assert.equal(c[4].speech.echoChecked, false);
  assert.equal(c[4].speech.likelyEcho, false);
  assert.equal(assessCallerSpeech(c[4].payload, fx.echoRef).likelyEcho, true);
  const rUnchk = assessConversationFaultMedia({ ...fx, nowMs: 120 });
  assert.equal(rUnchk.ok, false);
  assert.equal(rUnchk.faultVerified, true);
  assert.equal(rUnchk.stage, "recovery");
  assert.equal(rUnchk.reason, "unchecked_speech_in_recovery_window");
  assert.deepEqual(rUnchk.missingObservations, [
    "echo_checked_recovery_frames",
  ]);

  // Forged echoChecked=true, likelyEcho=false on verbatim callee echo payload
  const forged = buildBargeInFixture();
  const fc = byDir(forged, "caller");
  fc[4].payload = byDir(forged, "callee")[1].payload.slice();
  fc[4].speech = {
    speechCandidate: true,
    echoChecked: true,
    likelyEcho: false,
  };
  const rForged = assessConversationFaultMedia({ ...forged, nowMs: 120 });
  assert.equal(rForged.ok, false);
  assert.equal(rForged.faultVerified, true);
  assert.equal(rForged.stage, "recovery");
  assert.equal(rForged.reason, "contradictory_echo_observation");

  // Positive control 1: onset frame with echoChecked=false remains accepted (formal measurePlaybackCutoff semantics)
  const onsetUnchk = buildBargeInFixture();
  byDir(onsetUnchk, "caller")[2].speech.echoChecked = false;
  assert.equal(
    assessConversationFaultMedia({ ...onsetUnchk, nowMs: 120 }).ok,
    true,
  );

  // Positive control 2: checked non-echo caller speech in recovery window passes
  const recChecked = buildBargeInFixture();
  const rc = byDir(recChecked, "caller");
  rc[4].payload = sineMuLawPayload(1100, 4 * 160, 12000);
  rc[4].speech = assessCallerSpeech(rc[4].payload, recChecked.echoRef);
  assert.equal(rc[4].speech.echoChecked, true);
  assert.equal(rc[4].speech.likelyEcho, false);
  assert.equal(
    assessConversationFaultMedia({ ...recChecked, nowMs: 120 }).ok,
    true,
  );
});

test("PR #4181 rework #5: echo separates recovery-only missing observations from fault-window failures", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  // Recovery-only deleted caller speech preserves faultVerified=true
  const delSpeech = buildEchoFixture({ bindReference: true });
  delete byDir(delSpeech, "caller")[4].speech;
  const rSpeech = assessConversationFaultMedia({ ...delSpeech, nowMs: 120 });
  assert.equal(rSpeech.ok, false);
  assert.equal(rSpeech.faultVerified, true);
  assert.equal(rSpeech.stage, "recovery");
  assert.equal(rSpeech.reason, "missing_echo_observations");
  assert.deepEqual(rSpeech.missingObservations, [
    "caller_vad_echo_observations",
  ]);

  // Recovery-only missing callee attribution preserves faultVerified=true
  const delAttr = buildEchoFixture({ bindReference: true });
  byDir(delAttr, "callee")[4].attribution = null;
  const rAttr = assessConversationFaultMedia({ ...delAttr, nowMs: 120 });
  assert.equal(rAttr.ok, false);
  assert.equal(rAttr.faultVerified, true);
  assert.equal(rAttr.stage, "recovery");
  assert.equal(rAttr.reason, "missing_echo_observations");
  assert.deepEqual(rAttr.missingObservations, ["callee_playback_attribution"]);

  // Contrast: fault-window deleted caller speech still fails at fault with faultVerified=false
  const faultMissing = buildEchoFixture({ bindReference: true });
  delete byDir(faultMissing, "caller")[2].speech;
  const rFault = assessConversationFaultMedia({ ...faultMissing, nowMs: 120 });
  assert.equal(rFault.ok, false);
  assert.equal(rFault.faultVerified, false);
  assert.equal(rFault.stage, "fault");
  assert.equal(rFault.reason, "missing_echo_observations");
});

test("PR #4181 round-2 #1: echo binds observations to decoded PCM and production ConfirmationEchoReference", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  // Sign-flipped zero byte (0xff <-> 0x7f): identical decoded PCM, opposite likelyEcho
  const fxA = buildEchoFixture({ bindReference: true });
  const cA = byDir(fxA, "caller");
  cA[4].payload = cA[2].payload.slice();
  cA[4].payload[40] ^= 128;
  assert.deepEqual(muLawToPcm16(cA[2].payload), muLawToPcm16(cA[4].payload));
  assert.deepEqual(
    [2, 4].map(
      (i) => assessCallerSpeech(cA[i].payload, fxA.echoRef).likelyEcho,
    ),
    [true, true],
  );
  const rA = assessConversationFaultMedia({ ...fxA, nowMs: 120 });
  assert.equal(rA.ok, false);
  assert.equal(rA.faultVerified, true);
  assert.equal(rA.stage, "recovery");
  assert.equal(rA.reason, "contradictory_echo_observation");
  assert.deepEqual(assessConversationFaultMedia({ ...fxA, nowMs: 120 }), rA);

  // Reverse direction sign flip on c[2]
  const fxB = buildEchoFixture({ bindReference: true });
  const cB = byDir(fxB, "caller");
  cB[2].payload = cB[4].payload.slice();
  cB[2].payload[0] ^= 128;
  assert.deepEqual(
    [2, 4].map(
      (i) => assessCallerSpeech(cB[i].payload, fxB.echoRef).likelyEcho,
    ),
    [false, false],
  );
  const rB = assessConversationFaultMedia({ ...fxB, nowMs: 120 });
  assert.equal(rB.ok, false);
  assert.equal(rB.faultVerified, false);
  assert.equal(rB.stage, "fault");
  assert.equal(rB.reason, "contradictory_echo_observation");
  assert.deepEqual(assessConversationFaultMedia({ ...fxB, nowMs: 120 }), rB);

  // Unrelated 900 Hz waveform claimed likelyEcho=true
  const fxC = buildEchoFixture({ bindReference: true });
  byDir(fxC, "caller")[2].payload = sineMuLawPayload(900);
  const rC = assessConversationFaultMedia({ ...fxC, nowMs: 120 });
  assert.equal(rC.ok, false);
  assert.equal(rC.faultVerified, false);
  assert.equal(rC.stage, "fault");
  assert.equal(rC.reason, "contradictory_echo_observation");

  // Constant 0x35 recovery caller frame yields inconclusive echoChecked=false from production gate
  const fxD = buildEchoFixture({ bindReference: true });
  byDir(fxD, "caller")[4].payload.fill(0x35);
  assert.equal(
    assessCallerSpeech(byDir(fxD, "caller")[4].payload, fxD.echoRef)
      .echoChecked,
    false,
  );
  const rD = assessConversationFaultMedia({ ...fxD, nowMs: 120 });
  assert.equal(rD.ok, false);
  assert.equal(rD.faultVerified, true);
  assert.equal(rD.stage, "recovery");
  assert.equal(rD.reason, "unreliable_echo_observation");
  assert.ok(
    rD.missingObservations.includes("reliable_echo_reference_observation"),
  );
  assert.ok(rD.missingObservations.includes("echo_checked_recovery_frames"));

  // Constant 0x41 callee reference cannot establish reliable echo observation
  const fxE = buildEchoFixture({ bindReference: true });
  for (const p of byDir(fxE, "callee")) p.payload.fill(0x41);
  const rE = assessConversationFaultMedia({ ...fxE, nowMs: 120 });
  assert.equal(rE.ok, false);
  assert.equal(rE.faultVerified, false);
  assert.equal(rE.stage, "fault");
  assert.equal(rE.reason, "unreliable_echo_observation");
  assert.ok(
    rE.missingObservations.includes("reliable_echo_reference_observation"),
  );
  assert.ok(
    rE.missingObservations.includes("verified_echo_frame_in_fault_window"),
  );
});

test("PR #4181 round-2 #2: echo rejects cross-generation splicing between checked_non_echo and recovery audio", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  const buildCrossGenSplice = (pinRecovery) => {
    const fx = buildEchoFixture({ bindReference: true });
    const d = byDir(fx, "callee");
    d[3].payload = silencePayload();
    d[4].payload = silencePayload();
    d[5].attribution = buildAttr(NEW_PLAYBACK_ID, NEW_PLAYBACK_GEN);
    d[5].payload = sineMuLawPayload(660);
    if (pinRecovery) {
      fx.recovery = {
        ...fx.recovery,
        playbackIdHash: NEW_PLAYBACK_ID,
        playbackGeneration: NEW_PLAYBACK_GEN,
        receivedFrameCount: 1,
      };
    } else {
      fx.recovery = {
        ...fx.recovery,
        receivedFrameCount: 3,
      };
    }
    return fx;
  };

  for (const pin of [true, false]) {
    const fx = buildCrossGenSplice(pin);
    const r = assessConversationFaultMedia({ ...fx, nowMs: 120 });
    assert.equal(r.ok, false, `pin=${pin}`);
    assert.equal(r.faultVerified, true, `pin=${pin}`);
    assert.equal(r.stage, "recovery", `pin=${pin}`);
    assert.equal(r.reason, "invalid_echo_recovery_reference", `pin=${pin}`);
    assert.deepEqual(assessConversationFaultMedia({ ...fx, nowMs: 120 }), r);
  }
});

test("PR #4181 round-2 #3: barge_in validates explicit references and unwrapped cross-generation ordering", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  // Fabricated reference on onset fails at fault
  const badOnsetRef = buildBargeInFixture();
  const cOnset = byDir(badOnsetRef, "caller");
  cOnset[2].speech.referencePlaybackIdHash = THIRD_PLAYBACK_ID;
  cOnset[2].speech.referencePlaybackGeneration = 999;
  const rBadOnset = assessConversationFaultMedia({
    ...badOnsetRef,
    nowMs: 120,
  });
  assert.equal(rBadOnset.ok, false);
  assert.equal(rBadOnset.faultVerified, false);
  assert.equal(rBadOnset.stage, "fault");
  assert.equal(rBadOnset.reason, "cross_playback_echo_reference");

  // Fabricated reference on recovery speech fails at recovery
  const badRecRef = buildBargeInFixture();
  const cRec = byDir(badRecRef, "caller");
  cRec[4].payload = sineMuLawPayload(1100, 4 * 160, 12000);
  cRec[4].speech = assessCallerSpeech(cRec[4].payload, badRecRef.echoRef, {
    referencePlaybackIdHash: THIRD_PLAYBACK_ID,
    referencePlaybackGeneration: 999,
  });
  const rBadRec = assessConversationFaultMedia({ ...badRecRef, nowMs: 120 });
  assert.equal(rBadRec.ok, false);
  assert.equal(rBadRec.faultVerified, true);
  assert.equal(rBadRec.stage, "recovery");
  assert.equal(rBadRec.reason, "invalid_echo_recovery_reference");

  // Unpaired reference field rejected at fault
  const unpaired = buildBargeInFixture();
  byDir(unpaired, "caller")[2].speech.referencePlaybackIdHash = OLD_PLAYBACK_ID;
  const rUnpaired = assessConversationFaultMedia({ ...unpaired, nowMs: 120 });
  assert.equal(rUnpaired.ok, false);
  assert.equal(rUnpaired.faultVerified, false);
  assert.equal(rUnpaired.stage, "fault");
  assert.equal(rUnpaired.reason, "invalid_caller_speech_evidence");

  // Swapped d[2]/d[3] sequence+timestamp creates 7->8->7->8 send order (normal and 16-bit wraparound)
  for (const baseSeqCallee of [1000, 65533]) {
    const swapFx = buildBargeInFixture({ baseSeqCallee });
    const d = byDir(swapFx, "callee");
    [d[2].sequenceNumber, d[3].sequenceNumber] = [
      d[3].sequenceNumber,
      d[2].sequenceNumber,
    ];
    [d[2].timestamp, d[3].timestamp] = [d[3].timestamp, d[2].timestamp];
    swapFx.recovery.receivedFrameCount = 2;
    const rSwap = assessConversationFaultMedia({ ...swapFx, nowMs: 120 });
    assert.equal(rSwap.ok, false, `baseSeq=${baseSeqCallee}`);
    assert.equal(rSwap.faultVerified, false, `baseSeq=${baseSeqCallee}`);
    assert.equal(rSwap.stage, "fault", `baseSeq=${baseSeqCallee}`);
    assert.equal(
      rSwap.reason,
      "stale_old_playback_after_new_generation",
      `baseSeq=${baseSeqCallee}`,
    );
    assert.deepEqual(
      assessConversationFaultMedia({ ...swapFx, nowMs: 120 }),
      rSwap,
    );
  }

  // Positive control 1: same-generation reordering within OLD/7 and NEW/8 remains allowed
  const sameGenOld = buildBargeInFixture();
  const dOld = byDir(sameGenOld, "callee");
  [dOld[0].sequenceNumber, dOld[1].sequenceNumber] = [
    dOld[1].sequenceNumber,
    dOld[0].sequenceNumber,
  ];
  [dOld[0].timestamp, dOld[1].timestamp] = [
    dOld[1].timestamp,
    dOld[0].timestamp,
  ];
  assert.equal(
    assessConversationFaultMedia({ ...sameGenOld, nowMs: 120 }).ok,
    true,
  );

  const sameGenNew = buildBargeInFixture();
  const dNew = byDir(sameGenNew, "callee");
  [dNew[4].sequenceNumber, dNew[5].sequenceNumber] = [
    dNew[5].sequenceNumber,
    dNew[4].sequenceNumber,
  ];
  [dNew[4].timestamp, dNew[5].timestamp] = [
    dNew[5].timestamp,
    dNew[4].timestamp,
  ];
  assert.equal(
    assessConversationFaultMedia({ ...sameGenNew, nowMs: 120 }).ok,
    true,
  );

  // Positive control 2: explicit valid NEW/8 reference on recovery caller speech passes
  const validRecRef = buildBargeInFixture();
  const vCallee = byDir(validRecRef, "callee");
  const newRef = buildEchoRef(vCallee.slice(3, 5).map((p) => p.payload));
  const vCaller = byDir(validRecRef, "caller");
  vCaller[4].payload = sineMuLawPayload(1100, 4 * 160, 12000);
  vCaller[4].speech = assessCallerSpeech(vCaller[4].payload, newRef, {
    referencePlaybackIdHash: NEW_PLAYBACK_ID,
    referencePlaybackGeneration: NEW_PLAYBACK_GEN,
  });
  assert.equal(
    assessConversationFaultMedia({ ...validRecRef, nowMs: 120 }).ok,
    true,
  );
});

test("PR #4181 round-2 #4 and #5: barge_in rejects bidirectional replay and reports first failed stage by window", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  // #4a: callee new-generation frames echo caller onset payload
  const loopback = buildBargeInFixture();
  const lc = byDir(loopback, "caller");
  for (const p of byDir(loopback, "callee").slice(3)) {
    p.payload = lc[2].payload.slice();
  }
  const rLoop = assessConversationFaultMedia({ ...loopback, nowMs: 120 });
  assert.equal(rLoop.ok, false);
  assert.equal(rLoop.faultVerified, true);
  assert.equal(rLoop.stage, "recovery");
  assert.equal(rLoop.reason, "contradictory_echo_observation");
  assert.deepEqual(
    assessConversationFaultMedia({ ...loopback, nowMs: 120 }),
    rLoop,
  );

  // #4b: onset replays callee frame with echoChecked=false
  const unchkEchoOnset = buildBargeInFixture();
  const uc = byDir(unchkEchoOnset, "caller");
  uc[2].payload = byDir(unchkEchoOnset, "callee")[1].payload.slice();
  uc[2].speech.echoChecked = false;
  const rUnchkEcho = assessConversationFaultMedia({
    ...unchkEchoOnset,
    nowMs: 120,
  });
  assert.equal(rUnchkEcho.ok, false);
  assert.equal(rUnchkEcho.faultVerified, false);
  assert.equal(rUnchkEcho.stage, "fault");
  assert.equal(rUnchkEcho.reason, "contradictory_echo_observation");

  // #5a: deleting recovery-only c[4].speech preserves faultVerified=true
  const delRecSpeech = buildBargeInFixture();
  delete byDir(delRecSpeech, "caller")[4].speech;
  const rDelRec = assessConversationFaultMedia({ ...delRecSpeech, nowMs: 120 });
  assert.equal(rDelRec.ok, false);
  assert.equal(rDelRec.faultVerified, true);
  assert.equal(rDelRec.stage, "recovery");
  assert.equal(rDelRec.reason, "invalid_caller_speech_evidence");
  assert.deepEqual(rDelRec.missingObservations, [
    "caller_vad_echo_observations",
  ]);

  // #5b: onset echo contradiction with echoChecked=true fails at fault
  const faultEchoOnset = buildBargeInFixture();
  const fc = byDir(faultEchoOnset, "caller");
  fc[2].payload = byDir(faultEchoOnset, "callee")[1].payload.slice();
  const rFaultEcho = assessConversationFaultMedia({
    ...faultEchoOnset,
    nowMs: 120,
  });
  assert.equal(rFaultEcho.ok, false);
  assert.equal(rFaultEcho.faultVerified, false);
  assert.equal(rFaultEcho.stage, "fault");
  assert.equal(rFaultEcho.reason, "contradictory_echo_observation");

  // Positive control: genuine 1100 Hz onset with echoChecked=false still passes
  const okUnchk = buildBargeInFixture();
  byDir(okUnchk, "caller")[2].speech.echoChecked = false;
  assert.equal(
    assessConversationFaultMedia({ ...okUnchk, nowMs: 120 }).ok,
    true,
  );
});

test("PR #4181 round-3 #1-#4: target attribution, VoiceVadEchoGate RMS monotonicity, reordered recovery checks, and callee seq completeness", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  // #1 control: prior generation THIRD/6 present, c[2] matches OLD/7 -> ok
  const p1Ctrl = buildEchoFixture();
  const p1CtrlD = byDir(p1Ctrl, "callee");
  const p1CtrlC = byDir(p1Ctrl, "caller");
  p1CtrlD[0].attribution = buildAttr(THIRD_PLAYBACK_ID, 6);
  p1CtrlD[0].payload = sineMuLawPayload(900);
  p1CtrlC[2].speech = {
    ...p1CtrlC[2].speech,
    referencePlaybackIdHash: OLD_PLAYBACK_ID,
    referencePlaybackGeneration: OLD_PLAYBACK_GEN,
  };
  assert.equal(
    assessConversationFaultMedia({ ...p1Ctrl, nowMs: 120 }).ok,
    true,
  );

  // #1 bug: c[2] matches ONLY prior gen THIRD/6 while claiming OLD/7 -> fault/cross_playback_echo_reference
  const p1Bug = structuredClone(p1Ctrl);
  byDir(p1Bug, "caller")[2].payload = byDir(p1Bug, "callee")[0].payload.slice();
  const r1Bug = assessConversationFaultMedia({ ...p1Bug, nowMs: 120 });
  assert.equal(r1Bug.ok, false);
  assert.equal(r1Bug.faultVerified, false);
  assert.equal(r1Bug.stage, "fault");
  assert.equal(r1Bug.reason, "cross_playback_echo_reference");
  assert.deepEqual(
    assessConversationFaultMedia({ ...p1Bug, nowMs: 120 }),
    r1Bug,
  );

  // #1 indeterminate target control: OLD/7 constant 0x41 (zero variance) -> fault with missingObservations
  const p1Indet = structuredClone(p1Bug);
  const p1IndetD = byDir(p1Indet, "callee");
  for (let k = 1; k <= 2; k += 1) p1IndetD[k].payload.fill(0x41);
  const r1Indet = assessConversationFaultMedia({ ...p1Indet, nowMs: 120 });
  assert.equal(r1Indet.ok, false);
  assert.equal(r1Indet.faultVerified, false);
  assert.equal(r1Indet.stage, "fault");
  assert.equal(r1Indet.reason, "unreliable_echo_observation");
  assert.ok(r1Indet.missingObservations.length > 0);
  assert.deepEqual(
    assessConversationFaultMedia({ ...p1Indet, nowMs: 120 }),
    r1Indet,
  );

  // #2: hidden residual echo with speechCandidate=false (echo & barge_in), honest control, and low-volume positive control
  for (const [kind, buildFx] of [
    ["echo", () => buildEchoFixture()],
    ["barge_in", () => buildBargeInFixture()],
  ]) {
    const p2Bug = buildFx();
    const p2C = byDir(p2Bug, "caller");
    const p2D = byDir(p2Bug, "callee");
    p2D[2].payload = sineMuLawPayload(440, 2 * 160, 16000);
    p2C[3].payload = p2D[2].payload.slice();
    const r2Bug = assessConversationFaultMedia({ ...p2Bug, nowMs: 120 });
    assert.equal(r2Bug.ok, false, kind);
    assert.equal(r2Bug.faultVerified, true, kind);
    assert.equal(r2Bug.stage, "recovery", kind);
    assert.equal(r2Bug.reason, "contradictory_echo_observation", kind);
    assert.deepEqual(
      assessConversationFaultMedia({ ...p2Bug, nowMs: 120 }),
      r2Bug,
      kind,
    );

    const p2Honest = structuredClone(p2Bug);
    const p2HonestC = byDir(p2Honest, "caller");
    const p2HonestD = byDir(p2Honest, "callee");
    p2HonestC[3].speech = assessCallerSpeech(
      p2HonestC[3].payload,
      buildEchoRef(p2HonestD.slice(0, 3).map((p) => p.payload)),
    );
    const r2Honest = assessConversationFaultMedia({ ...p2Honest, nowMs: 120 });
    assert.equal(r2Honest.ok, false, kind);
    assert.equal(r2Honest.faultVerified, true, kind);
    assert.equal(r2Honest.stage, "recovery", kind);
    assert.equal(r2Honest.reason, "residual_echo_in_recovery_window", kind);

    const p2Low = buildFx();
    byDir(p2Low, "caller")[3].payload = sineMuLawPayload(440, 3 * 160, 200);
    assert.equal(
      assessConversationFaultMedia({ ...p2Low, nowMs: 120 }).ok,
      true,
      kind,
    );
  }

  // #3: reordered recovery frame with invalid ref / audio contradiction vs legitimate same-gen reorder
  for (const [kind, buildFx] of [
    ["echo", () => buildEchoFixture()],
    ["barge_in", () => buildBargeInFixture()],
  ]) {
    const p3InOrder = buildFx();
    const p3b = byDir(p3InOrder, "caller")[3];
    p3b.payload = sineMuLawPayload(900);
    p3b.speech = {
      speechCandidate: true,
      echoChecked: true,
      likelyEcho: false,
      referencePlaybackIdHash: THIRD_PLAYBACK_ID,
      referencePlaybackGeneration: 999,
    };
    const r3In = assessConversationFaultMedia({ ...p3InOrder, nowMs: 120 });
    assert.equal(r3In.ok, false, kind);
    assert.equal(r3In.faultVerified, true, kind);
    assert.equal(r3In.stage, "recovery", kind);
    assert.equal(r3In.reason, "invalid_echo_recovery_reference", kind);

    const p3Swap = structuredClone(p3InOrder);
    const sC = byDir(p3Swap, "caller");
    [sC[2].sequenceNumber, sC[3].sequenceNumber] = [
      sC[3].sequenceNumber,
      sC[2].sequenceNumber,
    ];
    [sC[2].timestamp, sC[3].timestamp] = [sC[3].timestamp, sC[2].timestamp];
    const r3Swap = assessConversationFaultMedia({ ...p3Swap, nowMs: 120 });
    assert.equal(r3Swap.ok, false, kind);
    assert.equal(r3Swap.faultVerified, true, kind);
    assert.equal(r3Swap.stage, "recovery", kind);
    assert.equal(r3Swap.reason, "invalid_echo_recovery_reference", kind);
    assert.deepEqual(
      assessConversationFaultMedia({ ...p3Swap, nowMs: 120 }),
      r3Swap,
      kind,
    );

    const p3Audio = buildFx();
    const aC = byDir(p3Audio, "caller");
    const aD = byDir(p3Audio, "callee");
    aC[3].payload = aD[1].payload.slice();
    aC[3].speech = {
      speechCandidate: true,
      echoChecked: true,
      likelyEcho: false,
    };
    [aC[2].sequenceNumber, aC[3].sequenceNumber] = [
      aC[3].sequenceNumber,
      aC[2].sequenceNumber,
    ];
    [aC[2].timestamp, aC[3].timestamp] = [aC[3].timestamp, aC[2].timestamp];
    const r3Audio = assessConversationFaultMedia({ ...p3Audio, nowMs: 120 });
    assert.equal(r3Audio.ok, false, kind);
    assert.equal(r3Audio.faultVerified, true, kind);
    assert.equal(r3Audio.stage, "recovery", kind);
    assert.equal(r3Audio.reason, "contradictory_echo_observation", kind);

    const p3Legit = buildFx();
    const lC = byDir(p3Legit, "caller");
    [lC[2].sequenceNumber, lC[3].sequenceNumber] = [
      lC[3].sequenceNumber,
      lC[2].sequenceNumber,
    ];
    [lC[2].timestamp, lC[3].timestamp] = [lC[3].timestamp, lC[2].timestamp];
    assert.equal(
      assessConversationFaultMedia({ ...p3Legit, nowMs: 120 }).ok,
      true,
      kind,
    );
  }

  // #4: echo callee sequence gap right before checked_non_echo (complete, removed, late matching, late non-matching)
  const p4Full = buildEchoFixture();
  byDir(p4Full, "callee")[3].payload = byDir(
    p4Full,
    "caller",
  )[4].payload.slice();
  const r4Full = assessConversationFaultMedia({ ...p4Full, nowMs: 120 });
  assert.equal(r4Full.ok, false);
  assert.equal(r4Full.faultVerified, true);
  assert.equal(r4Full.stage, "recovery");
  assert.equal(r4Full.reason, "contradictory_echo_observation");

  const p4Removed = structuredClone(p4Full);
  const removedPkt = byDir(p4Removed, "callee")[3];
  p4Removed.capture.packets = p4Removed.capture.packets.filter(
    (p) => p !== removedPkt,
  );
  p4Removed.recovery.receivedFrameCount = 2;
  const r4Removed = assessConversationFaultMedia({ ...p4Removed, nowMs: 120 });
  assert.equal(r4Removed.ok, false);
  assert.equal(r4Removed.faultVerified, true);
  assert.equal(r4Removed.stage, "recovery");
  assert.equal(r4Removed.reason, "missing_echo_observations");
  assert.ok(
    r4Removed.missingObservations.includes("complete_callee_echo_reference"),
  );
  assert.deepEqual(
    assessConversationFaultMedia({ ...p4Removed, nowMs: 120 }),
    r4Removed,
  );

  const p4LateMatch = structuredClone(p4Full);
  byDir(p4LateMatch, "callee")[3].arrivalMs = 101;
  p4LateMatch.capture.packets = sortPackets(p4LateMatch.capture.packets);
  p4LateMatch.recovery.receivedFrameCount = 2;
  const r4LateMatch = assessConversationFaultMedia({
    ...p4LateMatch,
    nowMs: 120,
  });
  assert.equal(r4LateMatch.ok, false);
  assert.equal(r4LateMatch.faultVerified, true);
  assert.equal(r4LateMatch.stage, "recovery");
  assert.equal(r4LateMatch.reason, "contradictory_echo_observation");
  assert.ok(
    r4LateMatch.missingObservations.includes("complete_callee_echo_reference"),
  );

  const p4LateNoMatch = buildEchoFixture();
  byDir(p4LateNoMatch, "callee")[3].arrivalMs = 101;
  p4LateNoMatch.capture.packets = sortPackets(p4LateNoMatch.capture.packets);
  p4LateNoMatch.recovery.receivedFrameCount = 2;
  const r4LateNoMatch = assessConversationFaultMedia({
    ...p4LateNoMatch,
    nowMs: 120,
  });
  assert.equal(r4LateNoMatch.ok, false);
  assert.equal(r4LateNoMatch.faultVerified, true);
  assert.equal(r4LateNoMatch.stage, "recovery");
  assert.equal(r4LateNoMatch.reason, "missing_echo_observations");
  assert.ok(
    r4LateNoMatch.missingObservations.includes(
      "complete_callee_echo_reference",
    ),
  );
});

test("PR #4193 round-4 #1-#3: VoiceVadEchoGate threshold, caller recovery seq gaps, and direct stage identity checks", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  for (const [kind, buildFx] of [
    ["echo", () => buildEchoFixture()],
    ["barge_in", () => buildBargeInFixture()],
  ]) {
    // #1: amplitude 9000 hidden echo (speechCandidate=false) rejected at recovery
    const p1Amp9000 = buildFx();
    const p1C = byDir(p1Amp9000, "caller");
    const p1D = byDir(p1Amp9000, "callee");
    p1D[2].payload = sineMuLawPayload(440, 2 * 160, 9000);
    p1C[3].payload = p1D[2].payload.slice();
    const r1Amp9000 = assessConversationFaultMedia({
      ...p1Amp9000,
      nowMs: 120,
    });
    assert.equal(r1Amp9000.ok, false, kind);
    assert.equal(r1Amp9000.faultVerified, true, kind);
    assert.equal(r1Amp9000.stage, "recovery", kind);
    assert.equal(r1Amp9000.reason, "contradictory_echo_observation", kind);
    assert.deepEqual(
      assessConversationFaultMedia({ ...p1Amp9000, nowMs: 120 }),
      r1Amp9000,
      kind,
    );

    // #1: unmodified callee frame copied into caller with speechCandidate=false rejected
    const p1Unmod = buildFx();
    byDir(p1Unmod, "caller")[3].payload = byDir(
      p1Unmod,
      "callee",
    )[2].payload.slice();
    const r1Unmod = assessConversationFaultMedia({ ...p1Unmod, nowMs: 120 });
    assert.equal(r1Unmod.ok, false, kind);
    assert.equal(r1Unmod.faultVerified, true, kind);
    assert.equal(r1Unmod.stage, "recovery", kind);
    assert.equal(r1Unmod.reason, "contradictory_echo_observation", kind);

    // #1: honest amplitude 9000 echo rejected as residual_echo_in_recovery_window
    const p1Honest = structuredClone(p1Amp9000);
    const p1HonestC = byDir(p1Honest, "caller");
    const p1HonestD = byDir(p1Honest, "callee");
    p1HonestC[3].speech = assessCallerSpeech(
      p1HonestC[3].payload,
      buildEchoRef(p1HonestD.slice(0, 3).map((p) => p.payload)),
    );
    const r1Honest = assessConversationFaultMedia({ ...p1Honest, nowMs: 120 });
    assert.equal(r1Honest.ok, false, kind);
    assert.equal(r1Honest.faultVerified, true, kind);
    assert.equal(r1Honest.stage, "recovery", kind);
    assert.equal(r1Honest.reason, "residual_echo_in_recovery_window", kind);

    // #1: amplitude 200 non-speech positive control passes
    const p1Low = buildFx();
    byDir(p1Low, "caller")[3].payload = sineMuLawPayload(440, 3 * 160, 200);
    assert.equal(
      assessConversationFaultMedia({ ...p1Low, nowMs: 120 }).ok,
      true,
      kind,
    );

    // #1: unbound capture.vadRmsThreshold is rejected; traceable custom threshold passes
    const p1Custom = buildFx();
    p1Custom.capture.vadRmsThreshold = 7000;
    byDir(p1Custom, "caller")[3].payload = sineMuLawPayload(440, 3 * 160, 5000);
    const r1Unbound = assessConversationFaultMedia({ ...p1Custom, nowMs: 120 });
    assert.equal(r1Unbound.ok, false, kind);
    assert.equal(r1Unbound.stage, "fault", kind);
    assert.equal(r1Unbound.reason, "missing_echo_observations", kind);
    assert.ok(
      r1Unbound.missingObservations.includes("independent_vad_rms_threshold"),
      kind,
    );
    const r1CustomTooLow = assessConversationFaultMedia({
      ...p1Custom,
      nowMs: 120,
      vadRmsThreshold: 7000,
    });
    assert.equal(r1CustomTooLow.ok, true, kind);
    const r1Conflict = assessConversationFaultMedia({
      ...p1Custom,
      nowMs: 120,
      vadRmsThreshold: 400,
    });
    assert.equal(r1Conflict.ok, false, kind);
    assert.equal(r1Conflict.stage, "fault", kind);
    assert.equal(r1Conflict.reason, "contradictory_vad_configuration", kind);
    assert.ok(
      r1Conflict.missingObservations.includes("valid_vad_rms_threshold"),
      kind,
    );
    for (const badThreshold of [0, -1, Number.NaN, null]) {
      const p1Bad = buildFx();
      p1Bad.capture.vadRmsThreshold = badThreshold;
      const rBad = assessConversationFaultMedia({ ...p1Bad, nowMs: 120 });
      assert.equal(rBad.ok, false, kind);
      assert.equal(rBad.stage, "fault", kind);
      assert.equal(rBad.reason, "missing_echo_observations", kind);
      assert.ok(
        rBad.missingObservations.includes("valid_vad_rms_threshold"),
        kind,
      );
    }

    // #2: late residual echo at 101ms (normal seq & 16-bit wraparound)
    const p2Late = buildFx();
    const p2LateC = byDir(p2Late, "caller");
    const p2LateD = byDir(p2Late, "callee");
    p2LateC[3].payload = p2LateD[2].payload.slice();
    p2LateC[3].speech = assessCallerSpeech(
      p2LateC[3].payload,
      buildEchoRef(p2LateD.slice(0, 3).map((p) => p.payload)),
    );
    p2LateC[3].arrivalMs = 101;
    p2Late.capture.packets = sortPackets(p2Late.capture.packets);
    const r2Late = assessConversationFaultMedia({ ...p2Late, nowMs: 120 });
    assert.equal(r2Late.ok, false, kind);
    assert.equal(r2Late.faultVerified, true, kind);
    assert.equal(r2Late.stage, "recovery", kind);
    assert.equal(r2Late.reason, "residual_echo_in_recovery_window", kind);
    assert.ok(
      r2Late.missingObservations.includes("complete_caller_recovery_capture"),
      kind,
    );
    assert.deepEqual(
      assessConversationFaultMedia({ ...p2Late, nowMs: 120 }),
      r2Late,
      kind,
    );

    const p2Wrap = buildFx();
    const p2WrapC = byDir(p2Wrap, "caller");
    const p2WrapD = byDir(p2Wrap, "callee");
    p2WrapC.forEach((p, j) => {
      p.sequenceNumber = (65535 - 2 + j) & 0xffff;
    });
    p2WrapC[3].payload = p2WrapD[2].payload.slice();
    p2WrapC[3].speech = assessCallerSpeech(
      p2WrapC[3].payload,
      buildEchoRef(p2WrapD.slice(0, 3).map((p) => p.payload)),
    );
    p2WrapC[3].arrivalMs = 101;
    p2Wrap.capture.packets = sortPackets(p2Wrap.capture.packets);
    const r2Wrap = assessConversationFaultMedia({ ...p2Wrap, nowMs: 120 });
    assert.equal(r2Wrap.ok, false, kind);
    assert.equal(r2Wrap.faultVerified, true, kind);
    assert.equal(r2Wrap.stage, "recovery", kind);
    assert.equal(r2Wrap.reason, "residual_echo_in_recovery_window", kind);
    assert.ok(
      r2Wrap.missingObservations.includes("complete_caller_recovery_capture"),
      kind,
    );

    // #2: combined late hidden echo (amp 9000, speechCandidate=false) at 101ms
    const p2LateHidden = buildFx();
    const p2LHC = byDir(p2LateHidden, "caller");
    const p2LHD = byDir(p2LateHidden, "callee");
    p2LHD[2].payload = sineMuLawPayload(440, 2 * 160, 9000);
    p2LHC[3].payload = p2LHD[2].payload.slice();
    p2LHC[3].arrivalMs = 101;
    p2LateHidden.capture.packets = sortPackets(p2LateHidden.capture.packets);
    const r2LH = assessConversationFaultMedia({ ...p2LateHidden, nowMs: 120 });
    assert.equal(r2LH.ok, false, kind);
    assert.equal(r2LH.faultVerified, true, kind);
    assert.equal(r2LH.stage, "recovery", kind);
    assert.equal(r2LH.reason, "contradictory_echo_observation", kind);
    assert.ok(
      r2LH.missingObservations.includes("complete_caller_recovery_capture"),
      kind,
    );

    // #2: removed caller recovery frame
    const p2Removed = buildFx();
    const removedB = byDir(p2Removed, "caller")[3];
    p2Removed.capture.packets = p2Removed.capture.packets.filter(
      (p) => p !== removedB,
    );
    const r2Removed = assessConversationFaultMedia({
      ...p2Removed,
      nowMs: 120,
    });
    assert.equal(r2Removed.ok, false, kind);
    assert.equal(r2Removed.faultVerified, true, kind);
    assert.equal(r2Removed.stage, "recovery", kind);
    if (kind === "echo") {
      assert.equal(r2Removed.reason, "missing_echo_observations", kind);
      assert.ok(
        r2Removed.missingObservations.includes(
          "complete_caller_recovery_capture",
        ),
        kind,
      );
    } else {
      assert.equal(r2Removed.reason, "unverified_barge_in_recovery", kind);
    }

    // #2: late silent frame at 101ms cannot endorse recovery
    const p2LateSilent = buildFx();
    byDir(p2LateSilent, "caller")[3].arrivalMs = 101;
    p2LateSilent.capture.packets = sortPackets(p2LateSilent.capture.packets);
    const r2LateSilent = assessConversationFaultMedia({
      ...p2LateSilent,
      nowMs: 120,
    });
    assert.equal(r2LateSilent.ok, false, kind);
    assert.equal(r2LateSilent.faultVerified, true, kind);
    assert.equal(r2LateSilent.stage, "recovery", kind);
    assert.equal(r2LateSilent.reason, "missing_echo_observations", kind);
    assert.ok(
      r2LateSilent.missingObservations.includes(
        "complete_caller_recovery_capture",
      ),
      kind,
    );

    // #2 positive control: post-window echo with seq strictly above last in-window frame
    const p2Post = buildFx();
    const p2PostC = byDir(p2Post, "caller");
    const p2PostD = byDir(p2Post, "callee");
    const lastC = p2PostC[p2PostC.length - 1];
    const postPayload = p2PostD[2].payload.slice();
    p2Post.capture.packets = sortPackets([
      ...p2Post.capture.packets,
      {
        ...lastC,
        sequenceNumber: (lastC.sequenceNumber + 1) & 0xffff,
        timestamp: (lastC.timestamp + 160) >>> 0,
        arrivalMs: 101,
        payload: postPayload,
        speech: assessCallerSpeech(
          postPayload,
          buildEchoRef(p2PostD.slice(0, 3).map((p) => p.payload)),
        ),
      },
    ]);
    assert.equal(
      assessConversationFaultMedia({ ...p2Post, nowMs: 120 }).ok,
      true,
      kind,
    );

    // #3: direct assessConversationFaultMedia optional stage identity mismatches (16 cases)
    for (const [target, expectFaultVerified] of [
      ["fault", false],
      ["recovery", true],
    ]) {
      for (const [field, value, expectReason] of [
        ["callIdHash", "c".repeat(64), "call_mismatch"],
        ["sessionIdHash", "f".repeat(64), "session_mismatch"],
        ["generation", 777, "generation_mismatch"],
        ["triggerId", "another-event", "trigger_mismatch"],
      ]) {
        const p3 = buildFx();
        p3[target][field] = value;
        const r3 = assessConversationFaultMedia({ ...p3, nowMs: 120 });
        assert.equal(r3.ok, false, `${kind}:${target}:${field}`);
        assert.equal(
          r3.faultVerified,
          expectFaultVerified,
          `${kind}:${target}:${field}`,
        );
        assert.equal(r3.stage, target, `${kind}:${target}:${field}`);
        assert.equal(r3.reason, expectReason, `${kind}:${target}:${field}`);
        assert.deepEqual(
          assessConversationFaultMedia({ ...p3, nowMs: 120 }),
          r3,
          `${kind}:${target}:${field}`,
        );
      }
    }

    // #3 positive control: explicit matching identity fields pass
    const p3Match = buildFx();
    for (const target of ["fault", "recovery"]) {
      p3Match[target].callIdHash = p3Match.trigger.callIdHash;
      p3Match[target].sessionIdHash = p3Match.trigger.sessionIdHash;
      p3Match[target].generation = p3Match.trigger.generation;
      p3Match[target].triggerId = p3Match.trigger.triggerId;
    }
    assert.equal(
      assessConversationFaultMedia({ ...p3Match, nowMs: 120 }).ok,
      true,
      kind,
    );
  }
});

test("PR #4193 round-5 #1-#4: independent VAD threshold binding, duplicate audio conflicts, barge_in callee seq gaps, and direct event type checks", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((packet) => packet.direction === dir);

  for (const kind of ["echo", "barge_in"]) {
    const buildFx = () =>
      kind === "echo" ? buildEchoFixture() : buildBargeInFixture();

    // #1: unbound capture.vadRmsThreshold cannot override production default 400
    const f1Unbound = buildFx();
    const f1UnboundC = byDir(f1Unbound, "caller");
    const f1UnboundD = byDir(f1Unbound, "callee");
    f1UnboundD[2].payload = sineMuLawPayload(440, 2 * 160, 9000);
    f1UnboundC[3].payload = f1UnboundD[2].payload.slice();
    f1Unbound.capture.vadRmsThreshold = 7000;
    const r1Unbound = assessConversationFaultMedia({
      ...f1Unbound,
      nowMs: 120,
    });
    assert.equal(r1Unbound.ok, false, `${kind}:unbound`);
    assert.equal(r1Unbound.faultVerified, false, `${kind}:unbound`);
    assert.equal(r1Unbound.stage, "fault", `${kind}:unbound`);
    assert.equal(
      r1Unbound.reason,
      "missing_echo_observations",
      `${kind}:unbound`,
    );
    assert.ok(
      r1Unbound.missingObservations.includes("independent_vad_rms_threshold"),
      `${kind}:unbound`,
    );
    assert.deepEqual(
      assessConversationFaultMedia({ ...f1Unbound, nowMs: 120 }),
      r1Unbound,
      `${kind}:unbound_replay`,
    );

    // #1 positive controls: pinned trigger.vadRmsThreshold and matching default 400
    const f1Pinned = buildFx();
    f1Pinned.trigger = { ...f1Pinned.trigger, vadRmsThreshold: 7000 };
    f1Pinned.capture.vadRmsThreshold = 7000;
    byDir(f1Pinned, "caller")[3].payload = sineMuLawPayload(440, 3 * 160, 5000);
    assert.equal(
      assessConversationFaultMedia({ ...f1Pinned, nowMs: 120 }).ok,
      true,
      `${kind}:pinned_7000`,
    );
    const f1ConflictTriggerArg = assessConversationFaultMedia({
      ...f1Pinned,
      vadRmsThreshold: 400,
      nowMs: 120,
    });
    assert.equal(
      f1ConflictTriggerArg.ok,
      false,
      `${kind}:conflict_trigger_arg`,
    );
    assert.equal(
      f1ConflictTriggerArg.reason,
      "contradictory_vad_configuration",
      `${kind}:conflict_trigger_arg`,
    );
    const f1DefaultMatch = buildFx();
    f1DefaultMatch.capture.vadRmsThreshold = 400;
    byDir(f1DefaultMatch, "caller")[3].payload = sineMuLawPayload(
      440,
      3 * 160,
      200,
    );
    assert.equal(
      assessConversationFaultMedia({ ...f1DefaultMatch, nowMs: 120 }).ok,
      true,
      `${kind}:default_400_match`,
    );

    // #2: duplicate unwrapped sequence with identical tag but conflicting audio
    const f2DupB = buildFx();
    const f2DupBC = byDir(f2DupB, "caller");
    const f2DupBD = byDir(f2DupB, "callee");
    f2DupB.capture.packets.push({
      ...f2DupBC[3],
      arrivalMs: f2DupBC[3].arrivalMs + 1,
      payload: f2DupBD[2].payload.slice(),
    });
    f2DupB.capture.packets = sortPackets(f2DupB.capture.packets);
    const r2DupB = assessConversationFaultMedia({ ...f2DupB, nowMs: 120 });
    assert.equal(r2DupB.ok, false, `${kind}:dup_b`);
    assert.equal(r2DupB.faultVerified, true, `${kind}:dup_b`);
    assert.equal(r2DupB.stage, "recovery", `${kind}:dup_b`);
    assert.equal(
      r2DupB.reason,
      "conflicting_audio_for_duplicate_sequence",
      `${kind}:dup_b`,
    );
    assert.deepEqual(
      assessConversationFaultMedia({ ...f2DupB, nowMs: 120 }),
      r2DupB,
      `${kind}:dup_b_replay`,
    );

    const f2DupCi = buildFx();
    const f2DupCiC = byDir(f2DupCi, "caller");
    const f2DupCiD = byDir(f2DupCi, "callee");
    f2DupCi.capture.packets.push({
      ...f2DupCiC[2],
      arrivalMs: f2DupCiC[2].arrivalMs + 1,
      payload:
        kind === "echo" ? sineMuLawPayload(1100) : f2DupCiD[1].payload.slice(),
    });
    f2DupCi.capture.packets = sortPackets(f2DupCi.capture.packets);
    const r2DupCi = assessConversationFaultMedia({ ...f2DupCi, nowMs: 120 });
    assert.equal(r2DupCi.ok, false, `${kind}:dup_ci`);
    assert.equal(r2DupCi.faultVerified, false, `${kind}:dup_ci`);
    assert.equal(r2DupCi.stage, "fault", `${kind}:dup_ci`);
    assert.equal(
      r2DupCi.reason,
      "conflicting_audio_for_duplicate_sequence",
      `${kind}:dup_ci`,
    );

    const f2DupDi1 = buildFx();
    const f2DupDi1D = byDir(f2DupDi1, "callee");
    f2DupDi1.capture.packets.push({
      ...f2DupDi1D[3],
      arrivalMs: f2DupDi1D[3].arrivalMs + 1,
      payload: silencePayload(),
    });
    f2DupDi1.capture.packets = sortPackets(f2DupDi1.capture.packets);
    const r2DupDi1 = assessConversationFaultMedia({ ...f2DupDi1, nowMs: 120 });
    assert.equal(r2DupDi1.ok, false, `${kind}:dup_di1`);
    assert.equal(r2DupDi1.faultVerified, true, `${kind}:dup_di1`);
    assert.equal(r2DupDi1.stage, "recovery", `${kind}:dup_di1`);
    assert.equal(
      r2DupDi1.reason,
      "conflicting_audio_for_duplicate_sequence",
      `${kind}:dup_di1`,
    );

    // #2 positive control: identical audio & tag duplicates count unique frames once
    const f2Ident = buildFx();
    const f2IdentC = byDir(f2Ident, "caller");
    const f2IdentD = byDir(f2Ident, "callee");
    f2Ident.capture.packets.push(
      {
        ...f2IdentC[2],
        arrivalMs: f2IdentC[2].arrivalMs + 1,
        payload: f2IdentC[2].payload.slice(),
      },
      {
        ...f2IdentC[3],
        arrivalMs: f2IdentC[3].arrivalMs + 1,
        payload: f2IdentC[3].payload.slice(),
      },
      {
        ...f2IdentD[3],
        arrivalMs: f2IdentD[3].arrivalMs + 1,
        payload: f2IdentD[3].payload.slice(),
      },
    );
    f2Ident.capture.packets = sortPackets(f2Ident.capture.packets);
    const r2Ident = assessConversationFaultMedia({ ...f2Ident, nowMs: 120 });
    assert.equal(r2Ident.ok, true, `${kind}:ident_dup`);
    assert.equal(
      r2Ident.measured.recoveryWindow.receivedFrameCount,
      3,
      `${kind}:ident_dup_count`,
    );

    // #4: direct export rejects conflicting explicit event type per stage while preserving compact inputs
    for (const [target, faultVerified, expectReason, badType] of [
      ["fault", false, "invalid_fault_type", "sip_bye"],
      [
        "fault",
        false,
        "invalid_fault_type",
        kind === "echo" ? "barge_in" : "echo_observed",
      ],
      ["recovery", true, "invalid_recovery_type", "sip_bye"],
    ]) {
      const f4 = buildFx();
      f4[target].type = badType;
      const r4 = assessConversationFaultMedia({ ...f4, nowMs: 120 });
      assert.equal(r4.ok, false, `${kind}:${target}:${badType}`);
      assert.equal(
        r4.faultVerified,
        faultVerified,
        `${kind}:${target}:${badType}`,
      );
      assert.equal(r4.stage, target, `${kind}:${target}:${badType}`);
      assert.equal(r4.reason, expectReason, `${kind}:${target}:${badType}`);
      assert.deepEqual(
        assessConversationFaultMedia({ ...f4, nowMs: 120 }),
        r4,
        `${kind}:${target}:${badType}:replay`,
      );
    }
    const f4Compact = buildFx();
    delete f4Compact.fault.type;
    delete f4Compact.recovery.type;
    assert.equal(
      assessConversationFaultMedia({ ...f4Compact, nowMs: 120 }).ok,
      true,
      `${kind}:compact_omit_type`,
    );
  }

  // #3: barge_in callee sequence gap hiding new-gen caller replay (normal & 16-bit wraparound)
  for (const [label, wrap] of [
    ["normal", false],
    ["wrap", true],
  ]) {
    const f3 = buildBargeInFixture();
    const f3C = byDir(f3, "caller");
    const f3D = byDir(f3, "callee");
    if (wrap) {
      f3D.forEach((p, j) => {
        p.sequenceNumber = (65535 - 2 + j) & 0xffff;
      });
    }
    f3D[3].payload = f3C[2].payload.slice();
    f3D[3].arrivalMs = 101;
    f3.recovery.receivedFrameCount = 2;
    f3.capture.packets = sortPackets(f3.capture.packets);
    const r3 = assessConversationFaultMedia({ ...f3, nowMs: 120 });
    assert.equal(r3.ok, false, `barge_in_gap_${label}`);
    assert.equal(r3.faultVerified, true, `barge_in_gap_${label}`);
    assert.equal(r3.stage, "recovery", `barge_in_gap_${label}`);
    assert.equal(
      r3.reason,
      "contradictory_echo_observation",
      `barge_in_gap_${label}`,
    );
    assert.ok(
      r3.missingObservations.includes("complete_callee_recovery_capture"),
      `barge_in_gap_${label}`,
    );
    assert.deepEqual(
      assessConversationFaultMedia({ ...f3, nowMs: 120 }),
      r3,
      `barge_in_gap_${label}_replay`,
    );
  }

  // #3: clean late callee frame creating a gap still fails with missing observation
  const f3CleanGap = buildBargeInFixture();
  byDir(f3CleanGap, "callee")[3].arrivalMs = 101;
  f3CleanGap.recovery.receivedFrameCount = 2;
  f3CleanGap.capture.packets = sortPackets(f3CleanGap.capture.packets);
  const r3CleanGap = assessConversationFaultMedia({
    ...f3CleanGap,
    nowMs: 120,
  });
  assert.equal(r3CleanGap.ok, false);
  assert.equal(r3CleanGap.faultVerified, true);
  assert.equal(r3CleanGap.stage, "recovery");
  assert.equal(r3CleanGap.reason, "unverified_barge_in_recovery");
  assert.ok(
    r3CleanGap.missingObservations.includes("complete_callee_recovery_capture"),
  );

  // #3 positive controls: legitimate in-window reorder and post-window higher-seq d[5]@101
  const f3Reorder = buildBargeInFixture();
  const f3ReorderD = byDir(f3Reorder, "callee");
  [f3ReorderD[3].sequenceNumber, f3ReorderD[4].sequenceNumber] = [
    f3ReorderD[4].sequenceNumber,
    f3ReorderD[3].sequenceNumber,
  ];
  [f3ReorderD[3].timestamp, f3ReorderD[4].timestamp] = [
    f3ReorderD[4].timestamp,
    f3ReorderD[3].timestamp,
  ];
  f3Reorder.capture.packets = sortPackets(f3Reorder.capture.packets);
  assert.equal(
    assessConversationFaultMedia({ ...f3Reorder, nowMs: 120 }).ok,
    true,
  );

  const f3Post = buildBargeInFixture();
  const f3PostC = byDir(f3Post, "caller");
  const f3PostD = byDir(f3Post, "callee");
  f3PostD[5].payload = f3PostC[2].payload.slice();
  f3PostD[5].arrivalMs = 101;
  f3Post.recovery.receivedFrameCount = 2;
  f3Post.capture.packets = sortPackets(f3Post.capture.packets);
  assert.equal(
    assessConversationFaultMedia({ ...f3Post, nowMs: 120 }).ok,
    true,
  );
});

test("PR #4193 round-6 #1-#2: full recovery-window callee replay checks stay independent of seq filtering and recovery playback pinning", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);
  const swapSeqTs = (a, b) => {
    [a.sequenceNumber, b.sequenceNumber] = [b.sequenceNumber, a.sequenceNumber];
    [a.timestamp, b.timestamp] = [b.timestamp, a.timestamp];
  };
  const applyF1Base = (fx) => {
    const c = byDir(fx, "caller");
    const d = byDir(fx, "callee");
    d[2].arrivalMs = c[2].arrivalMs + 4;
    d[2].attribution = buildAttr(NEW_PLAYBACK_ID, NEW_PLAYBACK_GEN);
    d[2].payload = sineMuLawPayload(660, 2 * 160, 10000);
    return { c, d };
  };
  const applyF2Base = (fx, replay) => {
    const c = byDir(fx, "caller");
    const d = byDir(fx, "callee");
    c[3].payload = sineMuLawPayload(900);
    c[3].speech = assessCallerSpeech(
      c[3].payload,
      buildEchoRef(d.slice(0, 3).map((p) => p.payload)),
      {
        referencePlaybackIdHash: OLD_PLAYBACK_ID,
        referencePlaybackGeneration: OLD_PLAYBACK_GEN,
      },
    );
    d[3].arrivalMs += 5;
    if (replay) {
      d[3].payload = c[3].payload.slice();
    }
    for (let j = 4; j <= 5; j += 1) {
      d[j].attribution = buildAttr(NEW_PLAYBACK_ID, NEW_PLAYBACK_GEN);
      d[j].payload = sineMuLawPayload(660, j * 160, 10000);
    }
    d[4].arrivalMs -= 1;
    c[4].speech.referencePlaybackIdHash = NEW_PLAYBACK_ID;
    c[4].speech.referencePlaybackGeneration = NEW_PLAYBACK_GEN;
    return { c, d };
  };

  for (const withCount of [true, false]) {
    const run = (fx, rec) => {
      Object.assign(fx.recovery, rec);
      if (!withCount) {
        delete fx.recovery.receivedFrameCount;
      }
      fx.capture.packets = sortPackets(fx.capture.packets);
      const r1 = assessConversationFaultMedia({ ...fx, nowMs: 120 });
      const r2 = assessConversationFaultMedia({ ...fx, nowMs: 120 });
      assert.deepEqual(r1, r2);
      return r1;
    };

    // #1 unfiltered control
    {
      const fx = buildBargeInFixture();
      const { c, d } = applyF1Base(fx);
      d[3].payload = c[2].payload.slice();
      const r = run(fx, withCount ? { receivedFrameCount: 3 } : {});
      assert.equal(r.ok, false, `F1_unfiltered:${withCount}`);
      assert.equal(r.faultVerified, true);
      assert.equal(r.stage, "recovery");
      assert.equal(r.reason, "contradictory_echo_observation");
    }

    // #1 reordered replay (normal & 16-bit wraparound)
    for (const [label, wrap] of [
      ["normal", false],
      ["wrap", true],
    ]) {
      const fx = buildBargeInFixture();
      const { c, d } = applyF1Base(fx);
      d[3].payload = c[2].payload.slice();
      if (wrap) {
        d.forEach((p, j) => {
          p.sequenceNumber = (65535 - 2 + j) & 0xffff;
        });
      }
      swapSeqTs(d[2], d[3]);
      const r = run(fx, withCount ? { receivedFrameCount: 2 } : {});
      assert.equal(r.ok, false, `F1_reordered_${label}:${withCount}`);
      assert.equal(r.faultVerified, true);
      assert.equal(r.stage, "recovery");
      assert.equal(r.reason, "contradictory_echo_observation");

      // positive control: same reorder without replay
      const ctrl = buildBargeInFixture();
      const { d: ctrlD } = applyF1Base(ctrl);
      if (wrap) {
        ctrlD.forEach((p, j) => {
          p.sequenceNumber = (65535 - 2 + j) & 0xffff;
        });
      }
      swapSeqTs(ctrlD[2], ctrlD[3]);
      assert.equal(
        run(ctrl, withCount ? { receivedFrameCount: 2 } : {}).ok,
        true,
        `F1_ctrl_clean_${label}:${withCount}`,
      );
    }

    // #1 pre-fault NEW/8 frame replaying caller barge-in
    {
      const fx = buildBargeInFixture();
      const { c, d } = applyF1Base(fx);
      d[2].payload = c[2].payload.slice();
      const r = run(fx, withCount ? { receivedFrameCount: 3 } : {});
      assert.equal(r.ok, false, `F1_prefault_newgen:${withCount}`);
      assert.equal(r.faultVerified, true);
      assert.equal(r.stage, "recovery");
      assert.equal(r.reason, "contradictory_echo_observation");
    }

    // #2 unpinned replay control
    {
      const fx = buildEchoFixture();
      applyF2Base(fx, true);
      const r = run(fx, withCount ? { receivedFrameCount: 3 } : {});
      assert.equal(r.ok, false, `F2_unpinned:${withCount}`);
      assert.equal(r.faultVerified, true);
      assert.equal(r.stage, "recovery");
      assert.equal(r.reason, "contradictory_echo_observation");
    }

    // #2 pinned NEW/8 replay
    {
      const fx = buildEchoFixture();
      applyF2Base(fx, true);
      const r = run(fx, {
        playbackIdHash: NEW_PLAYBACK_ID,
        playbackGeneration: NEW_PLAYBACK_GEN,
        ...(withCount ? { receivedFrameCount: 2 } : {}),
      });
      assert.equal(r.ok, false, `F2_pinned:${withCount}`);
      assert.equal(r.faultVerified, true);
      assert.equal(r.stage, "recovery");
      assert.equal(r.reason, "contradictory_echo_observation");
    }

    // #2 reordered callee replay pinned NEW/8
    {
      const fx = buildEchoFixture();
      const { d } = applyF2Base(fx, true);
      swapSeqTs(d[2], d[3]);
      const r = run(fx, {
        playbackIdHash: NEW_PLAYBACK_ID,
        playbackGeneration: NEW_PLAYBACK_GEN,
        ...(withCount ? { receivedFrameCount: 2 } : {}),
      });
      assert.equal(r.ok, false, `F2_reordered:${withCount}`);
      assert.equal(r.faultVerified, true);
      assert.equal(r.stage, "recovery");
      assert.equal(r.reason, "contradictory_echo_observation");
    }

    // #2 positive controls: clean pinned, clean unpinned, and post-window higher-seq d[6]@101
    {
      const ctrlPinned = buildEchoFixture();
      applyF2Base(ctrlPinned, false);
      assert.equal(
        run(ctrlPinned, {
          playbackIdHash: NEW_PLAYBACK_ID,
          playbackGeneration: NEW_PLAYBACK_GEN,
          ...(withCount ? { receivedFrameCount: 2 } : {}),
        }).ok,
        true,
        `F2_ctrl_pinned_clean:${withCount}`,
      );

      const ctrlUnpinned = buildEchoFixture();
      applyF2Base(ctrlUnpinned, false);
      assert.equal(
        run(ctrlUnpinned, withCount ? { receivedFrameCount: 3 } : {}).ok,
        true,
        `F2_ctrl_unpinned_clean:${withCount}`,
      );

      const ctrlPost = buildEchoFixture();
      const { c: postC, d: postD } = applyF2Base(ctrlPost, false);
      const lastD = postD[5];
      ctrlPost.capture.packets.push({
        ...lastD,
        sequenceNumber: (lastD.sequenceNumber + 1) & 0xffff,
        timestamp: (lastD.timestamp + 160) >>> 0,
        arrivalMs: 101,
        payload: postC[3].payload.slice(),
        attribution: buildAttr(NEW_PLAYBACK_ID, NEW_PLAYBACK_GEN),
      });
      assert.equal(
        run(ctrlPost, {
          playbackIdHash: NEW_PLAYBACK_ID,
          playbackGeneration: NEW_PLAYBACK_GEN,
          ...(withCount ? { receivedFrameCount: 2 } : {}),
        }).ok,
        true,
        `F2_ctrl_post_window:${withCount}`,
      );
    }
  }
});

test("PR #4193 round-7 #1: sub-VAD audible caller frames cannot be replayed as non-echo recovery while preserving silence, callee-originated, and low-volume no-replay controls", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  const runDirect = (fx, withCount) => {
    if (!withCount) {
      delete fx.recovery.receivedFrameCount;
    }
    fx.capture.packets = sortPackets(fx.capture.packets);
    const r1 = assessConversationFaultMedia({ ...fx, nowMs: 120 });
    const r2 = assessConversationFaultMedia({ ...fx, nowMs: 120 });
    assert.deepEqual(r1, r2);
    return r1;
  };

  for (const kind of ["barge_in", "echo"]) {
    const buildFx = () =>
      kind === "barge_in" ? buildBargeInFixture() : buildEchoFixture();

    for (const withCount of [true, false]) {
      for (const amplitude of [500, 600]) {
        for (const variant of ["independent", "silence", "copy", "gain"]) {
          const fx = buildFx();
          const c = byDir(fx, "caller");
          const d = byDir(fx, "callee");
          const b = c[3];
          b.arrivalMs -= 1;
          b.payload = sineMuLawPayload(900, 0, amplitude);
          b.speech = assessCallerSpeech(
            b.payload,
            buildEchoRef(d.slice(0, 3).map((p) => p.payload)),
          );
          assert.equal(
            b.speech.speechCandidate,
            amplitude === 600,
            `${kind}:${withCount}:${amplitude}:${variant}:vad`,
          );
          for (let j = 3; j <= 5; j += 1) {
            d[j].payload = silencePayload();
          }
          d[4].payload =
            variant === "copy"
              ? b.payload.slice()
              : variant === "gain"
                ? sineMuLawPayload(900, 0, 10000)
                : variant === "independent"
                  ? sineMuLawPayload(660, 0, 10000)
                  : silencePayload();
          if (variant === "copy") {
            assert.deepEqual(
              muLawToPcm16(b.payload),
              muLawToPcm16(d[4].payload),
            );
          }
          const reverseRef = buildEchoRef([b.payload]);
          if (variant === "copy" || variant === "gain") {
            assert.equal(
              reverseRef.isLikelyEcho(muLawToPcm16(d[4].payload)),
              true,
            );
          }
          const r = runDirect(fx, withCount);
          const tag = `${kind}:${withCount}:${amplitude}:${variant}`;
          if (variant === "independent") {
            assert.equal(r.ok, true, tag);
            assert.equal(r.measured?.recoveryWindow?.silentFrameCount, 2, tag);
          } else if (variant === "silence") {
            assert.equal(r.ok, false, tag);
            assert.equal(r.faultVerified, true, tag);
            assert.equal(r.stage, "recovery", tag);
            assert.equal(
              r.reason,
              kind === "barge_in"
                ? "unverified_barge_in_recovery"
                : "silent_recovery_audio",
              tag,
            );
          } else {
            assert.equal(r.ok, false, tag);
            assert.equal(r.faultVerified, true, tag);
            assert.equal(r.stage, "recovery", tag);
            assert.equal(r.reason, "contradictory_echo_observation", tag);
          }
        }
      }

      // Control: true silent caller frame at 79ms with independent callee recovery
      {
        const fx = buildFx();
        const c = byDir(fx, "caller");
        const d = byDir(fx, "callee");
        const b = c[3];
        b.arrivalMs -= 1;
        b.payload = silencePayload();
        b.speech = assessCallerSpeech(
          b.payload,
          buildEchoRef(d.slice(0, 3).map((p) => p.payload)),
        );
        assert.equal(b.speech.speechCandidate, false);
        for (let j = 3; j <= 5; j += 1) {
          d[j].payload = silencePayload();
        }
        d[4].payload = sineMuLawPayload(660, 0, 10000);
        const r = runDirect(fx, withCount);
        assert.equal(r.ok, true, `${kind}:ctrl_true_silence:${withCount}`);
      }

      // Control: attenuated callee-originated caller frame below VAD threshold
      {
        const fx = buildFx();
        const c = byDir(fx, "caller");
        const d = byDir(fx, "callee");
        const b = c[3];
        b.arrivalMs -= 1;
        b.payload = sineMuLawPayload(440, 3 * 160, 500);
        b.speech = assessCallerSpeech(
          b.payload,
          buildEchoRef(d.slice(0, 3).map((p) => p.payload)),
        );
        assert.deepEqual(b.speech, {
          speechCandidate: false,
          echoChecked: false,
          likelyEcho: false,
        });
        assert.equal(
          buildEchoRef(d.slice(0, 3).map((p) => p.payload)).isLikelyEcho(
            muLawToPcm16(b.payload),
          ),
          true,
        );
        for (let j = 3; j <= 5; j += 1) {
          d[j].payload = silencePayload();
        }
        d[4].payload = sineMuLawPayload(440, 4 * 160, 10000);
        const r = runDirect(fx, withCount);
        assert.equal(
          r.ok,
          true,
          `${kind}:ctrl_callee_originated_sub_vad:${withCount}`,
        );
      }
    }
  }
});

test("PR #4193 round-8 #1 & #2: same-ms target callee cannot self-bootstrap prior source and inconclusive reverse echo verdicts fail closed", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);

  const runDirect = (fx, withCount) => {
    if (!withCount) {
      delete fx.recovery.receivedFrameCount;
    }
    const r1 = assessConversationFaultMedia({ ...fx, nowMs: 120 });
    const r2 = assessConversationFaultMedia({ ...fx, nowMs: 120 });
    assert.deepEqual(r1, r2);
    return r1;
  };

  for (const kind of ["barge_in", "echo"]) {
    const buildFx = () =>
      kind === "barge_in" ? buildBargeInFixture() : buildEchoFixture();

    for (const withCount of [true, false]) {
      // #1: same-ms (offset 0) copy & gain in BOTH [caller, callee] and [callee, caller] orders
      for (const order of ["caller_first", "callee_first"]) {
        for (const [hz, amp] of [
          [900, 500],
          [900, 10000],
        ]) {
          const fx = buildFx();
          const c = byDir(fx, "caller");
          const d = byDir(fx, "callee");
          const b = c[3];
          const a = d[3];
          b.payload = sineMuLawPayload(900, 0, 500);
          const prior = buildEchoRef(d.slice(0, 3).map((p) => p.payload));
          b.speech = assessCallerSpeech(b.payload, prior);
          assert.equal(prior.isLikelyEcho(muLawToPcm16(b.payload)), false);
          for (let j = 3; j <= 5; j += 1) d[j].payload = silencePayload();
          a.payload = sineMuLawPayload(hz, 0, amp);
          fx.capture.packets = sortPackets(fx.capture.packets);
          if (order === "caller_first") {
            const ix = fx.capture.packets.indexOf(a);
            assert.equal(fx.capture.packets[ix + 1], b);
            fx.capture.packets.splice(ix, 2, b, a);
          }
          const r = runDirect(fx, withCount);
          const tag = `r8_1:${kind}:${withCount}:${order}:${hz}:${amp}`;
          assert.equal(r.ok, false, tag);
          assert.equal(r.faultVerified, true, tag);
          assert.equal(r.recoveryVerified, false, tag);
          assert.equal(r.stage, "recovery", tag);
          assert.equal(r.reason, "contradictory_echo_observation", tag);
        }
      }

      // #2: inconclusive (undefined) reverse verdict as sole audible recovery frame
      for (const offset of [-1, 0]) {
        for (const [hz, amp] of [
          [900, 50],
          [938, 10000],
        ]) {
          const fx = buildFx();
          const c = byDir(fx, "caller");
          const d = byDir(fx, "callee");
          const b = c[3];
          const a = d[3];
          b.arrivalMs += offset;
          b.payload = sineMuLawPayload(900, 0, 500);
          const prior = buildEchoRef(d.slice(0, 3).map((p) => p.payload));
          b.speech = assessCallerSpeech(b.payload, prior);
          for (let j = 3; j <= 5; j += 1) d[j].payload = silencePayload();
          a.payload = sineMuLawPayload(hz, 0, amp);
          fx.capture.packets = sortPackets(fx.capture.packets);
          const source =
            kind === "barge_in" ? [c[2].payload, b.payload] : [b.payload];
          assert.equal(
            buildEchoRef(source).isLikelyEcho(muLawToPcm16(a.payload)),
            undefined,
          );
          const r = runDirect(fx, withCount);
          const tag = `r8_2:${kind}:${withCount}:${offset}:${hz}:${amp}`;
          assert.equal(r.ok, false, tag);
          assert.equal(r.faultVerified, true, tag);
          assert.equal(r.recoveryVerified, false, tag);
          assert.equal(r.stage, "recovery", tag);
          assert.equal(r.reason, "unreliable_echo_observation", tag);
          assert.ok(
            r.missingObservations.includes(
              "reliable_echo_reference_observation",
            ),
            tag,
          );
          assert.ok(
            r.missingObservations.includes(
              "reliable_independent_recovery_audio",
            ),
            tag,
          );
        }
      }

      // Control: same-ms provably earlier callee 440Hz origin
      {
        const fx = buildFx();
        const c = byDir(fx, "caller");
        const d = byDir(fx, "callee");
        const b = c[3];
        const a = d[3];
        b.payload = sineMuLawPayload(440, 3 * 160, 500);
        const prior = buildEchoRef(d.slice(0, 3).map((p) => p.payload));
        b.speech = assessCallerSpeech(b.payload, prior);
        assert.equal(prior.isLikelyEcho(muLawToPcm16(b.payload)), true);
        for (let j = 3; j <= 5; j += 1) d[j].payload = silencePayload();
        a.payload = sineMuLawPayload(440, 3 * 160, 10000);
        fx.capture.packets = sortPackets(fx.capture.packets);
        assert.equal(
          runDirect(fx, withCount).ok,
          true,
          `ctrl_earlier_callee:${kind}:${withCount}`,
        );
      }

      // Control: same-ms independent 660Hz and true silence
      for (const variant of ["independent", "silence"]) {
        const fx = buildFx();
        const c = byDir(fx, "caller");
        const d = byDir(fx, "callee");
        const b = c[3];
        const a = d[3];
        b.payload =
          variant === "silence"
            ? silencePayload()
            : sineMuLawPayload(900, 0, 500);
        const prior = buildEchoRef(d.slice(0, 3).map((p) => p.payload));
        b.speech = assessCallerSpeech(b.payload, prior);
        for (let j = 3; j <= 5; j += 1) d[j].payload = silencePayload();
        a.payload = sineMuLawPayload(660, 0, 10000);
        fx.capture.packets = sortPackets(fx.capture.packets);
        assert.equal(
          runDirect(fx, withCount).ok,
          true,
          `ctrl_same_ms_${variant}:${kind}:${withCount}`,
        );
      }

      // Control: reliable independent 660Hz alongside inconclusive frame on same target playback
      for (const [hz, amp] of [
        [900, 50],
        [938, 10000],
      ]) {
        const fx = buildFx();
        const c = byDir(fx, "caller");
        const d = byDir(fx, "callee");
        const b = c[3];
        b.arrivalMs -= 1;
        b.payload = sineMuLawPayload(900, 0, 500);
        const prior = buildEchoRef(d.slice(0, 3).map((p) => p.payload));
        b.speech = assessCallerSpeech(b.payload, prior);
        for (let j = 3; j <= 5; j += 1) d[j].payload = silencePayload();
        d[3].payload = sineMuLawPayload(hz, 0, amp);
        d[4].payload = sineMuLawPayload(660, 0, 10000);
        fx.capture.packets = sortPackets(fx.capture.packets);
        assert.equal(
          runDirect(fx, withCount).ok,
          true,
          `ctrl_with_independent:${kind}:${withCount}:${hz}:${amp}`,
        );
      }
    }
  }

  // Control: no suspicious caller speech before inconclusive-shaped callee
  for (const [kind, hz, amp] of [
    ["echo", 900, 50],
    ["barge_in", 938, 10000],
  ]) {
    const fx = kind === "barge_in" ? buildBargeInFixture() : buildEchoFixture();
    const c = byDir(fx, "caller");
    const d = byDir(fx, "callee");
    c[3].payload = silencePayload();
    c[3].speech = assessCallerSpeech(
      c[3].payload,
      buildEchoRef(d.slice(0, 3).map((p) => p.payload)),
    );
    for (let j = 3; j <= 5; j += 1) d[j].payload = silencePayload();
    d[3].payload = sineMuLawPayload(hz, 0, amp);
    fx.capture.packets = sortPackets(fx.capture.packets);
    assert.equal(
      runDirect(fx, true).ok,
      true,
      `ctrl_no_suspicious_caller:${kind}:${hz}:${amp}`,
    );
  }

  // Negative control (barge_in): trailing old-playback 440Hz frame in recovery window
  // cannot satisfy reliable independent proof when the sole audible new-playback frame is undefined
  for (const [hz, amp] of [
    [900, 50],
    [938, 10000],
  ]) {
    const fx = buildBargeInFixture({ newStartAtMs: 80 });
    const c = byDir(fx, "caller");
    const d = byDir(fx, "callee");
    // d[3] at 60ms stays old playback (440Hz, in recovery window > fault.atMs=45)
    d[3].payload = sineMuLawPayload(440, 3 * 160, 10000);
    d[3].attribution = buildAttr(OLD_PLAYBACK_ID, OLD_PLAYBACK_GEN);
    c[4].arrivalMs -= 1; // 79ms
    c[4].payload = sineMuLawPayload(900, 0, 500);
    const prior = buildEchoRef(d.slice(0, 4).map((p) => p.payload));
    c[4].speech = assessCallerSpeech(c[4].payload, prior);
    d[4].payload = sineMuLawPayload(hz, 0, amp); // 80ms, sole audible new playback
    d[5].payload = silencePayload(); // 100ms, silent new playback
    fx.recovery.receivedFrameCount = 2;
    fx.capture.packets = sortPackets(fx.capture.packets);
    const r = runDirect(fx, true);
    const tag = `neg_trailing_old_cannot_qualify:${hz}:${amp}`;
    assert.equal(r.ok, false, tag);
    assert.equal(r.faultVerified, true, tag);
    assert.equal(r.recoveryVerified, false, tag);
    assert.equal(r.stage, "recovery", tag);
    assert.equal(r.reason, "unreliable_echo_observation", tag);
    assert.ok(r.missingObservations.length > 0, tag);
    assert.ok(
      r.missingObservations.includes("reliable_echo_reference_observation"),
      tag,
    );
    assert.ok(
      r.missingObservations.includes("reliable_independent_recovery_audio"),
      tag,
    );
  }
});

test("PR #4193 round-9 #1: positive likelyEcho provenance requires strictly prior callee playback", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);
  const swapSeqTs = (a, b) => {
    [a.sequenceNumber, b.sequenceNumber] = [b.sequenceNumber, a.sequenceNumber];
    [a.timestamp, b.timestamp] = [b.timestamp, a.timestamp];
  };

  for (const withCount of [true, false]) {
    for (const source of ["silent", "other", "match"]) {
      for (const offset of [-1, 0, 1, 2]) {
        for (const flip of offset === 0 ? [false, true] : [false]) {
          const fx = buildEchoFixture();
          const c = byDir(fx, "caller");
          const d = byDir(fx, "callee");
          const b = c[2];
          const a = d[2];
          a.arrivalMs += offset;
          a.payload = sineMuLawPayload(900);
          b.payload = a.payload.slice();
          if (source === "silent") {
            for (const p of d.slice(0, 2)) p.payload = silencePayload();
          }
          if (source === "match") {
            d[1].payload = b.payload.slice();
          }
          if (offset === 2) swapSeqTs(a, d[1]);
          fx.capture.packets = sortPackets(fx.capture.packets);
          if (flip) {
            const ix = fx.capture.packets.indexOf(a);
            assert.equal(fx.capture.packets[ix + 1], b);
            fx.capture.packets.splice(ix, 2, b, a);
          }
          const prior = buildEchoRef(
            d.filter((f) => f.arrivalMs < b.arrivalMs).map((p) => p.payload),
          ).isLikelyEcho(muLawToPcm16(b.payload));
          assert.equal(
            prior,
            source === "match" || offset < 0
              ? true
              : source === "silent"
                ? undefined
                : false,
          );
          if (!withCount) {
            delete fx.recovery.receivedFrameCount;
          }
          const r = assessConversationFaultMedia({ ...fx, nowMs: 120 });
          assert.deepEqual(
            assessConversationFaultMedia({ ...fx, nowMs: 120 }),
            r,
          );
          const tag = `r9_echo:${withCount}:${source}:${offset}:${flip}`;
          if (prior === true) {
            assert.equal(r.ok, true, tag);
          } else {
            assert.equal(r.ok, false, tag);
            assert.equal(r.faultVerified, false, tag);
            assert.equal(r.recoveryVerified, false, tag);
            assert.equal(r.stage, "fault", tag);
            if (source === "silent" && offset >= 0) {
              assert.equal(r.reason, "missing_echo_observations", tag);
              assert.ok(
                r.missingObservations.includes(
                  "audible_assistant_playback_before_echo",
                ),
                tag,
              );
            } else if (source === "other" && offset === 1) {
              assert.equal(r.reason, "contradictory_echo_observation", tag);
            } else {
              assert.equal(r.reason, "unreliable_echo_observation", tag);
              assert.ok(
                r.missingObservations.includes(
                  "audible_assistant_playback_before_echo",
                ),
                tag,
              );
              assert.ok(
                r.missingObservations.includes(
                  "verified_echo_frame_in_fault_window",
                ),
                tag,
              );
            }
          }
        }
      }
    }
  }

  // barge_in ignored-echo control: likelyEcho=true before real onset
  for (const mode of ["same_ms_only", "late_reordered_only", "prior_match"]) {
    const fx = buildBargeInFixture();
    const c = byDir(fx, "caller");
    const d = byDir(fx, "callee");
    const b = c[1];
    const a = d[1];
    const wave = sineMuLawPayload(900);
    a.payload = wave.slice();
    b.payload = wave.slice();
    b.speech = {
      speechCandidate: true,
      echoChecked: true,
      likelyEcho: true,
    };
    if (mode === "prior_match") {
      d[0].payload = wave.slice();
    } else if (mode === "late_reordered_only") {
      a.arrivalMs += 2;
      swapSeqTs(a, d[0]);
    }
    fx.capture.packets = sortPackets(fx.capture.packets);
    const r = assessConversationFaultMedia({ ...fx, nowMs: 120 });
    assert.deepEqual(assessConversationFaultMedia({ ...fx, nowMs: 120 }), r);
    const tag = `r9_barge_in_ignored_echo:${mode}`;
    if (mode === "prior_match") {
      assert.equal(r.ok, true, tag);
    } else {
      assert.equal(r.ok, false, tag);
      assert.equal(r.faultVerified, false, tag);
      assert.equal(r.stage, "fault", tag);
      assert.equal(r.reason, "unreliable_echo_observation", tag);
      assert.ok(
        r.missingObservations.includes(
          "audible_assistant_playback_before_echo",
        ),
        tag,
      );
      assert.ok(
        r.missingObservations.includes("verified_echo_frame_in_fault_window"),
        tag,
      );
    }
  }
});

test("PR #4193 round-10 #1: recovery checked_non_echo requires strictly prior reliable callee provenance", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);
  const swapSeqTs = (a, b) => {
    [a.sequenceNumber, b.sequenceNumber] = [b.sequenceNumber, a.sequenceNumber];
    [a.timestamp, b.timestamp] = [b.timestamp, a.timestamp];
  };

  for (const kind of ["echo", "barge_in"]) {
    for (const withCount of [true, false]) {
      for (const source of ["silent", "dc", "valid"]) {
        for (const mode of ["early", "tie", "late", "reorder"]) {
          const fx =
            kind === "echo" ? buildEchoFixture() : buildBargeInFixture();
          const c = byDir(fx, "caller");
          const d = byDir(fx, "callee");
          const a = d[5];
          const b = c[5];
          c[4].payload = silencePayload();
          c[4].speech = assessCallerSpeech(c[4].payload);
          for (const p of d.slice(3)) {
            p.attribution = buildAttr(NEW_PLAYBACK_ID, 8);
            p.payload =
              p === a || source === "valid"
                ? sineMuLawPayload(660)
                : source === "dc"
                  ? new Uint8Array(160).fill(0x41)
                  : silencePayload();
          }
          b.payload = sineMuLawPayload(900);
          b.speech = {
            speechCandidate: true,
            likelyEcho: false,
            echoChecked: true,
            referencePlaybackIdHash: NEW_PLAYBACK_ID,
            referencePlaybackGeneration: 8,
          };
          if (mode === "early") a.arrivalMs = 99;
          if (mode === "late" || mode === "reorder") b.arrivalMs = 99;
          if (mode === "reorder") swapSeqTs(a, d[4]);
          fx.capture.packets = sortPackets(fx.capture.packets);
          if (mode === "tie") {
            const ix = fx.capture.packets.indexOf(a);
            assert.equal(fx.capture.packets[ix + 1], b);
            fx.capture.packets.splice(ix, 2, b, a);
          }
          const priorRef = new ConfirmationEchoReference([
            Uint8Array.from(d.slice(0, 3).flatMap((p) => [...p.payload])),
          ]);
          for (const p of d
            .slice(3)
            .filter((p) => p.arrivalMs < b.arrivalMs)
            .sort((x, y) => x.sequenceNumber - y.sequenceNumber)) {
            priorRef.recordSent(p.payload);
          }
          const pass = source === "valid" || mode === "early";
          assert.equal(
            priorRef.isLikelyEcho(muLawToPcm16(b.payload)),
            pass ? false : undefined,
          );
          assert.equal(
            assessCallerSpeech(b.payload, priorRef).echoChecked,
            pass,
          );
          if (!withCount) delete fx.recovery.receivedFrameCount;
          const r = assessConversationFaultMedia({ ...fx, nowMs: 120 });
          assert.deepEqual(
            assessConversationFaultMedia({ ...fx, nowMs: 120 }),
            r,
          );
          const tag = `r10_direct:${kind}:${withCount}:${source}:${mode}`;
          if (pass) {
            assert.equal(r.ok, true, tag);
          } else {
            assert.equal(r.ok, false, tag);
            assert.equal(r.faultVerified, true, tag);
            assert.equal(r.recoveryVerified, false, tag);
            assert.equal(r.stage, "recovery", tag);
            assert.equal(
              r.reason,
              source === "silent"
                ? "missing_echo_observations"
                : "unreliable_echo_observation",
              tag,
            );
            assert.ok(r.missingObservations.length > 0, tag);
            assert.ok(
              r.missingObservations.includes("echo_checked_recovery_frames"),
              tag,
            );
            assert.ok(
              r.missingObservations.includes(
                source === "silent"
                  ? "audible_assistant_playback_before_echo"
                  : "reliable_echo_reference_observation",
              ),
              tag,
            );
          }
        }
      }
    }

    // Same-ms first NEW/8 frame (no prior NEW/8 frames): non-echo lacks prior provenance, replay contradicts
    for (const isReplay of [false, true]) {
      const fx = kind === "echo" ? buildEchoFixture() : buildBargeInFixture();
      const c = byDir(fx, "caller");
      const d = byDir(fx, "callee");
      const a = d[5];
      const b = c[5];
      c[4].payload = silencePayload();
      c[4].speech = assessCallerSpeech(c[4].payload);
      for (const p of d.slice(0, 5)) {
        p.attribution = buildAttr(OLD_PLAYBACK_ID, OLD_PLAYBACK_GEN);
        p.payload = sineMuLawPayload(440);
      }
      a.attribution = buildAttr(NEW_PLAYBACK_ID, 8);
      a.payload = sineMuLawPayload(660);
      b.payload = isReplay ? a.payload.slice() : sineMuLawPayload(900);
      b.speech = {
        speechCandidate: true,
        likelyEcho: false,
        echoChecked: true,
        referencePlaybackIdHash: NEW_PLAYBACK_ID,
        referencePlaybackGeneration: 8,
      };
      fx.capture.packets = sortPackets(fx.capture.packets);
      const ix = fx.capture.packets.indexOf(a);
      assert.equal(fx.capture.packets[ix + 1], b);
      fx.capture.packets.splice(ix, 2, b, a);
      delete fx.recovery.receivedFrameCount;
      const r = assessConversationFaultMedia({ ...fx, nowMs: 120 });
      assert.deepEqual(assessConversationFaultMedia({ ...fx, nowMs: 120 }), r);
      const tag = `r10_same_ms_first_new8:${kind}:replay=${isReplay}`;
      assert.equal(r.ok, false, tag);
      assert.equal(r.faultVerified, true, tag);
      assert.equal(r.stage, "recovery", tag);
      if (isReplay) {
        assert.equal(r.reason, "contradictory_echo_observation", tag);
      } else {
        assert.equal(r.reason, "missing_echo_observations", tag);
        assert.ok(
          r.missingObservations.includes(
            "audible_assistant_playback_before_echo",
          ),
          tag,
        );
        assert.ok(
          r.missingObservations.includes("echo_checked_recovery_frames"),
          tag,
        );
      }
    }

    // Dropped callee packet gap: never bridge across gap
    {
      const fx = kind === "echo" ? buildEchoFixture() : buildBargeInFixture();
      const c = byDir(fx, "caller");
      const d = byDir(fx, "callee");
      c[4].payload = silencePayload();
      c[4].speech = assessCallerSpeech(c[4].payload);
      for (const p of d.slice(3)) {
        p.attribution = buildAttr(NEW_PLAYBACK_ID, 8);
        p.payload = sineMuLawPayload(660);
      }
      const dropped = d[4];
      fx.capture.packets = fx.capture.packets.filter((p) => p !== dropped);
      c[5].payload = sineMuLawPayload(900);
      c[5].speech = {
        speechCandidate: true,
        likelyEcho: false,
        echoChecked: true,
        referencePlaybackIdHash: NEW_PLAYBACK_ID,
        referencePlaybackGeneration: 8,
      };
      fx.capture.packets = sortPackets(fx.capture.packets);
      const r = assessConversationFaultMedia({ ...fx, nowMs: 120 });
      assert.deepEqual(assessConversationFaultMedia({ ...fx, nowMs: 120 }), r);
      assert.equal(r.ok, false, kind);
      assert.equal(r.faultVerified, true, kind);
      assert.equal(r.stage, "recovery", kind);
      assert.equal(
        r.reason,
        kind === "echo"
          ? "missing_echo_observations"
          : "unverified_barge_in_recovery",
        kind,
      );
      assert.ok(
        r.missingObservations.includes(
          kind === "echo"
            ? "complete_callee_echo_reference"
            : "packet_loss_present",
        ),
        kind,
      );
    }

    // Reverse callee-replaying-caller contradiction remains rejected
    {
      const fx = kind === "echo" ? buildEchoFixture() : buildBargeInFixture();
      const c = byDir(fx, "caller");
      const d = byDir(fx, "callee");
      c[3].payload = sineMuLawPayload(950);
      c[3].speech = assessCallerSpeech(
        c[3].payload,
        buildEchoRef(d.slice(0, 3).map((p) => p.payload)),
      );
      d[5].payload = c[3].payload.slice();
      if (kind === "barge_in") {
        d[5].attribution = buildAttr(NEW_PLAYBACK_ID, 8);
      }
      fx.capture.packets = sortPackets(fx.capture.packets);
      const r = assessConversationFaultMedia({ ...fx, nowMs: 120 });
      assert.equal(r.ok, false, kind);
      assert.equal(r.faultVerified, true, kind);
      assert.equal(r.stage, "recovery", kind);
      assert.equal(r.reason, "contradictory_echo_observation", kind);
    }
  }

  // barge_in onset echoChecked: false positive control remains accepted
  {
    const fx = buildBargeInFixture();
    byDir(fx, "caller")[2].speech = {
      speechCandidate: true,
      likelyEcho: false,
      echoChecked: false,
    };
    const r = assessConversationFaultMedia({ ...fx, nowMs: 120 });
    assert.deepEqual(assessConversationFaultMedia({ ...fx, nowMs: 120 }), r);
    assert.equal(r.ok, true);
  }
});

test("PR #4193 round-11 #1: assessCalleeReplayingCaller requires strictly prior non-replay callee provenance for non-target frames", () => {
  const byDir = (fx, dir) =>
    fx.capture.packets.filter((p) => p.direction === dir);
  const buildFx = (kind) => {
    const times = [0, 20, 40, 60, 80, 100];
    const oldFrames = times.map((_, i) =>
      sineMuLawPayload(440, i * 160, 10000),
    );
    const newFrames = times.map((_, i) =>
      sineMuLawPayload(660, i * 160, 10000),
    );
    const callerWave = (i) => sineMuLawPayload(1100, i * 160, 12000);
    const echoRef = buildEchoRef(oldFrames.slice(0, 4));
    const callee = times.map((ms, i) =>
      makePacket({
        direction: "callee",
        ssrc: 2222,
        seq: 1000 + i,
        ts: 500000 + i * 160,
        arrivalMs: ms,
        payload: kind === "barge_in" && ms > 60 ? newFrames[i] : oldFrames[i],
        attribution:
          kind === "barge_in" && ms > 60
            ? buildAttr(NEW_PLAYBACK_ID, NEW_PLAYBACK_GEN)
            : buildAttr(OLD_PLAYBACK_ID, OLD_PLAYBACK_GEN),
      }),
    );
    const caller = times.map((ms, i) => {
      let payload = silencePayload();
      let extra = {};
      if (kind === "barge_in" && ms === 60) {
        payload = callerWave(i);
      } else if (kind === "echo" && ms === 60) {
        payload = oldFrames[1];
        extra = {
          referencePlaybackIdHash: OLD_PLAYBACK_ID,
          referencePlaybackGeneration: OLD_PLAYBACK_GEN,
        };
      } else if (kind === "echo" && ms === 100) {
        payload = callerWave(i);
        extra = {
          referencePlaybackIdHash: OLD_PLAYBACK_ID,
          referencePlaybackGeneration: OLD_PLAYBACK_GEN,
        };
      }
      return makePacket({
        direction: "caller",
        ssrc: 1111,
        seq: 2000 + i,
        ts: 800000 + i * 160,
        arrivalMs: ms,
        payload,
        speech: assessCallerSpeech(payload, echoRef, extra),
      });
    });
    const trigger = buildTrigger(kind);
    const fault =
      kind === "barge_in"
        ? {
            type: "barge_in",
            atMs: 65,
            assistantPlaying: true,
            outputCleared: true,
          }
        : { type: "echo_observed", atMs: 65 };
    const recovery = {
      type: "audio_resumed",
      atMs: 100,
      echoAssessment: "checked_non_echo",
      receivedFrameCount: 2,
      ...(kind === "barge_in"
        ? {
            playbackIdHash: NEW_PLAYBACK_ID,
            playbackGeneration: NEW_PLAYBACK_GEN,
          }
        : {}),
    };
    const capture = {
      callIdHash: CALL_ID_HASH,
      sessionIdHash: SESSION_ID_HASH,
      generation: GENERATION,
      channelIdHash: CHANNEL_ID_HASH,
      packets: sortPackets([...callee, ...caller]),
    };
    return { trigger, fault, recovery, capture };
  };

  // Core matrix: non-target old playback dt in [-1, 0, 1], both array orders at dt=0, PCM & gain variants
  for (const kind of ["echo", "barge_in"]) {
    for (const withCount of [true, false]) {
      for (const amp of [500, 10000]) {
        for (const dt of [-1, 0, 1]) {
          const orders =
            dt === 0 ? ["caller_first", "callee_first"] : ["default"];
          for (const order of orders) {
            for (const replay of [true, false]) {
              const fx = buildFx(kind);
              const c = byDir(fx, "caller");
              const d = byDir(fx, "callee");
              const b = c[2];
              const a = d[2];
              b.arrivalMs = 50;
              b.payload = sineMuLawPayload(900, 0, 500);
              const prior = buildEchoRef(d.slice(0, 2).map((p) => p.payload));
              b.speech = assessCallerSpeech(b.payload, prior);
              assert.equal(b.speech.speechCandidate, false);
              assert.equal(prior.isLikelyEcho(muLawToPcm16(b.payload)), false);
              a.arrivalMs = 50 + dt;
              a.payload = sineMuLawPayload(900, 0, amp);
              assert.equal(
                buildEchoRef([a.payload]).isLikelyEcho(muLawToPcm16(b.payload)),
                true,
              );
              for (const p of d.slice(4)) {
                p.payload = replay ? b.payload.slice() : sineMuLawPayload(660);
              }
              fx.capture.packets = sortPackets(fx.capture.packets);
              if (dt === 0) {
                const j = fx.capture.packets.indexOf(a);
                assert.equal(fx.capture.packets[j + 1], b);
                if (order === "caller_first") {
                  fx.capture.packets.splice(j, 2, b, a);
                }
              }
              if (!withCount) delete fx.recovery.receivedFrameCount;
              const reverse = buildEchoRef(
                kind === "echo" ? [b.payload] : [b.payload, c[3].payload],
              );
              assert.equal(
                reverse.isLikelyEcho(muLawToPcm16(d[5].payload)),
                replay,
              );
              const input = { ...fx, nowMs: 120, dispatchedAtMs: 45 };
              const r = assessConversationFaultMedia(input);
              assert.deepEqual(r, assessConversationFaultMedia(input));
              const pass = dt < 0 || !replay;
              const tag = `r11_direct:${kind}:${withCount}:${amp}:${dt}:${order}:${replay}`;
              if (pass) {
                assert.equal(r.ok, true, tag);
              } else {
                assert.equal(r.ok, false, tag);
                assert.equal(r.faultVerified, true, tag);
                assert.equal(r.stage, "recovery", tag);
                assert.equal(r.reason, "contradictory_echo_observation", tag);
              }
            }
          }
        }
      }
    }

    // Control: true silence caller at 50ms with 900Hz old callee at 50ms and 900Hz recovery
    {
      const fx = buildFx(kind);
      const c = byDir(fx, "caller");
      const d = byDir(fx, "callee");
      c[2].arrivalMs = 50;
      c[2].payload = silencePayload();
      c[2].speech = assessCallerSpeech(
        c[2].payload,
        buildEchoRef(d.slice(0, 2).map((p) => p.payload)),
      );
      d[2].arrivalMs = 50;
      d[2].payload = sineMuLawPayload(900, 0, 10000);
      for (const p of d.slice(4)) {
        p.payload = sineMuLawPayload(900, 0, 10000);
      }
      fx.capture.packets = sortPackets(fx.capture.packets);
      const r = assessConversationFaultMedia({
        ...fx,
        nowMs: 120,
        dispatchedAtMs: 45,
      });
      assert.deepEqual(
        r,
        assessConversationFaultMedia({ ...fx, nowMs: 120, dispatchedAtMs: 45 }),
      );
      assert.equal(r.ok, true, `r11_ctrl_silence:${kind}`);
    }

    // Simultaneous target-callee replay at recovery window (both array orders)
    for (const order of ["caller_first", "callee_first"]) {
      const fx = buildFx(kind);
      const c = byDir(fx, "caller");
      const d = byDir(fx, "callee");
      if (kind === "echo") {
        c[4].payload = sineMuLawPayload(1100, 4 * 160, 12000);
        c[4].speech = assessCallerSpeech(
          c[4].payload,
          buildEchoRef(d.slice(0, 4).map((p) => p.payload)),
          {
            referencePlaybackIdHash: OLD_PLAYBACK_ID,
            referencePlaybackGeneration: OLD_PLAYBACK_GEN,
          },
        );
      }
      const b = c[5];
      const a = d[5];
      b.arrivalMs = 100;
      b.payload = sineMuLawPayload(900, 0, 500);
      b.speech = assessCallerSpeech(
        b.payload,
        buildEchoRef(d.slice(0, 5).map((p) => p.payload)),
      );
      a.arrivalMs = 100;
      a.payload = b.payload.slice();
      fx.capture.packets = sortPackets(fx.capture.packets);
      if (order === "caller_first") {
        const j = fx.capture.packets.indexOf(a);
        assert.equal(fx.capture.packets[j + 1], b);
        fx.capture.packets.splice(j, 2, b, a);
      }
      const r = assessConversationFaultMedia({
        ...fx,
        nowMs: 120,
        dispatchedAtMs: 45,
      });
      assert.deepEqual(
        r,
        assessConversationFaultMedia({ ...fx, nowMs: 120, dispatchedAtMs: 45 }),
      );
      const tag = `r11_simul_target:${kind}:${order}`;
      assert.equal(r.ok, false, tag);
      assert.equal(r.faultVerified, true, tag);
      assert.equal(r.stage, "recovery", tag);
      assert.equal(r.reason, "contradictory_echo_observation", tag);
    }

    // Non-target callee replay chaining: c[1]@40 -> d[2]@49 -> c[2]@50 -> d[4..5]
    {
      const fx = buildFx(kind);
      const c = byDir(fx, "caller");
      const d = byDir(fx, "callee");
      c[1].arrivalMs = 40;
      c[1].payload = sineMuLawPayload(900, 0, 500);
      c[1].speech = assessCallerSpeech(
        c[1].payload,
        buildEchoRef(d.slice(0, 2).map((p) => p.payload)),
      );
      d[2].arrivalMs = 49;
      d[2].payload = sineMuLawPayload(900, 0, 10000);
      c[2].arrivalMs = 50;
      c[2].payload = sineMuLawPayload(900, 0, 500);
      c[2].speech = assessCallerSpeech(
        c[2].payload,
        buildEchoRef(d.slice(0, 3).map((p) => p.payload)),
      );
      for (const p of d.slice(4)) {
        p.payload = c[2].payload.slice();
      }
      fx.capture.packets = sortPackets(fx.capture.packets);
      const r = assessConversationFaultMedia({
        ...fx,
        nowMs: 120,
        dispatchedAtMs: 45,
      });
      assert.deepEqual(
        r,
        assessConversationFaultMedia({ ...fx, nowMs: 120, dispatchedAtMs: 45 }),
      );
      const tag = `r11_chain:${kind}`;
      assert.equal(r.ok, false, tag);
      assert.equal(r.faultVerified, true, tag);
      assert.equal(r.stage, "recovery", tag);
      assert.equal(r.reason, "contradictory_echo_observation", tag);
    }

    // Non-target callee same-ms replay with later caller repeat
    {
      const fx = buildFx(kind);
      const c = byDir(fx, "caller");
      const d = byDir(fx, "callee");
      c[2].arrivalMs = 50;
      c[2].payload = sineMuLawPayload(900, 0, 500);
      c[2].speech = assessCallerSpeech(
        c[2].payload,
        buildEchoRef(d.slice(0, 2).map((p) => p.payload)),
      );
      d[2].arrivalMs = 50;
      d[2].payload = sineMuLawPayload(900, 0, 10000);
      c[4].arrivalMs = 75;
      c[4].payload = sineMuLawPayload(900, 0, 500);
      c[4].speech = assessCallerSpeech(
        c[4].payload,
        buildEchoRef(d.slice(0, 4).map((p) => p.payload)),
      );
      for (const p of d.slice(4)) {
        p.payload = c[2].payload.slice();
      }
      fx.capture.packets = sortPackets(fx.capture.packets);
      const r = assessConversationFaultMedia({
        ...fx,
        nowMs: 120,
        dispatchedAtMs: 45,
      });
      assert.deepEqual(
        r,
        assessConversationFaultMedia({ ...fx, nowMs: 120, dispatchedAtMs: 45 }),
      );
      const tag = `r11_same_ms_repeat:${kind}`;
      assert.equal(r.ok, false, tag);
      assert.equal(r.faultVerified, true, tag);
      assert.equal(r.stage, "recovery", tag);
      assert.equal(r.reason, "contradictory_echo_observation", tag);
    }
  }
});
