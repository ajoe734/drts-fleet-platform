// How far the estimate is from a known echo. CI runs a fixed sample. For the
// error table in the runbook, run more of the same cases:
//   LINE_ECHO_CASES=600 LINE_ECHO_PART=0/6 LINE_ECHO_OUT=part-0.jsonl
// This also runs all hands-free cases instead of a quarter of them.
import { appendFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { estimateEcho } from "../../../apps/voice-media-worker/src/diagnostics/line-level/estimate-echo";
import { call, only } from "./call";
import {
  FRAME,
  otherSpeaker,
  random,
  returned,
  rms,
  speech,
  type Line,
  type Path,
} from "./line";

const total = Number(process.env.LINE_ECHO_CASES ?? 60);
const [part, parts] = (process.env.LINE_ECHO_PART ?? "0/1")
  .split("/")
  .map(Number) as [number, number];

// Echo calibration predates C12. Keep the original 38 non-noise samples and
// their sorted order stable: new corpus clips must not change seeded picks or
// the hands-free prompt indices. Missing calibration samples are an error.
const seeds = [
  "b01-confirm",
  "b01-instant-booking",
  "b02-confirm",
  "b02-reservation",
  "b03-change",
  "b03-confirm",
  "b04-cancel",
  "b04-confirm",
  "c02-booking-request",
  "c02-confirm",
  "c03-confirm",
  "c03-correction",
  "c04-correction",
  "c05-confirm",
  "g01-district",
  "g01-intersection",
  "g04-mall",
  "g05-emergency-side",
  "g05-hospital-outside",
  "h05-withdraw-handoff",
  "h08-request-handoff",
  "l01-booking-confirm",
  "l01-booking-correction",
  "l01-pickup",
  "l02-fee-question",
  "l02-resume",
  "l03-change-not-cancel",
  "l05-change-time",
  "l05-lost-item",
  "l05-lost-item-confirm",
  "l05-resume-confirm",
  "l06-cancel-later",
  "l06-confirm",
  "l07-driver-cancel-question",
  "l08-eta",
  "l08-eta-again",
  "l09-goodbye",
  "r05-barge-in",
] as const;
for (const name of seeds) {
  const file = `tests/fixtures/voice-audio-e2e/seeds/${name}.ulaw`;
  if (!statSync(file).isFile())
    throw new Error(`Missing echo calibration sample: ${file}`);
}

const BACKGROUNDS = {
  silence: {},
  "noise 40": { noise: 40 },
  "noise 100": { noise: 100 },
  "voice 40": { voice: 40 },
  "voice 100": { voice: 100 },
} as const;

interface Case {
  seconds: number;
  path: Path;
  background: keyof typeof BACKGROUNDS;
  ratio: number;
  delayMs: number;
  driftPpm: number;
  seed: number;
}

function caseOf(index: number): Case {
  const next = random(20_261_224 + index);
  const pick = <T>(from: readonly T[]) =>
    from[Math.floor(next() * from.length)]!;
  return {
    seconds: pick([5, 8, 12, 20]),
    path: pick(["copy", "hybrid", "codec"] as const),
    background: pick(Object.keys(BACKGROUNDS) as (keyof typeof BACKGROUNDS)[]),
    ratio: pick([0, 0, 0.005, 0.01, 0.02, 0.03, 0.05, 0.1]),
    delayMs: 20 + Math.floor(next() * 980),
    driftPpm: pick([0, 0, 50, -50]),
    seed: Math.floor(next() * 1e9),
  };
}

function measure(one: Case) {
  const next = random(one.seed);
  const pick = (not: readonly string[] = []) => {
    const from = seeds.filter((name) => !not.includes(name));
    return from[Math.floor(next() * from.length)]!;
  };
  const said: string[] = [];
  let played: Int16Array = new Int16Array(0);
  while (played.length < one.seconds * 8_000) {
    said.push(pick(said));
    played = speech(said);
  }
  played = played.slice(0, one.seconds * 8_000);
  const { noise, voice } = BACKGROUNDS[one.background] as {
    noise?: number;
    voice?: number;
  };
  const line: Line = {
    ...one,
    ...(noise ? { noise } : {}),
    ...(voice
      ? {
          voice: {
            samples: otherSpeaker(
              speech([pick(said), pick(said)]),
              next() < 0.5 ? 1.17 : 0.88,
            ),
            rms: voice,
          },
        }
      : {}),
  };
  const back = returned(played, line);
  const started = performance.now();
  const echo = estimateEcho({
    played,
    playedAt: 0,
    returned: back,
    returnedAt: 0,
  });
  return {
    echo,
    tookMs: performance.now() - started,
    atMost: rms(back) / rms(played),
  };
}

describe("echo of known level and delay", () => {
  for (let index = part; index < total; index += parts) {
    const one = caseOf(index);
    const name = `${one.seconds} s, ${one.path}, ${one.background}, ${one.ratio * 100} % after ${one.delayMs} ms, ${one.driftPpm} ppm`;
    it(`${index}: ${name}`, () => {
      const { echo, tookMs, atMost } = measure(one);
      if (process.env.LINE_ECHO_OUT) {
        appendFileSync(
          process.env.LINE_ECHO_OUT,
          JSON.stringify({ index, ...one, echo, atMost, tookMs }) + "\n",
        );
        return;
      }
      if (!one.ratio) {
        expect(echo).toBeNull();
        return;
      }
      // An echo that is not recognised is still bounded by the line level.
      expect(atMost).toBeGreaterThan(one.ratio * 0.9);
      if (!echo) {
        // Only echoes hidden by the background may be missed.
        const heard = one.ratio * 2_000;
        const { noise = 0, voice = 0 } = BACKGROUNDS[one.background] as {
          noise?: number;
          voice?: number;
        };
        expect(heard).toBeLessThan(
          (one.path === "codec" ? 2 : 0.5) * (noise + voice) + 1,
        );
        return;
      }
      expect(echo.waveform).toBe(one.path !== "codec");
      expect(Math.abs(echo.delayMs - one.delayMs)).toBeLessThanOrEqual(
        echo.waveform ? 3 : 25,
      );
      expect(Math.abs(echo.ratio - one.ratio)).toBeLessThanOrEqual(
        Math.max(0.0015, 0.1 * one.ratio),
      );
    });
  }
});

/** Risk by audible echo packets after the readback, as in the runbook. */
const grade = (packets: number) => (packets ? (packets < 5 ? 1 : 2) : 0);

// The fit covers 8 ms, and a room returns sound for hundreds. So the estimate
// is too low by the errors held here, and the grade must not rely on it.
describe("echo of a hands-free phone in a room", () => {
  const cases = [
    { rt60Ms: 100, directOverRoomDb: 6, low: 0.08 },
    { rt60Ms: 200, directOverRoomDb: 3, low: 0.2 },
    { rt60Ms: 300, directOverRoomDb: 0, low: 0.35 },
    { rt60Ms: 300, directOverRoomDb: -3, low: 0.45 },
  ]
    .flatMap((room) =>
      [0, 1, 2, 3].flatMap((prompt) =>
        [0.01, 0.02, 0.03, 0.05].flatMap((ratio) =>
          [100, 200, 400].map((delayMs) => ({ prompt, ratio, delayMs, room })),
        ),
      ),
    )
    .filter(
      ({ prompt }, i) =>
        (process.env.LINE_ECHO_OUT || prompt === 0) && i % parts === part,
    );
  it.each(cases)(
    "$room.rt60Ms ms, $room.directOverRoomDb dB, prompt $prompt, $ratio after $delayMs ms",
    async ({ prompt, ratio, delayMs, room }) => {
      let played = speech(
        [0, 3, 7].map((n) => seeds[(prompt * 5 + n) % seeds.length]!),
      ).slice(0, 6 * 8_000);
      // End on speech, so that its echo is still loud.
      let end = played.length / FRAME;
      while (rms(played.subarray((end - 1) * FRAME, end * FRAME)) < 1_500)
        end--;
      played = played.slice(0, end * FRAME);
      const line: Line = { ratio, delayMs, room, seed: 100 + prompt };
      const report = only(
        // The marker is there before the first packet of what follows.
        await call(
          { ...line, noise: 8 },
          { played, idleMs: 1_000, markerMs: -1 },
        ),
      );
      const echo = returned(
        Int16Array.from([...new Int16Array(8_000), ...played]),
        line,
        5_000,
      ).subarray(8_000 + played.length);
      let audible = 0;
      for (let at = 0; at < echo.length; at += FRAME)
        if (rms(echo.subarray(at, at + FRAME)) >= 64) audible++;
      const { tailPackets = 0 } = report.echo ?? {};
      const heard = report.heardPackets!;
      if (process.env.LINE_ECHO_OUT) {
        appendFileSync(
          process.env.LINE_ECHO_OUT.replace(/(\.jsonl)?$/, "-room.jsonl"),
          JSON.stringify({ prompt, ratio, delayMs, room, audible, report }) +
            "\n",
        );
        return;
      }
      expect(report.echo!.waveform).toBe(1);
      expect(Math.abs(report.echo!.delayMs - delayMs)).toBeLessThanOrEqual(3);
      const error = report.echo!.pct / 100 / ratio - 1;
      expect(error).toBeGreaterThan(-room.low);
      expect(error).toBeLessThan(0.05);
      expect(report.atMostPct! / 100).toBeGreaterThan(ratio * 0.98);
      expect(grade(Math.max(tailPackets, heard))).toBeGreaterThanOrEqual(
        grade(audible),
      );
    },
  );
});
