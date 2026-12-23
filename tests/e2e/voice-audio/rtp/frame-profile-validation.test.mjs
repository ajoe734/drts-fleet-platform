import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { measureInterruptCutoff } from "./interrupt-cutoff.mjs";
import { measurePlaybackCutoff } from "./playback-cutoff.mjs";
import {
  PCMU_SILENCE_BYTE,
  PCMU_TRACK_PROFILE,
  analyzeBidirectionalCall,
  analyzeTrackPackets,
  buildTrackWav,
  describeTrackWav,
  reconstructTrackPcm,
  validateTrackProfile,
} from "./track-analysis.mjs";

const MODULE_URL = new URL("./track-analysis.mjs", import.meta.url).href;
const SILENCE_FRAME = new Uint8Array(160).fill(PCMU_SILENCE_BYTE);
const BASELINE_SILENCE_WAV = buildTrackWav({ ulawBytes: SILENCE_FRAME });
const SILENCE_PCM_SHA256 =
  "7b6436b0c98f62380866d9432c2af0ee08ce16a171bda6951aecd95ee1307d61";
const CALLER_WAV_SHA256 =
  "e24d6f39c6fba055913a24c5ef84215fb87844315beaaef5c402345cace68808";
const CALLER_PCM_SHA256 =
  "bbfe4ba4b10762a6205dcd596274cfddad8ae49a4d20a0e6dc4d89366ebf4eb3";

const invalidCount = { message: "invalid_payload_sample_count" };
const inconsistent = { message: "inconsistent_packetization_profile" };
const unsupportedOverride = { message: "unsupported_profile_override" };

function idHash(label) {
  return Buffer.from(label, "utf8")
    .toString("hex")
    .padEnd(64, "0")
    .slice(0, 64);
}

const CALL_ID = idHash("call-frame-profile");
const OLD_PLAYBACK_ID = idHash("pb-old");
const NEW_PLAYBACK_ID = idHash("pb-new");
const CUTOFF_SELECTOR = Object.freeze({
  callIdHash: CALL_ID,
  oldPlaybackGeneration: 1,
  oldPlaybackIdHash: OLD_PLAYBACK_ID,
  newPlaybackGeneration: 2,
  newPlaybackIdHash: NEW_PLAYBACK_ID,
});

function cutoffCapture() {
  return [
    {
      direction: "caller",
      ssrc: 1111,
      callIdHash: CALL_ID,
      payloadType: 0,
      sequenceNumber: 2000,
      timestamp: 900000,
      arrivalMs: 0,
      payload: new Uint8Array(160).fill(0x3c),
      attribution: null,
      speech: {
        speechCandidate: true,
        likelyEcho: false,
        echoChecked: true,
      },
    },
    {
      direction: "callee",
      ssrc: 2222,
      callIdHash: CALL_ID,
      payloadType: 0,
      sequenceNumber: 1000,
      timestamp: 500000,
      arrivalMs: 0,
      payload: new Uint8Array(160).fill(0x3c),
      attribution: {
        callIdHash: CALL_ID,
        playbackIdHash: OLD_PLAYBACK_ID,
        playbackGeneration: 1,
      },
    },
    {
      direction: "callee",
      ssrc: 2222,
      callIdHash: CALL_ID,
      payloadType: 0,
      sequenceNumber: 1001,
      timestamp: 500160,
      arrivalMs: 20,
      payload: new Uint8Array(160).fill(0x3c),
      attribution: {
        callIdHash: CALL_ID,
        playbackIdHash: NEW_PLAYBACK_ID,
        playbackGeneration: 2,
      },
    },
  ];
}

function capture() {
  return [
    {
      direction: "caller",
      ssrc: 1,
      payloadType: 0,
      sequenceNumber: 1,
      timestamp: 1,
      arrivalMs: 0,
      payload: new Uint8Array(160).fill(42),
    },
    {
      direction: "callee",
      ssrc: 2,
      payloadType: 0,
      sequenceNumber: 1,
      timestamp: 1,
      arrivalMs: 1,
      payload: Buffer.alloc(160, 60),
    },
  ];
}

function runIsolatedDescribeWav(profileExpr) {
  const script = `
    const [moduleUrl, expr] = process.argv.slice(1);
    const mod = await import(moduleUrl);
    const profile = Function("return (" + expr + ")")();
    const wav = mod.buildTrackWav({ ulawBytes: new Uint8Array(160).fill(0xff) });
    try {
      mod.describeTrackWav(wav, { profile });
      console.log("RETURNED");
      process.exit(2);
    } catch (error) {
      console.log("THREW:" + (error instanceof Error ? error.message : String(error)));
    }
  `;
  return spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, MODULE_URL, profileExpr],
    {
      timeout: 2000,
      killSignal: "SIGKILL",
      encoding: "utf8",
    },
  );
}

test("fixed 160-byte 0xff control accepts default and explicit 20ms/160-sample profile", () => {
  const explicit = { profile: { packetizationMs: 20, samplesPerPacket: 160 } };
  const wavDefault = buildTrackWav({ ulawBytes: SILENCE_FRAME });
  const wavExplicit = buildTrackWav({ ulawBytes: SILENCE_FRAME }, explicit);
  assert.equal(wavDefault.byteLength, 364);
  assert.equal(wavExplicit.byteLength, 364);
  assert.deepEqual(wavExplicit, wavDefault);

  const expected = {
    sampleRateHz: 8000,
    channels: 1,
    durationMs: 20,
    totalFrameCount: 1,
    silentFrameCount: 1,
    clippedSampleCount: 0,
    sha256: SILENCE_PCM_SHA256,
  };
  assert.deepEqual(describeTrackWav(wavDefault), expected);
  assert.deepEqual(describeTrackWav(wavExplicit, explicit), expected);
});

test("default and explicit 20ms/160-sample profiles produce identical bidirectional WAV hashes and stats", () => {
  const packets = capture();
  const baseline = analyzeBidirectionalCall(packets);
  const explicitFraming = analyzeBidirectionalCall(packets, {
    profile: { packetizationMs: 20, samplesPerPacket: 160 },
  });
  const explicitFull = analyzeBidirectionalCall(packets, {
    profile: { ...PCMU_TRACK_PROFILE },
  });

  assert.deepEqual(explicitFraming, baseline);
  assert.deepEqual(explicitFull, baseline);

  assert.equal(baseline.tracks.caller.description.sha256, CALLER_PCM_SHA256);
  assert.equal(
    createHash("sha256").update(baseline.tracks.caller.wavBytes).digest("hex"),
    CALLER_WAV_SHA256,
  );
  for (const [role, ssrc] of [
    ["caller", 1],
    ["callee", 2],
  ]) {
    assert.deepEqual(baseline.tracks[role].analysis, {
      ssrc,
      minSequence: 1,
      maxSequence: 1,
      expectedPacketCount: 1,
      receivedPacketCount: 1,
      duplicatePacketCount: 0,
      reorderedPacketCount: 0,
      lostPacketCount: 0,
      packetLossRate: 0,
      jitterMs: 0,
      senderPauses: [],
    });
    assert.deepEqual(baseline.tracks[role].reconstruction, {
      minSequence: 1,
      maxSequence: 1,
      totalFrameCount: 1,
      receivedFrameCount: 1,
      filledFrameCount: 0,
      pausedSampleCount: 0,
    });
  }
});

test("ratio-matching non-contract framing is rejected across all profile consumers", () => {
  const packets = capture();
  const singleTrack = [packets[0]];

  for (const override of [
    { packetizationMs: 10, samplesPerPacket: 80 },
    { packetizationMs: 40, samplesPerPacket: 320 },
    { packetizationMs: -20, samplesPerPacket: -160 },
    { packetizationMs: 5, samplesPerPacket: 40 },
    { packetizationMs: 0.125, samplesPerPacket: 1 },
    { packetizationMs: "20", samplesPerPacket: 160 },
    { packetizationMs: "10", samplesPerPacket: 80 },
    { packetizationMs: true, samplesPerPacket: 8 },
    { packetizationMs: Infinity, samplesPerPacket: Infinity },
    { packetizationMs: -Infinity, samplesPerPacket: -Infinity },
  ]) {
    const options = { profile: override };
    assert.throws(
      () => validateTrackProfile({ ...PCMU_TRACK_PROFILE, ...override }),
      unsupportedOverride,
    );
    assert.throws(
      () => analyzeTrackPackets(singleTrack, options),
      invalidCount,
    );
    assert.throws(
      () => reconstructTrackPcm(singleTrack, options),
      invalidCount,
    );
    assert.throws(
      () => analyzeBidirectionalCall(packets, options),
      invalidCount,
    );
    assert.throws(
      () => buildTrackWav({ ulawBytes: SILENCE_FRAME }, options),
      invalidCount,
    );
    assert.throws(
      () => describeTrackWav(BASELINE_SILENCE_WAV, options),
      invalidCount,
    );
  }

  // Zero-frame-length describeTrackWav is tested in timeout-isolated child processes below.
  for (const override of [
    { packetizationMs: 0, samplesPerPacket: 0 },
    { packetizationMs: -0, samplesPerPacket: -0 },
    { packetizationMs: null, samplesPerPacket: 0 },
    { packetizationMs: false, samplesPerPacket: 0 },
    { packetizationMs: "", samplesPerPacket: 0 },
  ]) {
    const options = { profile: override };
    assert.throws(
      () => validateTrackProfile({ ...PCMU_TRACK_PROFILE, ...override }),
      unsupportedOverride,
    );
    assert.throws(
      () => analyzeTrackPackets(singleTrack, options),
      invalidCount,
    );
    assert.throws(
      () => reconstructTrackPcm(singleTrack, options),
      invalidCount,
    );
    assert.throws(
      () => analyzeBidirectionalCall(packets, options),
      invalidCount,
    );
    assert.throws(
      () => buildTrackWav({ ulawBytes: SILENCE_FRAME }, options),
      invalidCount,
    );
  }
});

test("inconsistent, non-finite, and wrong-type framing is rejected across all profile consumers", () => {
  const packets = capture();
  const singleTrack = [packets[0]];

  for (const override of [
    { packetizationMs: 20, samplesPerPacket: 320 },
    { packetizationMs: 20, samplesPerPacket: 80 },
    { packetizationMs: 10, samplesPerPacket: 160 },
    { packetizationMs: 0, samplesPerPacket: 160 },
    { packetizationMs: -20, samplesPerPacket: 160 },
    { packetizationMs: 20, samplesPerPacket: -160 },
    { packetizationMs: NaN, samplesPerPacket: NaN },
    { packetizationMs: 20, samplesPerPacket: "160" },
    { packetizationMs: "20", samplesPerPacket: "160" },
    { packetizationMs: 20n, samplesPerPacket: 160 },
    { packetizationMs: 20, samplesPerPacket: 160n },
    { packetizationMs: undefined, samplesPerPacket: 160 },
    { packetizationMs: 20, samplesPerPacket: undefined },
    { packetizationMs: null, samplesPerPacket: 160 },
    { packetizationMs: true, samplesPerPacket: 160 },
    { packetizationMs: {}, samplesPerPacket: 160 },
    { packetizationMs: Object.create(null), samplesPerPacket: 160 },
  ]) {
    const options = { profile: override };
    assert.throws(
      () => validateTrackProfile({ ...PCMU_TRACK_PROFILE, ...override }),
      inconsistent,
    );
    assert.throws(
      () => analyzeTrackPackets(singleTrack, options),
      inconsistent,
    );
    assert.throws(
      () => reconstructTrackPcm(singleTrack, options),
      inconsistent,
    );
    assert.throws(
      () => analyzeBidirectionalCall(packets, options),
      inconsistent,
    );
    assert.throws(
      () => buildTrackWav({ ulawBytes: SILENCE_FRAME }, options),
      inconsistent,
    );
    assert.throws(
      () => describeTrackWav(BASELINE_SILENCE_WAV, options),
      inconsistent,
    );
  }

  // Zero-samplesPerPacket inconsistent case skips direct describeTrackWav here
  // and is covered in timeout-isolated child processes below.
  for (const override of [{ packetizationMs: 20, samplesPerPacket: 0 }]) {
    const options = { profile: override };
    assert.throws(
      () => validateTrackProfile({ ...PCMU_TRACK_PROFILE, ...override }),
      inconsistent,
    );
    assert.throws(
      () => analyzeTrackPackets(singleTrack, options),
      inconsistent,
    );
    assert.throws(
      () => reconstructTrackPcm(singleTrack, options),
      inconsistent,
    );
    assert.throws(
      () => analyzeBidirectionalCall(packets, options),
      inconsistent,
    );
    assert.throws(
      () => buildTrackWav({ ulawBytes: SILENCE_FRAME }, options),
      inconsistent,
    );
  }
});

test("describeTrackWav rejects 0/0 frame profile without hanging in a timeout-isolated child process", () => {
  const result = runIsolatedDescribeWav(
    "{ packetizationMs: 0, samplesPerPacket: 0 }",
  );
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), "THREW:invalid_payload_sample_count");
});

test("describeTrackWav rejects signed and coerced zero frame profiles without hanging", () => {
  for (const [label, expr, expected] of [
    [
      "-0/-0",
      "{ packetizationMs: -0, samplesPerPacket: -0 }",
      "THREW:invalid_payload_sample_count",
    ],
    [
      "20/0",
      "{ packetizationMs: 20, samplesPerPacket: 0 }",
      "THREW:inconsistent_packetization_profile",
    ],
    [
      "null/0",
      "{ packetizationMs: null, samplesPerPacket: 0 }",
      "THREW:invalid_payload_sample_count",
    ],
    [
      "false/0",
      "{ packetizationMs: false, samplesPerPacket: 0 }",
      "THREW:invalid_payload_sample_count",
    ],
    [
      '""/0',
      '{ packetizationMs: "", samplesPerPacket: 0 }',
      "THREW:invalid_payload_sample_count",
    ],
  ]) {
    const result = runIsolatedDescribeWav(expr);
    assert.equal(result.error, undefined, `${label}: ${result.error?.message}`);
    assert.equal(result.signal, null, `${label}: signal ${result.signal}`);
    assert.equal(result.status, 0, `${label}: status ${result.status}`);
    assert.equal(result.stdout.trim(), expected, label);
  }
});

test("validateTrackProfile reads framing fields once, describeTrackWav validates before parsing, and packet lengths stay enforced", () => {
  let packetizationReads = 0;
  let samplesReads = 0;
  const profile = {
    payloadType: 0,
    sampleRateHz: 8000,
    channels: 1,
    get packetizationMs() {
      packetizationReads += 1;
      return 20;
    },
    get samplesPerPacket() {
      samplesReads += 1;
      return 160;
    },
  };
  assert.equal(validateTrackProfile(profile), profile);
  assert.equal(packetizationReads, 1);
  assert.equal(samplesReads, 1);

  let rejectedPacketizationReads = 0;
  let rejectedSamplesReads = 0;
  const rejectedProfile = {
    payloadType: 0,
    sampleRateHz: 8000,
    channels: 1,
    get packetizationMs() {
      rejectedPacketizationReads += 1;
      return "20";
    },
    get samplesPerPacket() {
      rejectedSamplesReads += 1;
      return 160;
    },
  };
  assert.throws(
    () => validateTrackProfile(rejectedProfile),
    unsupportedOverride,
  );
  assert.equal(rejectedPacketizationReads, 1);
  assert.equal(rejectedSamplesReads, 1);

  assert.throws(
    () =>
      describeTrackWav(Buffer.from("not a wav"), {
        profile: { packetizationMs: 10, samplesPerPacket: 80 },
      }),
    invalidCount,
  );

  const explicit = { profile: { packetizationMs: 20, samplesPerPacket: 160 } };
  const [caller] = capture();
  assert.throws(
    () =>
      analyzeTrackPackets(
        [{ ...caller, payload: new Uint8Array(159) }],
        explicit,
      ),
    invalidCount,
  );
  assert.throws(
    () =>
      reconstructTrackPcm(
        [{ ...caller, payload: Buffer.alloc(161) }],
        explicit,
      ),
    invalidCount,
  );
});

test("measurePlaybackCutoff and measureInterruptCutoff preserve unsupported_profile_override for framing-only overrides alongside valid, ratio-mismatch, wrong-type, and PT cases", () => {
  const packets = cutoffCapture();
  const explicit = { packetizationMs: 20, samplesPerPacket: 160 };

  const playbackBaseline = measurePlaybackCutoff(packets, CUTOFF_SELECTOR);
  const playbackExplicit = measurePlaybackCutoff(packets, CUTOFF_SELECTOR, {
    profile: explicit,
  });
  assert.deepEqual(playbackExplicit, playbackBaseline);
  assert.equal(playbackBaseline.determinable, true);
  assert.equal(playbackBaseline.precisionMs, 20);
  assert.equal(playbackBaseline.bargeInCutoffMs, 20);
  assert.deepEqual(playbackBaseline.reasons, []);

  const interruptBaseline = measureInterruptCutoff(packets, {
    ...CUTOFF_SELECTOR,
    cutoffDeadlineMs: 20,
  });
  const interruptExplicit = measureInterruptCutoff(packets, {
    ...CUTOFF_SELECTOR,
    cutoffDeadlineMs: 20,
    profile: explicit,
  });
  assert.deepEqual(interruptExplicit, interruptBaseline);
  assert.equal(interruptBaseline.determinable, true);
  assert.equal(interruptBaseline.verdict, "pass");
  assert.equal(interruptBaseline.bargeInCutoffMs, 20);
  assert.deepEqual(interruptBaseline.reasons, []);

  // Early profile validation on empty packet arrays.
  for (const override of [
    { packetizationMs: 10, samplesPerPacket: 80 },
    { packetizationMs: "20", samplesPerPacket: 160 },
    { packetizationMs: "10", samplesPerPacket: 80 },
    { packetizationMs: null, samplesPerPacket: 0 },
    { packetizationMs: false, samplesPerPacket: 0 },
    { packetizationMs: "", samplesPerPacket: 0 },
    { packetizationMs: Infinity, samplesPerPacket: Infinity },
    { packetizationMs: -Infinity, samplesPerPacket: -Infinity },
  ]) {
    assert.throws(
      () => measurePlaybackCutoff([], {}, { profile: override }),
      unsupportedOverride,
    );
    assert.throws(
      () =>
        measureInterruptCutoff([], { cutoffDeadlineMs: 20, profile: override }),
      unsupportedOverride,
    );
  }

  // Ratio-matching framing-only overrides retain unsupported_profile_override.
  for (const override of [
    { packetizationMs: 10, samplesPerPacket: 80 },
    { packetizationMs: 40, samplesPerPacket: 320 },
    { packetizationMs: 0, samplesPerPacket: 0 },
    { packetizationMs: -0, samplesPerPacket: -0 },
    { packetizationMs: -20, samplesPerPacket: -160 },
    { packetizationMs: 5, samplesPerPacket: 40 },
    { packetizationMs: 0.125, samplesPerPacket: 1 },
    { packetizationMs: "20", samplesPerPacket: 160 },
    { packetizationMs: "10", samplesPerPacket: 80 },
    { packetizationMs: null, samplesPerPacket: 0 },
    { packetizationMs: false, samplesPerPacket: 0 },
    { packetizationMs: "", samplesPerPacket: 0 },
    { packetizationMs: true, samplesPerPacket: 8 },
    { packetizationMs: Infinity, samplesPerPacket: Infinity },
    { packetizationMs: -Infinity, samplesPerPacket: -Infinity },
  ]) {
    assert.throws(
      () =>
        measurePlaybackCutoff(packets, CUTOFF_SELECTOR, { profile: override }),
      unsupportedOverride,
    );
    assert.throws(
      () =>
        measureInterruptCutoff(packets, {
          ...CUTOFF_SELECTOR,
          cutoffDeadlineMs: 20,
          profile: override,
        }),
      unsupportedOverride,
    );
  }

  // Ratio-mismatched and non-coercible wrong-type framing fail with inconsistent_packetization_profile.
  for (const override of [
    { packetizationMs: 10, samplesPerPacket: 160 },
    { packetizationMs: 20, samplesPerPacket: 320 },
    { packetizationMs: 20, samplesPerPacket: 80 },
    { packetizationMs: 20, samplesPerPacket: 0 },
    { packetizationMs: 20, samplesPerPacket: "160" },
    { packetizationMs: "20", samplesPerPacket: "160" },
    { packetizationMs: NaN, samplesPerPacket: NaN },
    { packetizationMs: 20n, samplesPerPacket: 160 },
    { packetizationMs: 20, samplesPerPacket: 160n },
    { packetizationMs: undefined, samplesPerPacket: 160 },
    { packetizationMs: 20, samplesPerPacket: undefined },
    { packetizationMs: null, samplesPerPacket: 160 },
    { packetizationMs: true, samplesPerPacket: 160 },
  ]) {
    assert.throws(
      () =>
        measurePlaybackCutoff(packets, CUTOFF_SELECTOR, { profile: override }),
      inconsistent,
    );
    assert.throws(
      () =>
        measureInterruptCutoff(packets, {
          ...CUTOFF_SELECTOR,
          cutoffDeadlineMs: 20,
          profile: override,
        }),
      inconsistent,
    );
  }

  // PT, sample rate, and channel counterexamples preserve their existing codes.
  for (const [override, expected] of [
    [{ payloadType: 8 }, unsupportedOverride],
    [
      {
        payloadType: 8,
        sampleRateHz: 16000,
        packetizationMs: 10,
        samplesPerPacket: 160,
      },
      unsupportedOverride,
    ],
    [
      { sampleRateHz: 16000 },
      { message: "unsupported_sample_rate_for_pcmu_payload_type" },
    ],
    [{ channels: 2 }, { message: "unsupported_channel_count" }],
  ]) {
    assert.throws(
      () =>
        measurePlaybackCutoff(packets, CUTOFF_SELECTOR, { profile: override }),
      expected,
    );
    assert.throws(
      () =>
        measureInterruptCutoff(packets, {
          ...CUTOFF_SELECTOR,
          cutoffDeadlineMs: 20,
          profile: override,
        }),
      expected,
    );
  }
});
