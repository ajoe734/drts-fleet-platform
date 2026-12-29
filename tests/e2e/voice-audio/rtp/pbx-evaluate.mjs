// Judges one isolated PBX call from its capture and from the records that the
// UA, the PBX and the peer kept separately. No I/O and no PBX access.
import {
  artifactRef,
  digestBytes,
  manifestBytes,
} from "../evidence/format.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { decodeWavPcm16 } from "../sip-to-llm-sim/audio-synth.mjs";
import { measureInterruptCutoff } from "./interrupt-cutoff.mjs";
import { readCall, requireValue } from "./pbx-capture.mjs";
import {
  CUTOFF_DEADLINE_MS,
  FRAME_BYTES,
  pcmKey,
  playbackFrames,
} from "./pbx-scenarios.mjs";
import { createSpeechGate } from "./production-voice.mjs";
import {
  analyzeBidirectionalCall,
  PCMU_TRACK_PROFILE,
  unwrapSequenceNumbers,
} from "./track-analysis.mjs";
import { buildTrackEvidence } from "./track-evidence.mjs";

const PCM_FRAME_BYTES = FRAME_BYTES * 2;
const SILENCE_KEY = pcmKey(Buffer.alloc(FRAME_BYTES, 0xff));
// A counter read is exact only if no packet was in flight around it.
const READ_GUARD_US = 500;
// Under loopback contention, PJSUA2 may take a few milliseconds to drain a
// packet already stamped by tcpdump before reading its stream counters.
const UA_READ_GUARD_US = 5_000;
// The UA's jitter buffer may still hold or drop a frame at either end.
const MIN_HEARD_FRAMES = 10;

const median = (values) =>
  values.length === 0
    ? null
    : values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

function chunks(bytes, size) {
  requireValue(bytes.length % size === 0, "partial_audio_frame");
  return Array.from({ length: bytes.length / size }, (_, index) =>
    bytes.subarray(index * size, (index + 1) * size),
  );
}

function readWav(wav) {
  const { sampleRate, channels, pcm16Bytes } = decodeWavPcm16(wav);
  requireValue(sampleRate === 8000 && channels === 1, "unsupported_wav");
  return Buffer.from(pcm16Bytes);
}

const wavKeys = (wav) =>
  chunks(readWav(wav), PCM_FRAME_BYTES).map((frame) =>
    frame.toString("base64"),
  );

const hasAudio = (packets) =>
  packets.some(({ payload }) => pcmKey(payload) !== SILENCE_KEY);

/** Binds SIP, RTP, UA and PBX records to one call, or throws. */
function bindCall(call, caller, peer) {
  requireValue(
    call.callId === caller.call_id && call.callId === peer.sipCallId,
    "sip_call_id_mismatch",
  );
  const tracks = { caller: [], callee: [] };
  for (const packet of call.packets) tracks[packet.direction].push(packet);
  const read = peer.statistics.find(
    ({ beforeUs, afterUs }) =>
      beforeUs > caller.stopped_us &&
      call.packets.every(
        ({ atUs }) =>
          atUs < beforeUs - READ_GUARD_US || atUs > afterUs + READ_GUARD_US,
      ),
  );
  requireValue(read, "no_counter_read_between_packets");
  for (const [direction, key] of [
    ["caller", "remote_ssrc"],
    ["callee", "local_ssrc"],
  ]) {
    requireValue(
      tracks[direction].every(({ ssrc }) => ssrc === read[key]),
      `pbx_ssrc_mismatch:${direction}`,
    );
  }
  return { tracks, read };
}

/** How many sequence numbers are missing between the first and last packet. */
function countGaps(packets) {
  if (packets.length === 0) return 0;
  const first = packets[0].sequenceNumber;
  const offsets = packets.map(
    // Signed, so that a wrap and a late packet both keep their place.
    ({ sequenceNumber }) => ((sequenceNumber - first) << 16) >> 16,
  );
  const span = Math.max(...offsets) - Math.min(...offsets) + 1;
  return span - new Set(offsets).size;
}

/** Compares each side's own counters with the capture. */
function compareCounters({ tracks, read }, caller) {
  const {
    before_us: beforeUs,
    after_us: afterUs,
    sent,
    received,
  } = caller.counters;
  const returned = (untilUs) =>
    tracks.callee.filter(({ atUs }) => atUs <= untilUs);
  // The PBX goes on sending after its counters are read.
  const calleeAtRead = returned(read.beforeUs);
  const captured = {
    caller: tracks.caller.length,
    callee: calleeAtRead.length,
  };
  requireValue(
    read.rxcount === captured.caller,
    "pbx_receive_counter_mismatch",
  );
  return {
    captured,
    sentButNotCaptured: {
      caller: sent.packets - captured.caller,
      callee: read.txcount - captured.callee,
    },
    gapsInCaptured: {
      caller: countGaps(tracks.caller),
      callee: countGaps(calleeAtRead),
    },
    pbx: read,
    ua: { sent, received },
    uaReceivedEveryCapturedPacket:
      received.packets >= returned(beforeUs - UA_READ_GUARD_US).length &&
      received.packets <= returned(afterUs + READ_GUARD_US).length,
  };
}

/** Names the playback frame behind every captured return packet. */
function attributeReturn(packets, peer, callIdHash, id) {
  const source = new Map();
  for (const { id: playbackId, generation, frames } of peer.playbacks) {
    const attribution = {
      callIdHash,
      playbackIdHash: id("playback", playbackId),
      playbackGeneration: generation,
    };
    playbackFrames(playbackId, frames).forEach((frame, index) =>
      source.set(pcmKey(frame), { attribution, index }),
    );
  }
  const continuous = peer.bridge.technology === "softmix";
  return packets.map((packet) => {
    const key = pcmKey(packet.payload);
    const frame = source.get(key);
    if (frame) return { ...packet, ...frame };
    // Only a mixing bridge sends silence of its own.
    const silence = continuous && key === SILENCE_KEY;
    return {
      ...packet,
      attribution: silence ? { callIdHash, bridgeSilence: true } : null,
    };
  });
}

/**
 * Finds the playback in what the UA played, by sample. The UA's receiver delays
 * its output by part of a frame, so frame borders do not line up.
 */
function hearPlayback(uaReceivedWav, playbacks) {
  const heard = readWav(uaReceivedWav);
  const explained = Buffer.from(heard);
  let position = 0;
  let frames = 0;
  for (const { id, frames: count } of playbacks) {
    for (const frame of playbackFrames(id, count)) {
      const pcm = Buffer.from(pcmKey(frame), "base64");
      const at = heard.indexOf(pcm, position);
      if (at < 0 || at % 2) continue;
      frames += 1;
      position = at + pcm.length;
      explained.fill(0, at, position);
    }
  }
  const audible = (pcm) =>
    chunks(pcm, 2).filter((sample) => sample.readInt16LE() !== 0).length;
  return {
    frames,
    audibleSamples: audible(heard),
    otherAudibleSamples: audible(explained),
  };
}

/** Did the PBX really speak, and did the UA really hear it? */
function judgeReturn(callee, peer, caller, uaReceivedWav) {
  const ua = hearPlayback(uaReceivedWav, peer.playbacks);
  const result = {
    markedFrames: peer.playbacks.reduce(
      (total, { marks }) =>
        total + Math.max(0, ...marks.map(({ lastFrame }) => lastFrame + 1)),
      0,
    ),
    pbxPlaybackPackets: callee.filter(({ index }) => index !== undefined)
      .length,
    uaReceivedPackets: caller.counters.received.packets,
    uaPlaybackFrames: ua.frames,
    uaAudibleSamples: ua.audibleSamples,
    uaOtherAudibleSamples: ua.otherAudibleSamples,
  };
  const upstreamSpoke =
    result.markedFrames >= MIN_HEARD_FRAMES &&
    result.pbxPlaybackPackets >= MIN_HEARD_FRAMES;
  let verdict = "inconsistent";
  if (upstreamSpoke && ua.frames >= MIN_HEARD_FRAMES) {
    verdict = "heard";
  } else if (
    upstreamSpoke &&
    result.uaReceivedPackets === 0 &&
    ua.audibleSamples === 0
  ) {
    verdict = "no_return";
  } else if (
    result.markedFrames === 0 &&
    ua.audibleSamples === 0 &&
    !hasAudio(callee)
  ) {
    // Nothing was said, so the missing audio shows nothing about the path.
    verdict = "upstream_silent";
  }
  return { verdict, ...result };
}

/** Everything the worker side heard must have come in on the UA's RTP. */
function judgeCallerSource(ingress, callerPackets) {
  const captured = callerPackets.map(({ payload }) => pcmKey(payload));
  let next = 0;
  let matched = 0;
  let foreign = 0;
  for (const frame of chunks(ingress, FRAME_BYTES)) {
    const key = pcmKey(frame);
    if (key === SILENCE_KEY) continue;
    const found = captured.indexOf(key, next);
    if (found < 0) {
      foreign += 1;
    } else {
      matched += 1;
      next = found + 1;
    }
  }
  return {
    verdict: matched > 0 && foreign === 0 ? "ua_rtp" : "not_ua_rtp",
    matchedFrames: matched,
    foreignFrames: foreign,
  };
}

/**
 * Compares the UA's encoded RTP with the PCM it was given, frame by frame, and
 * labels every packet with its step in the script.
 */
function compareInjection(packets, caller, wavs) {
  const queues = new Map(
    Object.entries(wavs).map(([label, wav]) => [label, wavKeys(wav)]),
  );
  const sent = caller.sent.map(([atUs, label]) => ({
    atUs,
    label,
    key: queues.get(label)?.shift() ?? SILENCE_KEY,
  }));
  requireValue(
    [...queues.values()].every((queue) => queue.length === 0),
    "injection_incomplete",
  );
  const sequences = unwrapSequenceNumbers(packets);
  const first = Math.min(...sequences);
  const compare = (offset) =>
    packets.map((packet, index) => ({
      packet,
      frame: sent[sequences[index] - first + offset],
    }));
  // The UA may send a packet before the script is connected, or lose the first
  // one to an impairment. After that the order cannot shift.
  const pairs = [0, -1, 1, -2, 2]
    .map(compare)
    .find((candidate) =>
      candidate.every(
        ({ packet, frame }) =>
          pcmKey(packet.payload) === (frame?.key ?? SILENCE_KEY),
      ),
    );
  requireValue(pairs, "injected_audio_mismatch");
  const matched = pairs.filter(({ frame }) => frame);
  const spoken = matched.filter(({ frame }) => queues.has(frame.label));
  return {
    packets: pairs.map(({ packet, frame }) => ({
      ...packet,
      label: frame?.label,
    })),
    injection: {
      comparedFrames: matched.length,
      speechFrames: spoken.length,
      // Silence alone cannot show which packet carries which frame.
      pathDelayUs: median(
        spoken.map(({ packet, frame }) => packet.atUs - frame.atUs),
      ),
    },
  };
}

function returnDelayUs(callee, peer) {
  const delays = [];
  for (const { generation, marks } of peer.playbacks) {
    for (const { lastFrame, atUs } of marks) {
      const packet = callee.find(
        ({ attribution, index }) =>
          attribution?.playbackGeneration === generation && index === lastFrame,
      );
      if (packet) delays.push(packet.atUs - atUs);
    }
  }
  return median(delays);
}

/** Adds the worker's own speech assessment to every caller packet. */
function assessCaller(packets) {
  const gate = createSpeechGate();
  let playback;
  let speaking = false;
  let interrupted = false;
  return packets.map((packet) => {
    if (packet.direction === "caller") {
      const speech = gate.assess(packet.payload);
      const active = speech.speechCandidate && !speech.likelyEcho;
      const onset = active && !speaking;
      speaking = active;
      if (playback && !interrupted && onset) {
        interrupted = true;
        gate.startPlayback();
      }
      return { ...packet, speech };
    }
    const { playbackIdHash } = packet.attribution ?? {};
    if (playbackIdHash && playbackIdHash !== playback) {
      playback = playbackIdHash;
      interrupted = false;
      gate.startPlayback();
    }
    if (playbackIdHash && !interrupted) gate.recordSent(packet.payload);
    return packet;
  });
}

/**
 * Measures the old playback's cutoff. The meter takes whole milliseconds, so
 * every arrival is rounded down to one 1 ms clock. The verdict must also hold
 * for the unrounded capture times.
 */
function judgeCutoff(packets, selector) {
  const measured = measureInterruptCutoff(packets, selector);
  if (measured.verdict === "blocked") return measured;
  const onset = packets.find(
    ({ direction, speech, arrivalMs }) =>
      direction === "caller" &&
      arrivalMs === measured.bargeInStartMs &&
      speech.speechCandidate &&
      !speech.likelyEcho,
  );
  // The noise before it must not have passed for the interruption.
  requireValue(onset.label === "interrupt", "onset_outside_interruption");
  const lastOld = packets.findLast(
    ({ attribution }) =>
      attribution?.playbackIdHash === selector.oldPlaybackIdHash,
  );
  const exactUs =
    lastOld.atUs + PCMU_TRACK_PROFILE.packetizationMs * 1000 - onset.atUs;
  requireValue(
    exactUs <= CUTOFF_DEADLINE_MS * 1000 === (measured.verdict === "pass"),
    "cutoff_verdict_depends_on_rounding",
  );
  return { ...measured, exactUs };
}

const describeTrack = ({ analysis, reconstruction, description }) => ({
  ...analysis,
  pausedSampleCount: reconstruction.pausedSampleCount,
  ...description,
});

/**
 * Builds the existing evidence record from this call. Only a bridge that sends
 * without pauses fits that contract.
 */
function buildEvidence({
  runKey,
  call,
  peer,
  packets,
  read,
  uaCounters,
  inputs,
  selector,
}) {
  const id = createCorrelationHasher(runKey);
  const runNamespaceHash = id("namespace", call.callId);
  const callIdHash = id("call", call.callId);
  const channelIdHash = id("channel", peer.channelId);
  const externalMediaIdHash = id("channel", peer.externalMediaId);
  const originMs = Math.floor(call.inviteUs / 1000);
  const ms = (us) => Math.floor(us / 1000) - originMs;
  const ref = (value) =>
    artifactRef(
      digestBytes(Buffer.isBuffer(value) ? value : manifestBytes(value)),
    );
  const sip = {
    callIdHash,
    source: "sip_ua",
    inviteMs: 0,
    answeredMs: ms(call.answeredUs),
    answerStatus: 200,
    endedMs: ms(call.byeUs),
    hangupCause: 16,
  };
  sip.trace = ref(sip);
  const ari = {
    callIdHash,
    channelIdHash,
    bridgeIdHash: id("bridge", peer.bridgeId),
    externalMediaIdHash,
    source: "asterisk_ari",
    channelStartedMs: peer.ari.channelStarted - originMs,
    bridgeJoinedMs: peer.ari.bridgeJoined - originMs,
    externalMediaStartedMs: peer.ari.externalMediaStarted - originMs,
    channelEndedMs: peer.ari.channelEnded - originMs,
  };
  ari.timeline = ref(ari);

  // The PBX counters describe the call up to the read, so the evidence does.
  const until = packets
    .filter(({ atUs }) => atUs < read.beforeUs)
    .map((packet) => ({ ...packet, arrivalMs: ms(packet.atUs) }));
  const { tracks } = analyzeBidirectionalCall(until);
  // Packets, loss and SSRC come from the PBX and the UA. Each of them smooths
  // its jitter over other clock readings, so the record takes the capture's own
  // value. Asterisk updates rxploss only with RTCP, too late for this record.
  const { sent, received } = uaCounters;
  const counters = (packetCount, lostPackets, ssrc, { analysis }) => ({
    packets: packetCount,
    payloadBytes: packetCount * FRAME_BYTES,
    lostPackets,
    jitterUs: Math.round(analysis.jitterMs * 1000),
    ssrcHash: id("ssrc", String(ssrc)),
  });
  const rtp = {
    runNamespaceHash,
    callIdHash,
    channelIdHash,
    externalMediaIdHash,
    trace: ref({ packets: until.length, sip: sip.trace.sha256 }),
    uaToPbx: counters(
      read.rxcount,
      sent.packets - read.rxcount,
      read.remote_ssrc,
      tracks.caller,
    ),
    pbxToUa: counters(
      read.txcount,
      received.lost,
      read.local_ssrc,
      tracks.callee,
    ),
  };
  const track = (role, direction, source, measured) => {
    const { analysis, wavBytes } = tracks[direction];
    const first = until.find((packet) => packet.direction === direction);
    const captureStartedMs = first.arrivalMs;
    const wav = ref(wavBytes);
    const timestampAt = (sequence) =>
      (first.timestamp + (sequence - first.sequenceNumber) * FRAME_BYTES) >>> 0;
    const trace = ref({
      runNamespaceHash,
      callIdHash,
      channelIdHash,
      externalMediaIdHash,
      rtpTraceSha256: rtp.trace.sha256,
      source,
      captureStartedMs,
      ...measured,
      firstSequence: analysis.minSequence & 0xffff,
      lastSequence: analysis.maxSequence & 0xffff,
      firstTimestamp: timestampAt(analysis.minSequence),
      lastTimestamp: timestampAt(analysis.maxSequence),
      wavSha256: wav.sha256,
    });
    return {
      [role]: { source, wav, trace },
      [`${role}CaptureStartedMs`]: captureStartedMs,
    };
  };
  const answer = until.filter(
    ({ attribution }) =>
      attribution?.playbackIdHash === selector.newPlaybackIdHash,
  );
  const callee = until.filter(({ direction }) => direction === "callee");
  const assistant = track("assistant", "callee", "pbx_to_ua_rtp", rtp.pbxToUa);
  const answerFrame = callee.indexOf(answer[0]);
  const answerPcm = Buffer.from(
    decodeWavPcm16(tracks.callee.wavBytes).pcm16Bytes,
  ).subarray(
    answerFrame * PCM_FRAME_BYTES,
    (answerFrame + answer.length) * PCM_FRAME_BYTES,
  );
  // Every frame of the answer is, by sample, what the peer played. The worker's
  // echo check must not take any of it for the caller coming back.
  const echo = createSpeechGate();
  for (const { direction, payload } of until) {
    if (direction === "caller") echo.recordSent(payload);
  }
  requireValue(
    answer.every(({ payload }) => !echo.assess(payload).likelyEcho),
    "answer_resembles_caller",
  );
  const firstCapturedMs =
    assistant.assistantCaptureStartedMs +
    answerFrame * PCMU_TRACK_PROFILE.packetizationMs;
  const assistantOutput = {
    providerSessionIdHash: id("provider", peer.externalMediaId),
    responseIdHash: selector.newPlaybackIdHash,
    firstCapturedMs,
    captureEndedMs:
      firstCapturedMs + answer.length * PCMU_TRACK_PROFILE.packetizationMs,
    pcmSha256: digestBytes(answerPcm),
    echoAssessment: "checked_non_echo",
  };
  assistantOutput.trace = ref(assistantOutput);
  const firstAudible = callee.find(({ index }) => index !== undefined);
  const lastSpeech = until.findLast(({ speech }) => speech?.speechCandidate);
  return buildTrackEvidence({
    runKey,
    runNamespaceHash,
    correlation: { callIdHash, channelIdHash },
    sip,
    ari,
    rtp,
    packets: until.map((packet) => ({
      ...packet,
      channelIdHash,
      source: packet.direction === "caller" ? "ua_to_pbx_rtp" : "pbx_to_ua_rtp",
    })),
    media: {
      callIdHash,
      inputs: inputs.map(({ wav, ulaw, provenance }) => ({
        source: "synthetic_tts",
        wav: ref(wav),
        transcoded: ref(ulaw),
        provenance: ref(provenance),
        encoding: "PCMU_8000_MONO_20MS",
        transcodeProfileSha256: digestBytes(
          manifestBytes(provenance.transcoded),
        ),
      })),
      ...track("caller", "caller", "ua_to_pbx_rtp", rtp.uaToPbx),
      ...assistant,
      firstAssistantAudioMs: firstAudible.arrivalMs - sip.answeredMs,
      turnLatenciesMs: [answer[0].arrivalMs - lastSpeech.arrivalMs],
      assistantOutput,
    },
    interruptSelector: selector,
  });
}

/**
 * Judges one call. `verdicts` answers whose voice the PBX heard, whether the UA
 * heard the PBX, and whether the old playback stopped. The caller compares them
 * with what the scenario must produce. Contradicting records throw instead.
 */
export function evaluateRun({
  pcap,
  caller,
  uaReceivedWav,
  peer,
  wavs,
  inputs,
  evidence = false,
  runKey,
}) {
  const id = createCorrelationHasher(runKey);
  const call = readCall(pcap);
  const callIdHash = id("call", call.callId);
  const bound = bindCall(call, caller, peer);
  const counters = compareCounters(bound, caller);
  const { packets: labelled, injection } = compareInjection(
    bound.tracks.caller,
    caller,
    wavs,
  );
  const callee = attributeReturn(bound.tracks.callee, peer, callIdHash, id);
  const returnAudio = judgeReturn(callee, peer, caller, uaReceivedWav);
  requireValue(
    returnAudio.verdict !== "heard" || counters.uaReceivedEveryCapturedPacket,
    "ua_receive_counter_mismatch",
  );
  const callerSource = judgeCallerSource(peer.ingress, bound.tracks.caller);

  const firstPacketUs = call.packets[0]?.atUs ?? call.answeredUs;
  const originMs = Math.floor(Math.min(call.answeredUs, firstPacketUs) / 1000);
  const annotated = new Map([
    ...bound.tracks.caller.map((packet, index) => [packet, labelled[index]]),
    ...bound.tracks.callee.map((packet, index) => [packet, callee[index]]),
  ]);
  const merged = call.packets.map((packet) => ({
    ...annotated.get(packet),
    callIdHash,
  }));
  let tracks = null;
  let wavBytes = null;
  // The analyzer refuses a call with a silent side.
  if ([bound.tracks.caller, callee].every(hasAudio)) {
    const analyzed = analyzeBidirectionalCall(
      merged.map((packet) => ({
        ...packet,
        arrivalMs: packet.atUs / 1000 - originMs,
      })),
    ).tracks;
    tracks = {
      caller: describeTrack(analyzed.caller),
      callee: describeTrack(analyzed.callee),
    };
    wavBytes = {
      caller: analyzed.caller.wavBytes,
      callee: analyzed.callee.wavBytes,
    };
  }

  // A cutoff means nothing unless this UA interrupted and heard the playback.
  let cutoff = null;
  let record = null;
  if (returnAudio.verdict === "heard" && callerSource.verdict === "ua_rtp") {
    const [old, answer] = peer.playbacks;
    const selector = {
      callIdHash,
      oldPlaybackIdHash: id("playback", old.id),
      oldPlaybackGeneration: old.generation,
      newPlaybackIdHash: id("playback", answer.id),
      newPlaybackGeneration: answer.generation,
      cutoffDeadlineMs: CUTOFF_DEADLINE_MS,
    };
    const packets = assessCaller(merged).map((packet) => ({
      ...packet,
      arrivalMs: Math.floor(packet.atUs / 1000) - originMs,
    }));
    cutoff = judgeCutoff(packets, selector);
    if (evidence) {
      record = buildEvidence({
        runKey,
        call,
        peer,
        packets,
        read: bound.read,
        uaCounters: caller.counters,
        inputs,
        selector,
      });
    }
  }
  return {
    verdicts: {
      callerSource: callerSource.verdict,
      returnAudio: returnAudio.verdict,
      cutoff: cutoff?.verdict ?? null,
      reasons: cutoff?.reasons ?? [],
    },
    callIdHash,
    bridge: peer.bridge,
    packetsAfterBye: call.afterBye,
    counters,
    injection,
    returnDelayUs: returnDelayUs(callee, peer),
    callerSource,
    returnAudio,
    interruptions: peer.onsets.length,
    bargeInDecisionUs: peer.onsets.map(
      ({ atUs, decidedUs }) => decidedUs - atUs,
    ),
    tracks,
    cutoff,
    evidence: record,
    wavBytes,
  };
}
