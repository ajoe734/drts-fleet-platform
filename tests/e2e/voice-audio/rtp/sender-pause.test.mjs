// Asterisk sends no RTP while a bridge has no audio for the caller. When audio
// returns, the sequence number continues, the marker bit is set and the
// timestamp jumps by the time that passed (`rtp_raw_write` in
// res/res_rtp_asterisk.c, 22.12.0). Every flushed playback has such a pause.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CUTOFF_REASONS, measurePlaybackCutoff } from "./playback-cutoff.mjs";
import {
  INTERRUPT_CUTOFF_REASONS,
  measureInterruptCutoff,
} from "./interrupt-cutoff.mjs";
import {
  analyzeBidirectionalCall,
  analyzeTrackPackets,
  buildTrackWav,
  describeTrackWav,
  reconstructTrackPcm,
} from "./track-analysis.mjs";

const TIMESTAMP_MODULO = 2 ** 32;
const SEQUENCE_MODULO = 2 ** 16;
const id = (digit) => digit.repeat(64);
const callIdHash = id("a");
const oldPlayback = {
  callIdHash,
  playbackIdHash: id("b"),
  playbackGeneration: 1,
};
const newPlayback = {
  callIdHash,
  playbackIdHash: id("c"),
  playbackGeneration: 2,
};
const bridgeSilence = { callIdHash, bridgeSilence: true };

const tone = (byte) =>
  Uint8Array.from({ length: 160 }, (_, i) => (i % 2 ? byte : byte ^ 0x80));
const silence = () => new Uint8Array(160).fill(0xff);

// `steps` lists [arrivalMs, timestamp offset, overrides] per packet. Both
// counters start just below their wrap.
function track(steps, { direction = "callee", ssrc = 7 } = {}) {
  return steps.map(([arrivalMs, ticks, overrides = {}], index) => ({
    direction,
    callIdHash,
    ssrc,
    payloadType: 0,
    marker: index === 0,
    sequenceNumber: (65_534 + index) % SEQUENCE_MODULO,
    timestamp: (TIMESTAMP_MODULO - 320 + ticks) % TIMESTAMP_MODULO,
    arrivalMs,
    payload: tone(0x20),
    ...overrides,
  }));
}

// Two frames, 143 ms without a packet, then two more. 143 ms is not a whole
// number of frames, as in the real capture.
const paused = (overrides) =>
  track([
    [0, 0],
    [20, 160],
    [163, 160 + 143 * 8, { marker: true, ...overrides }],
    [183, 320 + 143 * 8],
  ]);

test("a marked sender pause becomes silence and is neither loss nor jitter", () => {
  const packets = paused();
  const analysis = analyzeTrackPackets(packets);
  assert.deepEqual(analysis.senderPauses, [{ sequence: 65_536, samples: 984 }]);
  assert.equal(analysis.lostPacketCount, 0);
  assert.equal(analysis.expectedPacketCount, 4);
  assert.equal(analysis.jitterMs, 0);

  const pcm = reconstructTrackPcm(packets);
  assert.equal(pcm.totalFrameCount, 4);
  assert.equal(pcm.filledFrameCount, 0);
  assert.equal(pcm.pausedSampleCount, 984);
  assert.equal(pcm.ulawBytes.length, 4 * 160 + 984);
  assert.ok(pcm.ulawBytes.subarray(320, 320 + 984).every((b) => b === 0xff));
  assert.deepEqual(pcm.ulawBytes.subarray(1304, 1464), tone(0x20));
  // 183 ms to the last arrival, plus that packet's own 20 ms.
  assert.equal(describeTrackWav(buildTrackWav(pcm)).durationMs, 203);
});

test("a pause keeps its place when the packets around it are lost or late", () => {
  const packets = paused();
  // The packet before the pause is lost. The marker still says where it is.
  const lost = analyzeTrackPackets([packets[0], packets[2], packets[3]]);
  assert.deepEqual(lost.senderPauses, [{ sequence: 65_536, samples: 984 }]);
  assert.equal(lost.lostPacketCount, 1);
  // The two packets after the pause swap places on the network.
  const late = [
    packets[0],
    packets[1],
    { ...packets[3], arrivalMs: 170 },
    { ...packets[2], arrivalMs: 175 },
  ];
  const reordered = analyzeTrackPackets(late);
  assert.deepEqual(reordered.senderPauses, lost.senderPauses);
  assert.equal(reordered.reorderedPacketCount, 1);
  assert.deepEqual(
    reconstructTrackPcm(late).ulawBytes,
    reconstructTrackPcm(packets).ulawBytes,
  );
});

for (const [name, packets, index] of [
  ["without the marker bit", paused({ marker: false }), 2],
  ["without a marker field", paused({ marker: undefined }), 2],
  ["longer than the time that passed", paused({ arrivalMs: 100 }), 2],
  ["shorter than the time that passed", paused({ arrivalMs: 184 }), 2],
  [
    "that runs backwards",
    track([
      [0, 0],
      [20, 160],
      [40, 0, { marker: true }],
    ]),
    2,
  ],
]) {
  test(`a timestamp jump ${name} is still rejected`, () => {
    if (packets[3]) packets[3].arrivalMs = 204;
    assert.throws(
      () => analyzeTrackPackets(packets),
      new RegExp(
        `^Error: timestamp_inconsistent_with_sequence_at_arrival_index_${index}$`,
        "u",
      ),
    );
  });
}

test("a lost marker packet leaves the pause unplaced and the track rejected", () => {
  const [first, second, , last] = paused();
  assert.throws(
    () => analyzeTrackPackets([first, second, last]),
    /^Error: timestamp_inconsistent_with_sequence_at_arrival_index_2$/u,
  );
});

// One interrupted call: the old playback runs until 100 ms, the caller speaks
// at 90 ms, and the new playback starts at 300 ms.
function interruptedCall(gapFrames) {
  const speech = {
    speechCandidate: true,
    likelyEcho: false,
    echoChecked: true,
  };
  const quiet = {
    speechCandidate: false,
    likelyEcho: false,
    echoChecked: false,
  };
  const caller = track(
    Array.from({ length: 18 }, (_, i) => [
      i * 20 + 10,
      i * 160,
      i < 4
        ? { payload: silence(), speech: quiet }
        : { payload: tone(0x30), speech },
    ]),
    { direction: "caller", ssrc: 9 },
  );
  const callee = track([
    ...Array.from({ length: 5 }, (_, i) => [
      i * 20,
      i * 160,
      { attribution: oldPlayback },
    ]),
    ...gapFrames,
    ...Array.from({ length: 4 }, (_, i) => [
      300 + i * 20,
      2400 + i * 160,
      { attribution: newPlayback, marker: i === 0 },
    ]),
  ]);
  return [...caller, ...callee].sort((a, b) => a.arrivalMs - b.arrivalMs);
}
const selector = {
  callIdHash,
  oldPlaybackIdHash: oldPlayback.playbackIdHash,
  oldPlaybackGeneration: 1,
  newPlaybackIdHash: newPlayback.playbackIdHash,
  newPlaybackGeneration: 2,
  cutoffDeadlineMs: 100,
};

test("a simple bridge that stops sending after the flush can be measured", () => {
  const packets = interruptedCall([]);
  const { tracks } = analyzeBidirectionalCall(packets);
  assert.equal(tracks.callee.description.durationMs, 380);
  const result = measureInterruptCutoff(packets, selector);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.verdict, "pass");
  assert.equal(result.bargeInStartMs, 90);
  assert.equal(result.bargeInCutoffMs, 10);
  const { firstNewFrame, lastOldFrame } = measurePlaybackCutoff(
    packets,
    selector,
  );
  // The media clock covers the pause too: 300 ms after the first old frame.
  assert.equal(
    firstNewFrame.mediaTimestampTicks - lastOldFrame.mediaTimestampTicks,
    2400 - 640,
  );
});

// A softmix bridge keeps sending. Its fill belongs to no playback.
const fill = (attribution, payload = silence()) =>
  Array.from({ length: 10 }, (_, i) => [
    100 + i * 20,
    800 + i * 160,
    { attribution, payload },
  ]);

test("a softmix bridge that fills the gap with silence can be measured", () => {
  const packets = interruptedCall(fill(bridgeSilence));
  const result = measureInterruptCutoff(packets, selector);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.verdict, "pass");
  assert.equal(result.bargeInCutoffMs, 10);
  assert.equal(result.counts.bridgeSilenceFrameCount, 10);
  assert.equal(result.counts.unattributedFrameCount, 0);
  assert.equal(result.counts.otherPlaybackFrameCount, 0);
});

test("silence with no stated origin still blocks the verdict", () => {
  const result = measureInterruptCutoff(interruptedCall(fill(null)), selector);
  assert.equal(result.verdict, "blocked");
  assert.deepEqual(result.reasons, [
    CUTOFF_REASONS.UNATTRIBUTED_IN_WINDOW,
    INTERRUPT_CUTOFF_REASONS.PLAYBACK_CUTOFF_NOT_DETERMINABLE,
  ]);
});

test("audible or contradictory bridge fill is rejected", () => {
  for (const [attribution, payload, message] of [
    [bridgeSilence, tone(0x20), "bridge_silence_contradicts_audible_payload"],
    [
      { ...oldPlayback, bridgeSilence: true },
      silence(),
      "malformed_attribution",
    ],
    [{ callIdHash, bridgeSilence: 1 }, silence(), "malformed_attribution"],
    [
      { callIdHash: id("d"), bridgeSilence: true },
      silence(),
      "cross_call_attribution_packet",
    ],
  ]) {
    assert.throws(
      () =>
        measureInterruptCutoff(
          interruptedCall(fill(attribution, payload)),
          selector,
        ),
      new RegExp(`^Error: ${message}$`, "u"),
    );
  }
});
