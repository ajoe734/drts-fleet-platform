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
  fakeApi,
  frameLevels,
  heard,
  judged,
  judgedAudio,
  pass,
  promptFrames,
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
 * both the model and the transcription agree. */
async function judge() {
  const wire = await call.judge();
  const audio = judgedAudio(wire);
  wire.message(judged("confirm"));
  wire.message(heard("好", true));
  wire.message(turnComplete);
  await pass(3_000);
  return { audio, levels: frameLevels(audio) };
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

  it("excludes the echo of the summary's end from an immediate answer", async () => {
    const echo = (frame: Uint8Array) =>
      pcm16ToMuLaw(muLawToPcm16(frame).map((s) => Math.round(s * 0.05)));
    const prompt = promptFrames(100);
    // The line returns 5 % of the prompt, two packets late.
    const calls = await start({
      prompt,
      line: (i) => (i < 2 ? SILENT_FRAME() : echo(prompt[i - 2]!)),
    });
    call.inbound(prompt.slice(-2).map(echo));
    call.inbound(callerFrames(Array(14).fill(2_000)));
    call.silence();
    const { levels: sent } = await judge();
    expectLevels(sent, Array(14).fill(2_000));
    expect(decisions(calls)).toEqual(["confirm"]);
  });

  it("drops a faint replay of the summary and cannot trust the consent after it", async () => {
    const prompt = promptFrames(100);
    const calls = await start({ prompt });
    const replay = prompt
      .slice(40, 52)
      .map((frame) =>
        pcm16ToMuLaw(muLawToPcm16(frame).map((s) => Math.round(s * 0.05))),
      );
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
    call.inbound(
      call.prompt
        .slice(40, 52)
        .map((frame) =>
          pcm16ToMuLaw(muLawToPcm16(frame).map((s) => Math.round(s * 0.5))),
        ),
    );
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
