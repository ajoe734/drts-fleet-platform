// The calls made against the isolated PBX, and the audio both sides play.
import { createHash } from "node:crypto";
import { ulawToPcm16Le } from "../sip-to-llm-sim/audio-synth.mjs";

export const FRAME_BYTES = 160;
export const OLD_FRAMES = 200;
export const NEW_FRAMES = 60;

// Bound for this harness, set before the first measured call. It is not a
// service level: the evaluation protocol leaves that threshold unmeasured.
export const CUTOFF_DEADLINE_MS = 200;

/**
 * Audible PCMU in which every frame is unique, so that a captured RTP payload
 * names the playback and the frame it came from.
 */
export function playbackFrames(playbackId, count) {
  return Array.from({ length: count }, (_, index) => {
    const blocks = [0, 1, 2, 3, 4].map((block) =>
      createHash("sha256").update(`${playbackId}:${index}:${block}`).digest(),
    );
    // Keep the sign and the mantissa, and fix the exponent well away from both
    // zero codes and the clip level.
    return Buffer.concat(blocks).map((byte) => (byte & 0x8f) | 0x20);
  });
}

/** Compares audio, not bytes: PCMU has two codes for zero, and a mixing bridge
 * encodes again. */
export function pcmKey(payload) {
  return Buffer.from(ulawToPcm16Le(payload)).toString("base64");
}

const BARGE_IN = [
  { silence: 25 },
  { wav: "caller-first.wav", label: "first" },
  { until_return: 25, timeout: 150 },
  { wav: "caller-noise.wav", label: "noise" },
  { silence: 10 },
  { wav: "caller-interrupt.wav", label: "interrupt" },
  // The new playback starts after the caller's turn and plays to its end.
  { silence: 130 },
];

// Only RTP goes to the delayed band, not the worker's own PBX connections.
const DELAYED_BAND = `root handle 1: prio bands 2 priomap${" 0".repeat(16)}`;
const DELAY_RULES = `table ip rtp_test {
  chain delay {
    type filter hook output priority 0; policy accept;
    udp dport { 16000, 16010, 16012, 16014, 16016, 16018 } counter meta priority set 1:2
  }
}`;
// Queues a sixteenth of the packets behind the next two or three.
const REORDER_RULES = `table ip rtp_test {
  chain reorder {
    type filter hook output priority 0; policy accept;
    udp dport { 16000, 16010, 16012, 16014, 16016, 16018 } @th,80,16 & 0x000f == 9 counter meta priority set 1:2
  }
}`;
const LOSS_RULES = `table netdev rtp_test {
  chain loss {
    type filter hook egress device "lo" priority 0; policy accept;
    udp dport { 16000, 16010, 16012, 16014, 16016, 16018 } @th,80,16 & 0x000f == 5 counter drop
  }
}`;
// The capture sees these packets first, so it proves that the PBX sent them.
const NO_RETURN_RULES = `table ip rtp_test {
  chain no_return {
    type filter hook input priority 0; policy accept;
    udp dport 16000 counter drop
  }
}`;

const scenario = (name, options, expected) => ({
  name,
  bridgeType: "mixing",
  script: BARGE_IN,
  ...options,
  expected: {
    callerSource: "ua_rtp",
    returnAudio: "heard",
    cutoff: "pass",
    reasons: [],
    ...expected,
  },
});

export const SCENARIOS = [
  scenario("barge-in", {}),
  scenario("barge-in-paired", { bridgeType: "drts_paired", evidence: true }),
  scenario(
    "no-flush",
    { flushes: false },
    {
      cutoff: "fail",
      reasons: ["residual_audible_playback_after_cutoff_deadline"],
    },
  ),
  scenario("delay-jitter", {
    rules: DELAY_RULES,
    qdisc: DELAYED_BAND,
    delay: "delay 40ms 8ms",
    delayUs: 40_000,
  }),
  scenario(
    "loss",
    { bridgeType: "drts_paired", rules: LOSS_RULES, lostSequence: 5 },
    {
      cutoff: "blocked",
      reasons: ["packet_loss_present", "playback_cutoff_not_determinable"],
    },
  ),
  scenario(
    "reorder",
    {
      bridgeType: "drts_paired",
      rules: REORDER_RULES,
      lateSequence: 9,
      qdisc: DELAYED_BAND,
      delay: "delay 50ms",
    },
    { cutoff: "blocked", reasons: ["reordered_packets_present"] },
  ),
  scenario(
    "no-return",
    { rules: NO_RETURN_RULES },
    { returnAudio: "no_return", cutoff: null },
  ),
  scenario(
    "upstream-silent",
    { speaks: false },
    { returnAudio: "upstream_silent", cutoff: null },
  ),
  scenario(
    "pbx-playback",
    { script: [{ silence: 480 }], pbxPlaysCaller: true },
    { callerSource: "not_ua_rtp", cutoff: null },
  ),
];

/** Confirms that the planned impairment, and nothing else, reached the RTP. */
export function checkImpairment(
  scenario,
  { counters, tracks, injection, returnDelayUs, impairedPackets },
) {
  const { lostSequence, lateSequence, delayUs, rules } = scenario;
  const requireValue = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  requireValue(!rules || impairedPackets > 0, "impairment_did_not_match");
  if (delayUs !== undefined) {
    const measured = {
      caller: injection.pathDelayUs,
      // The PBX reports a mark one frame after it sent the audio before it.
      callee: returnDelayUs + 20_000,
    };
    for (const [direction, value] of Object.entries(measured)) {
      requireValue(
        Math.abs(value - delayUs) <= 5000,
        `unexpected_delay:${direction}`,
      );
      const { jitterMs } = tracks[direction];
      requireValue(
        jitterMs > 1 && jitterMs < 8,
        `unexpected_jitter:${direction}`,
      );
    }
  }
  for (const [direction, dropped] of Object.entries(
    counters.sentButNotCaptured,
  )) {
    // The PBX goes on sending while its counters are read, so one of its
    // packets can still be held back at that moment.
    const held = lateSequence !== undefined && direction === "callee" ? 1 : 0;
    // The first and the last packet of a leg may be lost ones too. The
    // capture cannot show those as a gap.
    const [least, most] =
      lostSequence === undefined
        ? [0, held]
        : [0, 2].map((ends) => counters.gapsInCaptured[direction] + ends);
    requireValue(
      dropped >= least && dropped <= most,
      `unplanned_loss:${direction}`,
    );
    if (!tracks) continue;
    const { lostPacketCount, reorderedPacketCount, minSequence, maxSequence } =
      tracks[direction];
    const matching = (low) => {
      let count = 0;
      for (let sequence = minSequence; sequence <= maxSequence; sequence += 1) {
        if ((sequence & 15) === low) count += 1;
      }
      return count;
    };
    const lost = lostSequence === undefined ? 0 : matching(lostSequence);
    requireValue(lostPacketCount === lost, `unexpected_loss:${direction}`);
    const late = lateSequence === undefined ? 0 : matching(lateSequence);
    // One held back at the end of a leg has nothing left to pass it.
    requireValue(
      reorderedPacketCount === late ||
        (late > 0 && reorderedPacketCount === late - 1),
      `unexpected_reorder:${direction}`,
    );
  }
}
