import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
  VoiceVadEchoGate,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import { RecentCarrierAudio } from "../../../apps/voice-media-worker/src/media/confirmation-echo-reference";

// A short answer given right after the readback was dropped as if it were the
// readback coming back. These checks run the real reference on audio alone.
const FRAME = 160;
const LEADS = [0, 40, 80, 120]; // where in a packet the answer starts
const QUIET_PACKETS = 15; // the 300 ms that end a turn by default
const TIMEOUT = 60_000;

const rms = (pcm: ArrayLike<number>) => {
  let power = 0;
  for (let i = 0; i < pcm.length; i++) power += pcm[i]! ** 2;
  return Math.sqrt(power / pcm.length);
};
const packets = (audio: Uint8Array) =>
  Array.from({ length: Math.ceil(audio.length / FRAME) }, (_, i) => {
    const packet = new Uint8Array(FRAME).fill(0xff);
    packet.set(audio.subarray(i * FRAME, (i + 1) * FRAME));
    return packet;
  });

function playReadback(audio: Uint8Array) {
  const reference = new RecentCarrierAudio().beginReadback();
  let end = 1_000;
  for (const packet of packets(audio)) {
    reference.recordSent(packet, end);
    end += 20;
  }
  return { reference, end };
}

/** What becomes of one caller turn that starts at `now`. */
function hear(
  { reference }: ReturnType<typeof playReadback>,
  audio: Uint8Array,
  now: number,
  quietPackets = QUIET_PACKETS,
): "kept" | "echo" | "unsure" | "unfinished" | "silent" {
  reference.resetAnswer();
  let verdict: boolean | undefined = false;
  const vad = new VoiceVadEchoGate({
    speechRmsThreshold: 500,
    isLikelyEcho: (pcm) =>
      (verdict = reference.checkAnswerPacket(pcm, true, now)),
  });
  let spoken = false;
  let quiet = 0;
  const silence = new Uint8Array(quietPackets * FRAME).fill(0xff);
  for (const packet of [...packets(audio), ...packets(silence)]) {
    const pcm = muLawToPcm16(packet);
    if (vad.assessPcm16(pcm).speechCandidate) {
      spoken = true;
      quiet = 0;
    } else if (spoken) {
      if (++quiet > quietPackets) break;
      verdict = reference.checkAnswerPacket(
        pcm,
        false,
        now,
        quietPackets - quiet,
      );
    }
    if (verdict !== false) return verdict ? "echo" : "unsure";
    now += 20;
  }
  if (!spoken) return "silent";
  return reference.canIsolateAnswer() ? "kept" : "unfinished";
}

const late = (audio: Uint8Array, lead: number) => {
  const shifted = new Uint8Array(lead + audio.length).fill(0xff);
  shifted.set(audio, lead);
  return shifted;
};

// The committed recordings all come from one deterministic synthesizer, which
// repeats a syllable sample by sample. Played at another speed they have
// another pitch and vocal tract, and count as somebody else's voice.
const RECORDINGS = fileURLToPath(
  new URL("../../fixtures/voice-audio-e2e/seeds/", import.meta.url),
);
function recording(name: string): Int16Array {
  const pcm = muLawToPcm16(readFileSync(join(RECORDINGS, `${name}.ulaw`)));
  const loud = packetsOf(pcm).map((packet) => rms(packet) >= 500);
  return pcm.subarray(
    loud.indexOf(true) * FRAME,
    (loud.lastIndexOf(true) + 1) * FRAME,
  );
}
const packetsOf = (pcm: Int16Array) =>
  Array.from({ length: Math.floor(pcm.length / FRAME) }, (_, i) =>
    pcm.subarray(i * FRAME, (i + 1) * FRAME),
  );
function otherVoice(name: string, speed: number, samples = 6_400) {
  const pcm = recording(name);
  const length = Math.min(samples, Math.floor((pcm.length - 1) / speed));
  return Int16Array.from({ length }, (_, i) => {
    const at = i * speed;
    const k = Math.floor(at);
    return Math.round(pcm[k]! + (pcm[k + 1]! - pcm[k]!) * (at - k));
  });
}

const readbackPcm = recording("c02-booking-request");
const readback = playReadback(pcm16ToMuLaw(readbackPcm));

const dropped = (names: string[], speed: number, onset: number) =>
  names.flatMap((name) => {
    const answer = pcm16ToMuLaw(otherVoice(name, speed));
    return LEADS.flatMap((lead) => {
      const result = hear(readback, late(answer, lead), readback.end + onset);
      return result === "kept" ? [] : [`${name} +${lead}: ${result}`];
    });
  });

describe("an answer given right after the readback", () => {
  it.each([0, 200, 440, 1_000, 2_500])(
    "is kept when it starts %i ms after the readback",
    (onset) => {
      expect(
        dropped(
          [
            "g05-emergency-side",
            "h05-withdraw-handoff",
            "r05-barge-in",
            "c04-correction",
          ],
          0.7,
          onset,
        ),
      ).toEqual([]);
    },
    TIMEOUT,
  );

  it.each([1.2, 1.3, 1.4])(
    "is kept for voices at %f times the speed",
    (speed) => {
      expect(
        dropped(
          [
            "l01-pickup",
            "g01-district",
            "h05-withdraw-handoff",
            "r05-barge-in",
          ],
          speed,
          100,
        ),
      ).toEqual([]);
    },
    TIMEOUT,
  );
});

// A readback this long leaves short returns to the 60 ms windows alone: too
// few packets for a longer window, and too much audio to scan every packet.
const longPcm = Int16Array.from([
  ...recording("b04-cancel"),
  ...recording("b03-change"),
]);
const longReadback = playReadback(pcm16ToMuLaw(longPcm));
// Ends of stretches without a pause, in samples before its end.
const LOUD = [700, 1_100, 1_500];

interface Return {
  packets: number;
  /** Extra delay in samples and gain of every path. */
  paths: readonly (readonly [delay: number, gain: number])[];
  cut?: "front" | "back";
  /** Milliseconds from playing a sample to hearing it. */
  lateBy: number;
  /** End of the returned part, in samples before the end of the readback. */
  before: number;
  /** Somebody speaking at the same time, in dB below the echo. */
  over?: { voice: Int16Array; below: number };
}

function returned({ packets, paths, cut, lateBy, before, over }: Return) {
  const length = packets * FRAME + 70;
  const start = longPcm.length - before - length;
  const echo = Float64Array.from({ length }, (_, i) =>
    paths.reduce(
      (sum, [delay, gain]) => sum + gain * (longPcm[start + i - delay] ?? 0),
      0,
    ),
  );
  if (cut === "front") echo.fill(0, 0, 90);
  if (cut === "back") echo.fill(0, length - 130);
  const gain = over
    ? rms(echo) / rms(over.voice.subarray(0, length)) / 10 ** (over.below / 20)
    : 0;
  const mixed = Int16Array.from(echo, (x, i) =>
    Math.round(x + gain * (over?.voice[i] ?? 0)),
  );
  return {
    audio: pcm16ToMuLaw(mixed),
    now: 1_000 + start / 8 + lateBy,
  };
}
const caught = (sound: Return) => {
  const { audio, now } = returned(sound);
  return hear(longReadback, audio, now);
};

describe("the readback coming back", () => {
  const reflections = [
    { name: "one path", delays: [0] },
    { name: "two close paths", delays: [0, 23] },
    { name: "two distant paths", delays: [0, 171] },
    { name: "three close paths", delays: [0, 12, 31] },
    { name: "three distant paths", delays: [0, 88, 233] },
  ];
  const gains = [
    [0.8, 0.45, 0.3],
    [-0.6, 0.5, -0.35],
    [0.5, -0.4, 0.3],
  ];
  it.each(reflections)(
    "is never an answer over $name",
    ({ delays }) => {
      const missed: string[] = [];
      gains.forEach((gain, g) =>
        ([undefined, "front", "back"] as const).forEach((cut, c) =>
          [60, 420, 1_300].forEach((lateBy, l) => {
            const result = caught({
              packets: 4 + ((g + l) % 3),
              paths: delays.map((delay, i) => [delay, gain[i]!]),
              cut,
              lateBy,
              before: LOUD[(g + c + l) % 3]!,
            });
            if (result === "kept" || result === "silent")
              missed.push(`${gain} ${cut} ${lateBy} ms: ${result}`);
          }),
        ),
      );
      expect(missed).toEqual([]);
    },
    TIMEOUT,
  );

  it.each([20, 14, 10])(
    "is not an answer either with somebody %i dB below it",
    (below) => {
      const missed: string[] = [];
      for (const name of ["r05-barge-in", "c04-correction", "l01-pickup"])
        for (const { name: path, delays } of reflections) {
          const result = caught({
            packets: 5,
            paths: delays.map((delay, i) => [delay, gains[0]![i]!]),
            lateBy: 200,
            before: LOUD[0]!,
            over: { voice: otherVoice(name, 0.7), below },
          });
          if (result === "kept" || result === "silent")
            missed.push(`${name} over ${path}`);
        }
      expect(missed).toEqual([]);
    },
    TIMEOUT,
  );
});

it("does not take a steady tone for an answer during a steady tone", () => {
  const tone = (samples: number, phase: number) =>
    pcm16ToMuLaw(
      Int16Array.from({ length: samples }, (_, i) =>
        Math.round(6_000 * Math.sin(0.35 * i + phase)),
      ),
    );
  const played = playReadback(tone(20 * 8_000, 0));
  expect(hear(played, tone(8 * FRAME, 1), played.end + 100)).not.toBe("kept");
});

// The recordings the defect was found with. They have no recorded source or
// licence, so they stay outside the repository. Synthetic, all of them: the
// counts say nothing about real callers.
const AUDIO = process.env.VOICE_ECHO_DROP_AUDIO ?? "";
describe.skipIf(!AUDIO)("the recordings of DEV-4", () => {
  const pinned = (name: string, sha256: string) => {
    const bytes = readFileSync(join(AUDIO, name));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
    return bytes;
  };
  let played: ReturnType<typeof playReadback> | undefined;
  const summary = () =>
    (played ??= playReadback(
      pinned(
        "summary.ulaw",
        "fbf7c62a79fcba4ae61ec4e1a71c69a82f0077b55300ede4e53c649c915be04d",
      ),
    ));

  const words = [
    [
      "reject.ulaw",
      "0027d971fca54095a8df359a7f0cee6ddad9e9548c4016fb626638b38954bb24",
    ],
    [
      "confirm.ulaw",
      "58f5df88e0221ce5d3338c0de4fd7493f1600d7a3ce8aceb5d1673f73e3b6012",
    ],
  ] as const;
  it.each(
    words.flatMap((word) =>
      LEADS.map((lead) => [word[0], lead, word[1]] as const),
    ),
  )(
    "keep %s at sample %i of a packet, 0 to 1000 ms after the readback",
    (name, lead, sha256) => {
      const answer = late(pinned(name, sha256), lead);
      const drops: string[] = [];
      for (let onset = 0; onset <= 1_000; onset += 20) {
        const result = hear(summary(), answer, summary().end + onset);
        if (result !== "kept") drops.push(`${onset} ms: ${result}`);
      }
      expect(drops).toEqual([]);
    },
    5 * TIMEOUT,
  );

  // 24 kHz, averaged down to 8 kHz.
  const voices = () => {
    const all = createHash("sha256");
    const clips: Uint8Array[] = [];
    for (const speed of readdirSync(join(AUDIO, "voices")).sort())
      for (const name of readdirSync(join(AUDIO, "voices", speed)).sort()) {
        const bytes = readFileSync(join(AUDIO, "voices", speed, name));
        all.update(bytes);
        const at = (i: number) => bytes.readInt16LE(2 * i);
        const length = Math.min(9_600, Math.floor(bytes.length / 6));
        clips.push(
          pcm16ToMuLaw(
            Int16Array.from({ length }, (_, i) =>
              Math.round((at(3 * i) + at(3 * i + 1) + at(3 * i + 2)) / 3),
            ),
          ),
        );
      }
    expect(clips).toHaveLength(30);
    expect(all.digest("hex")).toBe(
      "2d5f51ef2686bf3d17430819e75f8e5b1d5321d15e2096d7d4dd94ac10c40356",
    );
    return clips;
  };
  it.each([
    [100, 2],
    [300, 2],
    [600, 2],
    [1_000, 2],
    [2_500, 0],
  ])(
    "lose few unrelated voices %i ms after the readback",
    (onset, most) => {
      const drops = voices().flatMap((answer, voice) =>
        LEADS.flatMap((lead) => {
          const result = hear(
            summary(),
            late(answer, lead),
            summary().end + onset,
          );
          return result === "kept"
            ? []
            : [`voice ${voice} +${lead}: ${result}`];
        }),
      );
      console.log(`${onset} ms: ${drops.length}/120 dropped`, drops);
      expect(drops.length).toBeLessThanOrEqual(most);
    },
    5 * TIMEOUT,
  );
});
