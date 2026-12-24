// How far the estimate is from a known echo. CI runs a fixed sample. For the
// error table in the runbook, run more of the same cases:
//   LINE_ECHO_CASES=600 LINE_ECHO_PART=0/6 LINE_ECHO_OUT=part-0.jsonl
import { appendFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { estimateEcho } from "../../../apps/voice-media-worker/src/diagnostics/line-level/estimate-echo";
import {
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

const seeds = readdirSync("tests/fixtures/voice-audio-e2e/seeds")
  .filter((name) => name.endsWith(".ulaw") && !name.includes("noise"))
  .map((name) => name.slice(0, -5))
  .sort();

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
