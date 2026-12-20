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
