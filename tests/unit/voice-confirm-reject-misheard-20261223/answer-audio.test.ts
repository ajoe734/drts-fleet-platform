import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import {
  callerFrame,
  callerFrames,
  decisions,
  echoLine,
  echoTail,
  fakeApi,
  frameLevels,
  heard,
  judged,
  judgedAudio,
  pass,
  promptFrames,
  scaled,
  settle,
  SILENT_FRAME,
  startCall,
  turnComplete,
  useVoiceTimers,
  type Call,
  type CallOptions,
} from "./harness";

// Packet levels (RMS) of the two answers synthesized for the paid run, 20 ms
// each. The recordings themselves are not committed. See README.md.
const REJECT = [
  7, 34, 58, 102, 240, 572, 1003, 1349, 1419, 1331, 1061, 648, 370, 283, 172,
  327, 316, 225, 146, 100, 171, 100, 58, 55, 14, 0, 93, 824, 1032, 1073, 964,
  878, 935, 824, 603, 228, 76, 127, 102, 522, 837, 1050, 1080, 1058, 970, 973,
  1019, 1119, 1138, 991, 887, 928, 847, 659, 165, 49, 21,
];
const CONFIRM = [
  5, 8, 7, 10, 197, 345, 502, 554, 578, 578, 535, 524, 444, 307, 162, 86, 40, 0,
  1, 12, 36, 71, 605, 1052, 1156, 1060, 1201, 930, 1048, 833, 211, 134, 108,
  251, 280, 578, 1311, 1456, 1404, 1231, 1182, 1135, 1098, 1070, 1003, 898, 790,
  684, 565, 375, 92, 78, 55, 28,
];

let call: Call;
beforeEach(() => void useVoiceTimers());
afterEach(() => {
  call.close();
  vi.useRealTimers();
});

async function start(options?: CallOptions) {
  const { api, calls } = fakeApi();
  call = startCall(api, options);
  await call.present();
  return calls;
}

/** The packets the judgment received, and the decision the API received if
 * the model takes them for consent. By default the transcription agrees. */
async function judge(transcribe: (levels: number[]) => string = () => "好") {
  const wire = await call.judge();
  const audio = judgedAudio(wire);
  const levels = frameLevels(audio);
  wire.message(judged("confirm"));
  wire.message(heard(transcribe(levels), true));
  wire.message(turnComplete);
  await pass(3_000);
  return { audio, levels };
}

const near = (level: number) => [level * 0.9 - 8, level * 1.1 + 8] as const;
function expectLevels(actual: number[], expected: number[]) {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((level, i) => {
    const [low, high] = near(level);
    expect(actual[i], `packet ${i}`).toBeGreaterThanOrEqual(low);
    expect(actual[i], `packet ${i}`).toBeLessThanOrEqual(high);
  });
}
const audible = (levels: number[]) =>
  levels.map((level) => (level < 64 ? 0 : level));

const noise = () => callerFrame(90, 611);
const noisy = (frame: Uint8Array) => {
  const other = muLawToPcm16(noise());
  return pcm16ToMuLaw(muLawToPcm16(frame).map((s, i) => s + other[i]!));
};

describe("audio of the answer that reaches the isolated judgment", () => {
  it.each([
    ["reject", REJECT, 3, 54],
    ["confirm", CONFIRM, 4, 51],
  ] as const)(
    "keeps the onset and the quiet syllables of the paid run's %s answer",
    async (_name, levels, first, last) => {
      const calls = await start();
      call.silence(8);
      call.inbound(callerFrames(levels));
      call.silence(20);
      const { levels: sent } = await judge();
      // Before: started at the first packet over 400, with every quieter
      // packet replaced by silence.
      expectLevels(sent, audible(levels.slice(first, last + 1)));
      expect(decisions(calls)).toEqual(["confirm"]);
    },
  );

  it("keeps a low-volume first syllable across a stop closure", async () => {
    await start();
    call.silence(10);
    const levels = [110, 180, 260, 310, 240, 120, 20, 10, 15, 900, 1500, 1200];
    call.inbound(callerFrames([...levels, ...Array(8).fill(1000)]));
    call.silence();
    const { levels: sent } = await judge();
    expectLevels(sent.slice(0, 12), audible(levels));
  });

  it("does not add silence or line noise before the onset", async () => {
    const calls = await start({ line: () => callerFrame(90, 611) });
    call.inbound(Array.from({ length: 30 }, () => callerFrame(90, 611)));
    call.inbound(callerFrames(Array(14).fill(2_000)));
    call.inbound(Array.from({ length: 16 }, () => callerFrame(90, 611)));
    const { levels: sent } = await judge();
    expectLevels(sent, Array(14).fill(2_000));
    expect(decisions(calls)).toEqual(["confirm"]);
  });

  it("excludes the echo of the summary's end from an immediate answer, and asks again", async () => {
    const prompt = promptFrames(100);
    const calls = await start({ prompt, line: echoLine(prompt, 0.05) });
    call.inbound(echoTail(prompt, 0.05));
    call.inbound(callerFrames(Array(14).fill(2_000)));
    call.silence();
    const { levels: sent } = await judge();
    expectLevels(sent, Array(14).fill(2_000));
    // A quiet 不 may hide under that echo.
    expect(decisions(calls)).toEqual(["unclear"]);
  });

  it("drops a faint replay of the summary and cannot trust the consent after it", async () => {
    const prompt = promptFrames(100);
    const calls = await start({ prompt });
    const replay = prompt.slice(40, 52).map((frame) => scaled(frame, 0.05));
    call.inbound(replay);
    call.inbound(callerFrames(Array(14).fill(2_000)));
    call.silence();
    const { levels: sent } = await judge();
    expectLevels(sent, Array(14).fill(2_000));
    expect(decisions(calls)).toEqual(["unclear"]);
  });

  it.each([
    ["over the summary's last words", 0],
    ["between the summary and arming", 100 * 20],
  ])(
    "does not trust a consent whose quiet start came %s",
    async (_name, played) => {
      const calls = await start({
        async beforeArm(current) {
          await vi.advanceTimersByTimeAsync(played);
          current.inbound(callerFrames([120, 200, 240]));
        },
      });
      call.inbound(callerFrames(Array(14).fill(2_000)));
      call.silence();
      const { levels: sent } = await judge();
      expectLevels(sent, Array(14).fill(2_000));
      expect(decisions(calls)).toEqual(["unclear"]);
    },
  );

  it("accepts a clean answer right after the summary", async () => {
    const calls = await start();
    call.inbound(callerFrames([150, 300, ...Array(14).fill(2_000)]));
    call.silence();
    const { levels: sent } = await judge();
    expectLevels(sent, [150, 300, ...Array(14).fill(2_000)]);
    expect(decisions(calls)).toEqual(["confirm"]);
  });

  it("does not guess when the line was never measured", async () => {
    const calls = await start({ line: null });
    call.inbound(callerFrames([150, 300, ...Array(14).fill(2_000)]));
    call.silence();
    const { levels: sent } = await judge();
    expectLevels(sent, Array(14).fill(2_000));
    expect(decisions(calls)).toEqual(["unclear"]);
  });

  it.each([
    [50, 50, "confirm"],
    [51, 0, "unclear"],
  ] as const)(
    "bounds the lead: %i quiet packets keep %i",
    async (quiet, kept, decision) => {
      const calls = await start();
      call.inbound(
        callerFrames([...Array(quiet).fill(200), ...Array(14).fill(2_000)]),
      );
      call.silence();
      const { levels: sent } = await judge();
      expect(sent).toHaveLength(kept + 14);
      expect(decisions(calls)).toEqual([decision]);
    },
  );

  it.each([
    [25, "confirm"],
    [26, "unclear"],
  ] as const)(
    "bounds the tail: %i quiet packets after the last loud one",
    async (quiet, decision) => {
      const calls = await start();
      call.inbound(
        callerFrames([...Array(14).fill(2_000), ...Array(quiet).fill(200)]),
      );
      call.silence();
      const { levels: sent } = await judge();
      expect(sent).toHaveLength(14 + 25);
      expect(decisions(calls)).toEqual([decision]);
    },
  );

  it("still discards an answer which starts with a loud replay of the summary", async () => {
    const calls = await start();
    call.inbound(call.prompt.slice(40, 52).map((frame) => scaled(frame, 0.5)));
    call.inbound(callerFrames(Array(14).fill(2_000)));
    call.silence();
    await settle();
    expect(call.wires).toHaveLength(1);
    expect(call.spoken()).toEqual(["CONFIRMATION_ANSWER_DISCARDED"]);
    expect(decisions(calls)).toEqual([]);
  });

  it("still discards an answer that repeats the summary", async () => {
    const calls = await start();
    call.inbound(call.prompt.slice(30, 45));
    call.silence();
    await settle();
    expect(call.wires).toHaveLength(1);
    expect(call.spoken()).toEqual(["CONFIRMATION_ANSWER_DISCARDED"]);
    expect(decisions(calls)).toEqual([]);
  });

  // Review of e78083b0a: the quiet 不 of 不對 was taken for silence whenever
  // the line had returned a little of the summary, and 對 then confirmed.
  describe.each([0.03, 0.05, 0.1])(
    "on a line that returns %f of it",
    (gain) => {
      const prompt = promptFrames(100);
      /** The summary has really been played, and its echo has come back. */
      async function played(line = echoLine(prompt, gain)) {
        const calls = await start({
          prompt,
          line,
          beforeArm: () => pass(2_000),
        });
        call.inbound(echoTail(prompt, gain));
        return calls;
      }
      /** Silence as it arrives on a call, one packet every 20 ms. */
      function wait(ms: number, frame: () => Uint8Array = SILENT_FRAME) {
        for (let i = 0; i < ms / 20; i++) {
          call.inbound([frame()]);
          vi.advanceTimersByTime(20);
        }
      }
      const spoken = {
        "at the onset": (quiet: number) => [
          ...Array(9).fill(quiet),
          ...Array(14).fill(2_000),
        ],
        "in the middle": (quiet: number) => [
          ...Array(8).fill(1_500),
          ...Array(8).fill(quiet),
          ...Array(10).fill(1_500),
        ],
      };

      describe.each([
        ["right after it", 0],
        ["1 s later", 1_000],
      ] as const)("%s", (_when, delay) => {
        it.each(
          [120, 180, 250, 320, 380].flatMap((quiet) => [
            ["at the onset", quiet] as const,
            ["in the middle", quiet] as const,
          ]),
        )("never confirms with a quiet 不 %s, %i RMS", async (place, quiet) => {
          const calls = await played();
          wait(delay);
          const levels = spoken[place](quiet);
          call.inbound(callerFrames(levels));
          call.silence();
          await settle();
          if (gain === 0.1 && !delay && place === "in the middle") {
            // This echo reaches the VAD threshold itself. An answer without
            // a pause after it opens no judgment, so nothing can confirm.
            expect(call.wires).toHaveLength(1);
            expect(decisions(calls)).toEqual([]);
            return;
          }
          // The transcription double hears 不 only if it was sent.
          const { levels: sent } = await judge((heardLevels) =>
            heardLevels.filter((l) => l > 64 && l < 400).length >= 8
              ? "不對"
              : "對",
          );
          expect(decisions(calls)).toEqual(["unclear"]);
          expect(calls.some((c) => c.context.confirmationUtterance)).toBe(
            false,
          );
          expect(call.spoken()).toEqual(["CONFIRMATION_ANSWER_DISCARDED"]);
          // No echo can return after a second, so nothing may be missing.
          if (delay) expectLevels(sent, levels);
        });
      });

      // The echo of the last words can still be returning at this level.
      it.each(
        [120, 180, 250, 380].flatMap((quiet) =>
          [320, 600, 1_000].map((gap) => [quiet, gap] as const),
        ),
      )(
        "never confirms after a whole quiet 不要 of %i RMS and %i ms",
        async (quiet, gap) => {
          const calls = await played();
          for (const frame of callerFrames(Array(12).fill(quiet))) {
            call.inbound([frame]);
            vi.advanceTimersByTime(20);
          }
          wait(gap);
          call.inbound(callerFrames(Array(14).fill(2_000)));
          call.silence();
          await judge();
          expect(decisions(calls)).toEqual(["unclear"]);
          expect(calls.some((c) => c.context.confirmationUtterance)).toBe(
            false,
          );
        },
      );

      it("confirms a natural consent 1 s later, without any echo or loss", async () => {
        const calls = await played();
        wait(1_000);
        call.inbound(callerFrames(CONFIRM));
        call.silence(20);
        const { levels: sent } = await judge();
        expectLevels(sent, audible(CONFIRM.slice(4, 52)));
        expect(decisions(calls)).toEqual(["confirm"]);
      });

      it("confirms over steady noise 1 s later, without adding the noise", async () => {
        const echo = echoLine(prompt, gain);
        const calls = await played((i) => noisy(echo(i)));
        wait(1_000, noise);
        call.inbound(callerFrames(Array(14).fill(2_000)));
        call.inbound(Array.from({ length: 16 }, noise));
        const { levels: sent } = await judge();
        expectLevels(sent, Array(14).fill(2_000));
        expect(decisions(calls)).toEqual(["confirm"]);
      });

      it.each([
        [980, "unclear"],
        [1_000, "confirm"],
      ] as const)(
        "allows %i ms for the echo to return",
        async (delay, decision) => {
          const calls = await played();
          wait(delay);
          call.inbound(callerFrames([100, ...Array(14).fill(2_000)]));
          call.silence();
          await judge();
          expect(decisions(calls)).toEqual([decision]);
        },
      );

      it.each([
        ["right after", 0, "unclear"],
        ["1 s after", 1_000, "confirm"],
      ] as const)(
        "applies the same to an answer %s the repeated question",
        async (_name, delay, decision) => {
          const calls = await played();
          wait(1_000);
          call.inbound(callerFrames(Array(14).fill(2_000)));
          call.silence();
          await judge(() => "要");
          const first = decisions(calls).length;
          call.speak(1_000);
          await pass(1_000);
          const own = call.played.slice(-2).map((frame) => scaled(frame, gain));
          call.inbound(own);
          wait(delay);
          call.inbound(callerFrames([100, ...Array(14).fill(2_000)]));
          call.silence();
          if (gain === 0.1) {
            // Loud echo again. It was discarded like an answer, so whatever
            // follows waits for the question that is asked once more.
            await settle();
            expect(decisions(calls)).toHaveLength(first);
            expect(call.spoken()).toEqual([
              "CONFIRMATION_ANSWER_DISCARDED",
              "CONFIRMATION_ANSWER_DISCARDED",
            ]);
            if (!delay) return;
          }
          await judge();
          expect(decisions(calls).slice(first)).toEqual([
            gain === 0.1 ? "unclear" : decision,
          ]);
        },
      );
    },
  );

  // Noise in the pauses must not raise the floor for the caller either.
  it.each(
    [0, 0.03, 0.05].flatMap((gain) =>
      [120, 180, 250].flatMap((quiet) =>
        [0, 1_000].map((delay) => [quiet, gain, delay] as const),
      ),
    ),
  )(
    "never confirms with a quiet 不 of %i RMS in steady noise, %f echo, after %i ms",
    async (quiet, gain, delay) => {
      const prompt = promptFrames(100);
      const echo = echoLine(prompt, gain);
      const calls = await start({
        prompt,
        line: (i) => noisy(echo(i)),
        beforeArm: () => pass(2_000),
      });
      call.inbound(echoTail(prompt, gain).map(noisy));
      for (let i = 0; i < delay / 20; i++) {
        call.inbound([noise()]);
        vi.advanceTimersByTime(20);
      }
      const levels = [...Array(9).fill(quiet), ...Array(14).fill(2_000)];
      call.inbound(callerFrames(levels).map(noisy));
      call.inbound(Array.from({ length: 16 }, noise));
      const { levels: sent } = await judge((heardLevels) =>
        heardLevels.length === levels.length ? "不對" : "對",
      );
      expect(decisions(calls)).toEqual(["unclear"]);
      expect(calls.some((c) => c.context.confirmationUtterance)).toBe(false);
      if (delay) expect(sent).toHaveLength(levels.length);
    },
  );

  // VOICE_CONFIRM_CORPUS names a directory of G.711 files. Writes exactly
  // what the judgment received to VOICE_CONFIRM_CAPTURE for a local ASR.
  it.skipIf(!process.env.VOICE_CONFIRM_CORPUS)(
    "captures the judged audio of local recordings",
    async () => {
      const out = process.env.VOICE_CONFIRM_CAPTURE!;
      mkdirSync(out, { recursive: true });
      for (const name of (
        process.env.VOICE_CONFIRM_CLIPS ?? "confirm,reject"
      ).split(",")) {
        await start();
        const clip = readFileSync(
          `${process.env.VOICE_CONFIRM_CORPUS}/${name}.ulaw`,
        );
        const frames: Uint8Array[] = [];
        for (let i = 0; i < clip.length; i += 160) {
          const frame = SILENT_FRAME();
          frame.set(clip.subarray(i, i + 160));
          frames.push(frame);
        }
        call.inbound(frames);
        call.silence(20);
        await settle();
        if (call.wires.length === 1) {
          console.log(name, "no judgment", call.spoken());
        } else {
          const pcm = judgedAudio(await call.judge());
          writeFileSync(`${out}/${name}.s16`, Buffer.from(pcm.buffer));
          console.log(name, "packets", frames.length, "->", pcm.length / 160);
          console.log(frameLevels(muLawToPcm16(Buffer.concat(frames))).join());
          console.log(frameLevels(pcm).join());
        }
        call.close();
      }
    },
  );
});
