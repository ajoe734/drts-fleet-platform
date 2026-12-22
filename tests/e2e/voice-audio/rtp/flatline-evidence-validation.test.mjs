import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  manifestSha256,
} from "../evidence/format.mjs";
import { decodeWavPcm16 } from "../sip-to-llm-sim/audio-synth.mjs";
import { fixture } from "./capture-window-validation.test.mjs";
import { buildTrackWav, reconstructTrackPcm } from "./track-analysis.mjs";
import { buildTrackEvidence } from "./track-evidence.mjs";

function withWaveform(role, pattern, lastPattern = pattern) {
  const input = fixture();
  const { packets, media, rtp } = input;
  const caller = role === "caller";
  if (caller) {
    // The original gap would insert zeros and give a DC signal a nonzero range.
    const contiguous = [0, 1, 2].map((i) => ({
      ...packets[0],
      sequenceNumber: i,
      timestamp: i * 160,
      arrivalMs: 40 + i * 20,
    }));
    packets.splice(0, 4, ...contiguous);
    rtp.uaToPbx.lostPackets = 0;
    rtp.uaToPbx.jitterUs = 0;
  }
  const direction = caller ? "caller" : "callee";
  const frames = packets.filter((p) => p.direction === direction);
  for (const frame of frames) {
    const codes = frame === frames.at(-1) ? lastPattern : pattern;
    frame.payload = Buffer.alloc(160, Buffer.from(codes));
  }

  // Rebind only the changed track. The capture counters and other leg stay pinned.
  const wav = buildTrackWav(reconstructTrackPcm(frames));
  const refs = media[role];
  refs.wav = artifactRef(digestBytes(wav));
  refs.trace = artifactRef(
    manifestSha256({
      runNamespaceHash: rtp.runNamespaceHash,
      callIdHash: rtp.callIdHash,
      channelIdHash: rtp.channelIdHash,
      externalMediaIdHash: rtp.externalMediaIdHash,
      rtpTraceSha256: rtp.trace.sha256,
      source: refs.source,
      captureStartedMs: media[`${role}CaptureStartedMs`],
      ...(caller ? rtp.uaToPbx : rtp.pbxToUa),
      firstSequence: frames[0].sequenceNumber,
      lastSequence: frames.at(-1).sequenceNumber,
      firstTimestamp: frames[0].timestamp,
      lastTimestamp: frames.at(-1).timestamp,
      wavSha256: refs.wav.sha256,
    }),
  );
  if (!caller) {
    const { pcm16Bytes } = decodeWavPcm16(wav);
    // The provider segment is the first 20 ms of the assistant track.
    media.assistantOutput.pcmSha256 = digestBytes(pcm16Bytes.subarray(0, 320));
  }
  return input;
}

for (const role of ["caller", "assistant"]) {
  test(`${role} rejects nonzero DC with matching WAV, trace and segment`, () => {
    const input = withWaveform(role, [0x30]);
    assert.throws(() => buildTrackEvidence(input), {
      path: `media.${role}.wav`,
      code: `silent_${role}_wav`,
    });
  });

  test(`${role} keeps both mu-law zero codes silent`, () => {
    const input = withWaveform(role, [0xff, 0x7f]);
    assert.throws(() => buildTrackEvidence(input), {
      message: `empty_echo:${role === "caller" ? "caller" : "callee"}`,
    });
  });

  test(`${role} accepts a PCM range of 8 reached only in the last frame`, () => {
    // Each frame is constant. The decoded level rises from 8 to 16.
    const input = withWaveform(role, [0xfe], [0xfd]);
    const track = buildTrackEvidence(input)[role];
    assert.deepEqual(track.wav, input.media[role].wav);
    assert.equal(track.silencePpm, 0);
    assert.equal(track.clippedSamples, 0);
    assert.equal(track.lostPackets, 0);
  });

  test(`${role} retains the alternating waveform's original media digest`, () => {
    const input = withWaveform(role, [0x30, 0xb0]);
    assert.equal(
      manifestSha256(buildTrackEvidence(input)),
      role === "caller"
        ? "4f00cb4f6ba9d898d358723f40fc0b894168537dc1ea8740511180d7b4204e6a"
        : "dd6f7c0a75b4d5251f40d0bda295e82f461dfeb87228856897f54b20c6a9f7f1",
    );
  });
}

test("the original seven packets retain their media digest and counters", () => {
  const media = buildTrackEvidence(fixture());
  assert.equal(
    manifestSha256(media),
    "6088e27c89a0303acd602fed49db6ea8b37fc5775cc066cc3d4f57f3b7771bf2",
  );
  for (const track of [media.caller, media.assistant]) {
    assert.equal(track.packets, 3);
    assert.equal(track.payloadBytes, 480);
  }
  assert.equal(media.caller.lostPackets, 1);
  assert.equal(media.assistant.lostPackets, 0);
});
