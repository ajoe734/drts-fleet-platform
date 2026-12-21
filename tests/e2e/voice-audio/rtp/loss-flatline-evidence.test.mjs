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

function withLoss(role, code, change = () => {}) {
  const input = fixture();
  const { packets, media, rtp } = input;
  const caller = role === "caller";
  if (!caller) {
    // Keep the original caller. Delay the last return frame by one packet
    // interval, preserving jitter, and retry sequence 0 before the gap.
    Object.assign(packets[6], {
      sequenceNumber: 2,
      timestamp: 400,
      arrivalMs: 182,
    });
    packets.splice(6, 0, {
      ...packets[5],
      payload: Buffer.alloc(160),
      arrivalMs: 141,
    });
    rtp.pbxToUa.lostPackets = 1;
  }
  const frames = packets.filter(
    (p) => p.direction === (caller ? "caller" : "callee"),
  );
  for (const frame of frames) frame.payload.fill(code);
  // The caller's pre-wrap frame arrives second. Both tracks retry 0 and lose 1.
  const first = frames[caller ? 1 : 0];
  const zero = frames[caller ? 0 : 1];
  const last = frames[3];
  change({ first, zero, retry: frames[2], last });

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
      firstSequence: first.sequenceNumber,
      lastSequence: last.sequenceNumber,
      firstTimestamp: first.timestamp,
      lastTimestamp: last.timestamp,
      wavSha256: refs.wav.sha256,
    }),
  );
  if (!caller) {
    const { pcm16Bytes } = decodeWavPcm16(wav);
    media.assistantOutput.pcmSha256 = digestBytes(pcm16Bytes.subarray(0, 320));
  }
  return input;
}

for (const role of ["caller", "assistant"]) {
  const error = { path: `media.${role}.wav`, code: `silent_${role}_wav` };

  test(`${role} rejects nonzero DC despite a zero-filled gap`, () => {
    const input = withLoss(role, 0x30);
    if (role === "caller") {
      // Pin the accepted #4257 counterexample, including the original retry.
      assert.deepEqual(
        input.packets.map((p) => [p.sequenceNumber, p.arrivalMs]),
        [
          [0, 40],
          [65535, 44],
          [0, 46],
          [2, 100],
          [65535, 120],
          [0, 140],
          [1, 162],
        ],
      );
      assert.equal(
        input.media.caller.wav.sha256,
        "df7a5384dd145c941b1d29ff53d74d8dec390190698a153296b342f928e672f9",
      );
      assert.equal(
        input.media.caller.trace.sha256,
        "69af527ae6856b82936e0f033bab81f51a85f90439aecba16d006225ca4eb2c9",
      );
    }
    assert.throws(() => buildTrackEvidence(input), error);
  });

  test(`${role} rejects variation confined to the retry`, () => {
    const input = withLoss(role, 0xfe, ({ retry }) => retry.payload.fill(0xfd));
    assert.throws(() => buildTrackEvidence(input), error);
  });

  test(`${role} accepts a range of 8 reached after loss and keeps the full WAV`, () => {
    const input = withLoss(role, 0xfe, ({ last }) => last.payload.fill(0xfd));
    const track = buildTrackEvidence(input)[role];
    // Four 20 ms PCM frames at levels 8, 8, 0 (loss), 16.
    assert.equal(
      track.wav.sha256,
      "3fb630c60691b102504d74b1e3f1e7e225709877506bbb8b2b5d99085c0f0b7e",
    );
    assert.deepEqual(track.trace, input.media[role].trace);
    assert.equal(track.packets, 3);
    assert.equal(track.payloadBytes, 480);
    assert.equal(track.lostPackets, 1);
    assert.equal(track.durationMs, 80);
    assert.equal(track.silencePpm, 250000);
    assert.equal(track.clippedSamples, 0);
  });

  test(`${role} counts a received silent frame even when the retry is audible`, () => {
    const input = withLoss(role, 0xfe, ({ zero }) => zero.payload.fill(0xff));
    assert.equal(buildTrackEvidence(input)[role].silencePpm, 500000);
  });

  test(`${role} includes a single received zero before sequence wrap`, () => {
    const input = withLoss(role, 0xfe, ({ first }) => {
      first.payload[159] = 0x7f;
    });
    assert.equal(buildTrackEvidence(input)[role].silencePpm, 251563);
  });
}
