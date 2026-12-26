import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import { ConfirmationEchoReference } from "../../../apps/voice-media-worker/src/media/confirmation-echo-reference";
import {
  callerFrames,
  decisions,
  fakeApi,
  heard,
  judged,
  judgedAudio,
  repeatQuestion,
  settle,
  SILENT_FRAME,
  startCall,
  turnComplete,
  useVoiceTimers,
  type Call,
} from "../voice-confirm-reject-misheard-20261223/harness";
import { joined, packets, recording, returned, rms } from "./signals";

// Some returns are too short or too blurred to be recognized as our own. The
// real route, session and executor then only take one for a yes if the model
// that judges the sound calls it a confirmation and it is also heard as a yes.
let call: Call;
beforeEach(useVoiceTimers);
afterEach(() => {
  call.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const readback = joined(recording("b03-change"), recording("g01-intersection"));

/** The caller leg while we read back, and in real time after it. */
async function dial() {
  const prompt = packets(pcm16ToMuLaw(readback));
  const { api, calls } = fakeApi();
  const inbound = async (frames: readonly Uint8Array[]) => {
    for (const frame of frames) {
      call.inbound([frame]);
      await vi.advanceTimersByTimeAsync(20);
    }
  };
  const quiet = (ms: number) =>
    inbound(Array.from({ length: ms / 20 }, SILENT_FRAME));
  call = startCall(api, {
    prompt,
    async playAudio(_input, signal, onTransmitted) {
      for (const frame of prompt) onTransmitted?.(frame);
      await quiet(prompt.length * 20);
      return !signal.aborted;
    },
  });
  await quiet(1_000);
  await call.present();
  await quiet(300);
  return {
    calls,
    inbound,
    quiet,
    /** What the model that judges the last sound makes of it. */
    async judge(words: string | null) {
      const wire = await call.judge();
      wire.message(judged("confirm"));
      if (words !== null) wire.message(heard(words, true));
      wire.message(turnComplete);
      await quiet(3_000);
      await settle();
      return wire;
    },
    evidence: () =>
      calls.filter(({ context }) => context.confirmationUtterance).length,
  };
}

/** Five packets of the readback out of a small, hard room. */
function shortReturn(samples = 5 * 160) {
  const quietest = (at: number) =>
    Math.min(
      ...Array.from({ length: samples / 160 }, (_, i) =>
        rms(readback.subarray(at + 160 * i, at + 160 * (i + 1))),
      ),
    );
  let start = 20_000;
  while (quietest(start) < 900) start += 40;
  return packets(
    pcm16ToMuLaw(
      returned({
        source: readback,
        start,
        samples,
        delays: [0, 31],
        gains: [0.8, -0.5],
      }),
    ),
  );
}

/** As if no check of ours had recognized it. */
function missEveryEcho() {
  const reference = ConfirmationEchoReference.prototype;
  const missed = vi
    .spyOn(reference, "checkAnswerPacket")
    .mockReturnValue(false);
  vi.spyOn(reference, "canIsolateAnswer").mockReturnValue(true);
  return missed;
}

describe("a short return that is not recognized as our own", () => {
  // Pieces of what we ask and read back, as a transcription may return them.
  it.each([
    "請",
    "請問",
    "請問正確嗎",
    "正確嗎？",
    "確認嗎",
    "確認本次",
    "如果資料正確",
    "請告訴我確認",
    "是否",
    "對嗎",
    "好嗎",
    "要",
    "上車地點",
    "台北",
    "嗯",
    "",
    null,
  ])("does not confirm when it is judged so and heard as %j", async (words) => {
    const line = await dial();
    const missed = missEveryEcho();
    await line.inbound(shortReturn());
    await line.quiet(400);
    const wire = await line.judge(words);

    expect(missed).toHaveBeenCalled();
    expect(judgedAudio(wire).some((sample) => Math.abs(sample) > 1_000)).toBe(
      true,
    );
    expect(decisions(line.calls)).toEqual(["unclear"]);
    expect(line.evidence()).toBe(0);
    expect(call.spoken()).not.toContain("CONFIRMATION_RESULT");
  });

  // The gap that is left. Words cannot tell our own voice from the caller's if
  // a piece of it sounds like a yes. The README says how often that happens.
  it.each(["好", "對"])(
    "is taken for a yes when it is judged so and heard as %j",
    async (words) => {
      const line = await dial();
      missEveryEcho();
      await line.inbound(shortReturn());
      await line.quiet(400);
      await line.judge(words);

      expect(decisions(line.calls)).toEqual(["confirm"]);
      expect(line.evidence()).toBe(1);
    },
  );

  it("leaves the caller's own yes to confirm after we asked again", async () => {
    const line = await dial();
    missEveryEcho();
    await line.inbound(shortReturn());
    await line.quiet(400);
    await line.judge("請問");
    vi.restoreAllMocks();
    await repeatQuestion(call);
    await line.inbound(callerFrames(Array(14).fill(2_000)));
    await line.quiet(400);
    await line.judge("好");

    expect(decisions(line.calls)).toEqual(["unclear", "confirm"]);
    expect(line.evidence()).toBe(1);
  });
});

describe("the same return with the check in place", () => {
  it("is not judged at all, and we ask again", async () => {
    const line = await dial();
    const check = vi.spyOn(
      ConfirmationEchoReference.prototype,
      "checkAnswerPacket",
    );
    await line.inbound(shortReturn());
    await line.quiet(1_000);

    expect(check.mock.results.some(({ value }) => value !== false)).toBe(true);
    expect(call.wires.slice(1).filter((wire) => !wire.closed)).toEqual([]);
    expect(decisions(line.calls)).not.toContain("confirm");
    expect(line.evidence()).toBe(0);
  });
});

// Too quiet to be an answer, it is only the lead to whatever is loud next. The
// route takes nothing but a definite echo there as a reason not to trust the
// yes that follows, and never asks again because it is unsure.
describe("a quiet return before a sound that is judged a yes", () => {
  const AUDIBLE = 64;
  const quietReturn = (first: number) => {
    const part = readback.subarray(first * 160, (first + 30) * 160);
    const loudest = Math.max(
      ...Array.from({ length: 30 }, (_, i) =>
        rms(part.subarray(i * 160, (i + 1) * 160)),
      ),
    );
    const back = packets(
      pcm16ToMuLaw(part.map((x) => Math.round((330 * x) / loudest))),
    );
    while (rms(muLawToPcm16(back.at(-1)!)) < AUDIBLE) back.pop();
    return back;
  };

  // Each has pauses of 60 ms and more. Comparing the turn at the first of them
  // left it unsure, and what had been heard until then was forgotten.
  it.each([104, 146])(
    "does not confirm: from packet %i of the readback",
    async (first) => {
      const line = await dial();
      await line.quiet(800);
      const check = vi.spyOn(
        ConfirmationEchoReference.prototype,
        "checkAnswerPacket",
      );
      await line.inbound(quietReturn(first));
      const lead = check.mock.calls.map(([, , , left]) => left);
      const verdicts = check.mock.results.map(({ value }) => value);
      await line.inbound(callerFrames(Array(8).fill(2_000)));
      await line.quiet(400);
      await line.judge("好");

      expect(decisions(line.calls)).toEqual(["unclear"]);
      expect(line.evidence()).toBe(0);
      expect(new Set(lead)).toEqual(new Set([Infinity]));
      expect(verdicts).toContain(true);
    },
  );

  it("leaves the same yes to confirm without it", async () => {
    const line = await dial();
    await line.quiet(800);
    await line.inbound(callerFrames(Array(8).fill(2_000)));
    await line.quiet(400);
    await line.judge("好");

    expect(decisions(line.calls)).toEqual(["confirm"]);
    expect(line.evidence()).toBe(1);
  });
});
