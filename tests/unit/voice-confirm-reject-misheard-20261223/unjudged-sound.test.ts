import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pcm16ToMuLaw } from "../../../apps/voice-media-worker/src/media/audio-codec";
import { ConfirmationEchoReference } from "../../../apps/voice-media-worker/src/media/confirmation-echo-reference";
import {
  callerFrame,
  callerFrames,
  decisions,
  fakeApi,
  heard,
  judged,
  mixed,
  promptFrames,
  repeatQuestion,
  scaled,
  settle,
  SILENT_FRAME,
  spokenFrames,
  spokenPrompt,
  startCall,
  turnComplete,
  useVoiceTimers,
  type Call,
} from "./harness";

// Review of 111728229: which sounds must keep the next 好 from confirming, and
// which must not. The clock advances with every packet, as on a real line.
let call: Call;
let copies = 0;
beforeEach(() => {
  useVoiceTimers();
  copies = 0;
  const check = ConfirmationEchoReference.prototype.checkAnswerPacket;
  vi.spyOn(
    ConfirmationEchoReference.prototype,
    "checkAnswerPacket",
  ).mockImplementation(function (this: ConfirmationEchoReference, ...args) {
    const result = check.apply(this, args);
    if (result === true) copies++;
    return result;
  });
});
afterEach(() => {
  call.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const REASK = "CONFIRMATION_ANSWER_DISCARDED";

interface Line {
  prompt?: Uint8Array[];
  /** Time to synthesize the summary before its first packet is sent. */
  synthesisMs?: number;
  /** Always on the line, also before the summary and during speech. */
  background?: () => Uint8Array;
  /** The share of the summary that comes back, and how much later. */
  echo?: { gain: number; delayMs: number };
  /** Said after the summary was played, before the API has armed it. */
  beforeArming?: readonly Uint8Array[];
}

async function dial(line: Line = {}) {
  const prompt = line.prompt ?? promptFrames();
  const { api, calls } = fakeApi();
  let sent = -Infinity;
  const packets = async (frames: readonly Uint8Array[]) => {
    for (const frame of frames) {
      const own = line.echo && prompt[sent++ - line.echo.delayMs / 20];
      let chunk = frame;
      if (own) chunk = mixed(chunk, scaled(own, line.echo!.gain));
      if (line.background) chunk = mixed(chunk, line.background());
      call.inbound([chunk]);
      await vi.advanceTimersByTimeAsync(20);
    }
  };
  const quiet = (ms: number) =>
    packets(Array.from({ length: ms / 20 }, SILENT_FRAME));
  call = startCall(api, {
    prompt,
    async playAudio(_input, signal, onTransmitted) {
      await quiet(line.synthesisMs ?? 0);
      sent = 0;
      for (const frame of prompt) onTransmitted?.(frame);
      await quiet(prompt.length * 20);
      if (line.beforeArming) {
        await packets(line.beforeArming);
        await quiet(400);
      }
      return !signal.aborted;
    },
  });
  await quiet(1_000);
  await call.present();
  return {
    calls,
    quiet,
    packets,
    evidence: () => calls.filter((c) => c.context.confirmationUtterance).length,
    /** 「好」 at a normal volume, judged and transcribed as consent. */
    async consent() {
      await packets(callerFrames(Array(14).fill(2_000)));
      await quiet(400);
      const wire = await call.judge();
      wire.message(judged("confirm"));
      wire.message(heard("好", true));
      wire.message(turnComplete);
      await quiet(1_000);
      await settle();
    },
  };
}
type Dialled = Awaited<ReturnType<typeof dial>>;

async function expectAskedAgain({ calls, evidence, consent }: Dialled) {
  expect(decisions(calls)).toEqual(["unclear"]);
  expect(evidence()).toBe(0);
  expect(call.spoken()).toEqual([REASK]);
  await repeatQuestion(call);
  // Its echo, if any, is not simulated: the caller waits for it to end.
  await consent();
  expect(decisions(calls)).toEqual(["unclear", "confirm"]);
  expect(evidence()).toBe(1);
}

describe("a quiet refusal which our waveform check takes for a copy", () => {
  // Recorded synthetic speech. A pure tone never resembles the summary.
  it.each([
    ["r05-barge-in", 150, "b04-cancel", 0, 15, 250, 200],
    ["r05-barge-in", 150, "b04-cancel", 225, 15, 250, 800],
    ["r05-barge-in", 100, "b03-change", 430, 15, 250, 200],
    ["r05-barge-in", 100, "c03-correction", 65, 15, 250, 800],
    ["b01-instant-booking", 100, "h05-withdraw-handoff", 370, 15, 250, 200],
    ["b02-reservation", 100, "h05-withdraw-handoff", 515, 15, 250, 200],
  ] as const)(
    "after %s (%i packets): %s from packet %i, %i packets, %i RMS, %i ms later",
    async (summary, max, speech, from, count, peak, wait) => {
      const line = await dial({ prompt: spokenPrompt(summary, max) });
      await line.quiet(wait);
      copies = 0;
      await line.packets(spokenFrames(speech, from, count, peak));
      await line.quiet(400);
      expect(copies).toBeGreaterThan(0);
      await line.consent();
      await expectAskedAgain(line);
    },
  );

  // The summary of the paid run is not committed. VOICE_CONFIRM_SUMMARY names
  // the local file. The same words are covered on an echoing line below.
  it.skipIf(!process.env.VOICE_CONFIRM_SUMMARY).each([380, 200])(
    "after the summary of the paid run, %i RMS",
    async (peak) => {
      const prompt = spokenPrompt(process.env.VOICE_CONFIRM_SUMMARY!, 120);
      const line = await dial({ prompt });
      await line.quiet(800);
      copies = 0;
      await line.packets(spokenFrames("h05-withdraw-handoff", 30, 18, peak));
      await line.quiet(400);
      expect(copies).toBeGreaterThan(0);
      await line.consent();
      await expectAskedAgain(line);
    },
  );

  // Here the level cannot tell the caller from the echo either.
  it.each(
    (["h05-withdraw-handoff", "b03-change"] as const).flatMap((speech) =>
      (
        [
          [0.02, 100, 100],
          [0.02, 100, 500],
          [0.02, 400, 500],
          [0.05, 100, 500],
        ] as const
      ).map(([gain, delayMs, wait]) => [speech, gain, delayMs, wait] as const),
    ),
  )(
    "%s on a line that returns %f after %i ms, %i ms later",
    async (speech, gain, delayMs, wait) => {
      const line = await dial({
        prompt: spokenPrompt("r05-barge-in", 120),
        echo: { gain, delayMs },
      });
      await line.quiet(wait);
      copies = 0;
      await line.packets(spokenFrames(speech, 30, 15, 200));
      await line.quiet(1_100);
      await line.consent();
      await expectAskedAgain(line);
    },
  );

  it("at a normal volume, over the last word and beyond, on a line without echo", async () => {
    const prompt = promptFrames();
    const { api, calls } = fakeApi();
    call = startCall(api, {
      prompt,
      async beforeArm(current) {
        await vi.advanceTimersByTimeAsync(prompt.length * 20 - 40);
        for (const frame of prompt.slice(40, 52)) {
          current.inbound([frame]);
          await vi.advanceTimersByTimeAsync(20);
        }
        current.silence();
      },
    });
    await call.present();
    call.inbound(callerFrames(Array(14).fill(2_000)));
    call.silence();
    const wire = await call.judge();
    wire.message(judged("confirm"));
    wire.message(heard("好", true));
    wire.message(turnComplete);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(decisions(calls)).toEqual(["unclear"]);
  });
});

describe("steady background noise", () => {
  const tone = (rms: number) => () => callerFrame(rms, 611);
  /** Gaussian noise from a fixed seed. */
  const white = (rms: number) => {
    let state = 7;
    const next = () =>
      (state = (state * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x80000000;
    const sample = () =>
      rms *
      Math.sqrt(-2 * Math.log(next() + 1e-9)) *
      Math.cos(2 * Math.PI * next());
    return () =>
      pcm16ToMuLaw(
        Int16Array.from({ length: 160 }, () => Math.round(sample())),
      );
  };

  describe.each([
    ["tone", tone],
    ["white noise", white],
  ] as const)("(%s)", (_kind, sound) => {
    it.each(
      [70, 90, 150, 250].flatMap((rms) =>
        [0, 100, 300, 1_000].map((synthesisMs) => [rms, synthesisMs] as const),
      ),
    )(
      "of %i RMS, %i ms before the summary starts, does not cost the first consent",
      async (rms, synthesisMs) => {
        const line = await dial({ synthesisMs, background: sound(rms) });
        await line.quiet(1_500);
        await line.consent();
        expect(decisions(line.calls)).toEqual(["confirm"]);
        expect(line.evidence()).toBe(1);
        expect(call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
      },
    );

    // The noise is only forgotten when the summary starts, not at its end. A
    // refusal that is audible over 250 RMS reaches the VAD threshold itself.
    it.each(
      (
        [
          [70, 250],
          [90, 250],
          [150, 300],
        ] as const
      ).flatMap(([rms, quiet]) =>
        (["before", "after"] as const).map(
          (when) => [rms, quiet, when] as const,
        ),
      ),
    )(
      "of %i RMS does not hide a refusal of %i RMS %s arming",
      async (rms, quiet, when) => {
        const refusal = callerFrames(Array(12).fill(quiet));
        const line = await dial({
          synthesisMs: 300,
          background: sound(rms),
          ...(when === "before" ? { beforeArming: refusal } : {}),
        });
        if (when === "after") await line.packets(refusal);
        await line.quiet(400);
        await line.consent();
        await expectAskedAgain(line);
      },
    );
  });

  it("does not hide a refusal before arming on a silent line either", async () => {
    const line = await dial({
      synthesisMs: 300,
      beforeArming: callerFrames(Array(5).fill(100)),
    });
    await line.consent();
    await expectAskedAgain(line);
  });

  it("ignores what the caller said before the summary started", async () => {
    const { api, calls } = fakeApi();
    call = startCall(api, {
      async playAudio(_input, signal, onTransmitted) {
        // Quiet, so that it does not interrupt the summary.
        for (const frame of callerFrames(Array(20).fill(300))) {
          call.inbound([frame]);
          await vi.advanceTimersByTimeAsync(20);
        }
        for (const frame of call.prompt) {
          onTransmitted?.(frame);
        }
        for (const _frame of call.prompt) {
          call.inbound([SILENT_FRAME()]);
          await vi.advanceTimersByTimeAsync(20);
        }
        return !signal.aborted;
      },
    });
    await call.present();
    call.inbound(callerFrames(Array(14).fill(2_000)));
    call.silence();
    const wire = await call.judge();
    wire.message(judged("confirm"));
    wire.message(heard("好", true));
    wire.message(turnComplete);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(decisions(calls)).toEqual(["confirm"]);
  });
});
