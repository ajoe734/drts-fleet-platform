import type { VoiceToolExecutionResult } from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answer,
  callerFrames,
  decisions,
  fakeApi,
  heard,
  judged,
  pass,
  promptFrames,
  repeatQuestion,
  settle,
  startCall,
  turnComplete,
  useVoiceTimers,
  withLatency,
  type ApiCall,
  type Call,
} from "./harness";

let call: Call;
beforeEach(() => void useVoiceTimers());
afterEach(() => {
  call.close();
  vi.useRealTimers();
});

async function start(respond?: Parameters<typeof fakeApi>[0]) {
  const { api, calls } = fakeApi(respond);
  call = startCall(api);
  await call.present();
  return calls;
}
const REASK = "CONFIRMATION_ANSWER_DISCARDED";
const LIMIT = "CONFIRMATION_ANSWER_RETRY_LIMIT";
const names = (calls: readonly ApiCall[]) =>
  calls.map(({ toolCall }) => toolCall.name);
const attested = (calls: readonly ApiCall[]) =>
  calls.filter(({ context }) => context.confirmationUtterance);
const say = () => {
  call.inbound(callerFrames(Array(14).fill(2_000)));
  call.silence();
};
/** The main model goes on speaking. If it stayed silent instead, the guard of
 * VOICE-SILENT-CALL-GUARD-20261224 would rightly prompt it, then hand over. */
async function converse(ms: number) {
  for (let done = 0; done < ms; done += 5_000) {
    call.speak(1_000);
    await pass(5_000);
  }
}

describe("an explicit consent", () => {
  const decision = judged("confirm");
  const text = heard("好，照這樣。", true);
  it.each([
    ["decision, transcript, end", [decision, text, turnComplete]],
    ["decision, end, transcript", [decision, turnComplete, text]],
    ["transcript, decision, end", [text, decision, turnComplete]],
    [
      "a transcript without an end marker",
      [decision, turnComplete, heard("好，"), heard("照這樣")],
    ],
    [
      "a top-level transcript",
      [decision, turnComplete, { inputTranscription: { text: "好" } }],
    ],
  ])("confirms once when the provider sends %s", async (_name, messages) => {
    const calls = await start();
    say();
    const wire = await call.judge();
    for (const message of messages) wire.message(message);
    await pass(3_000);
    const responses = calls.filter(
      ({ toolCall }) => toolCall.name === "respond_to_confirmation",
    );
    expect(responses).toHaveLength(1);
    expect(responses[0]!.toolCall.args).toMatchObject({ decision: "confirm" });
    expect(responses[0]!.context.sourceUtteranceRefs).toHaveLength(1);
    expect(responses[0]!.context.confirmationUtterance).toMatchObject({
      sourceUtteranceRef: responses[0]!.context.sourceUtteranceRefs[0],
      startedAfterPlaybackSeq: 1,
      echoFiltered: true,
    });
    expect(wire.sent.at(-1)?.toolResponse.functionResponses).toHaveLength(1);
    expect(call.spoken()).toEqual(["CONFIRMATION_RESULT"]);

    // Neither more speech nor a long call repeats it or asks again.
    say();
    await converse(120_000);
    expect(decisions(calls)).toEqual(["confirm"]);
    expect(names(calls)).not.toContain("request_handoff");
    expect(call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
  });

  it("ignores a second decision on the same answer", async () => {
    const calls = await start();
    say();
    const wire = await call.judge();
    wire.message(heard("好", true));
    wire.message(judged("confirm"));
    wire.message(judged("confirm", undefined, "d2"));
    wire.message(turnComplete);
    await pass(3_000);
    expect(decisions(calls).length).toBeLessThanOrEqual(1);
  });

  it("still reports the booking if the provider drops the decision meanwhile", async () => {
    let finish!: () => void;
    const calls = await start(({ toolCall }, result) =>
      toolCall.name === "respond_to_confirmation"
        ? new Promise((resolve) => (finish = () => resolve(result)))
        : undefined,
    );
    say();
    const wire = await call.judge();
    wire.message(judged("confirm"));
    wire.message(heard("好", true));
    await pass(3_000);
    expect(decisions(calls)).toEqual(["confirm"]);
    wire.close();
    finish();
    await converse(60_000);
    expect(call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
    expect(call.texts().at(-1)).toContain("receipt_status");
  });
});

describe("a model that hears a refusal as consent", () => {
  it.each([
    "不要，先不用",
    "不要",
    "不用",
    "先不要",
    "取消",
    "不對",
    "不對，改成下午三點",
    "好，但是時間不對",
    "要",
    "好嗎",
    "",
    null,
  ])("never confirms when %s was heard", async (text) => {
    const calls = await start();
    await answer(call, "confirm", text);
    expect(decisions(calls)).toEqual(["unclear"]);
    expect(attested(calls)).toEqual([]);
    expect(call.spoken()).toEqual([REASK]);
  });

  it.each([
    ["a later correction", heard("好"), heard("，不要")],
    ["text after the end marker", heard("好", true), heard("，不要", true)],
  ])("waits for %s", async (_name, first, second) => {
    const calls = await start();
    say();
    const wire = await call.judge();
    wire.message(judged("confirm"));
    wire.message(turnComplete);
    wire.message(first);
    await pass(150);
    expect(decisions(calls)).toEqual([]);
    wire.message(second);
    await pass(3_000);
    expect(decisions(calls)).toEqual(["unclear"]);
  });

  // Review of e78083b0a: a pause of 800 ms counted as the end of the text.
  it.each([500, 900, 1_500, 2_400])(
    "waits %i ms for the rest of a transcript without an end marker",
    async (gap) => {
      const calls = await start();
      say();
      const wire = await call.judge();
      wire.message(judged("confirm"));
      wire.message(turnComplete);
      wire.message(heard("好"));
      await pass(gap);
      expect(decisions(calls)).toEqual([]);
      wire.message(heard("，不要"));
      await pass(3_000);
      expect(decisions(calls)).toEqual(["unclear"]);
      expect(attested(calls)).toEqual([]);
      expect(call.spoken()).toEqual([REASK]);
    },
  );

  it.each([
    [1_600, "confirm"],
    [1_800, "unclear"],
  ] as const)(
    "without an end marker, text that arrives after %i ms counts as %s",
    async (delay, decision) => {
      const calls = await start();
      say();
      const wire = await call.judge();
      wire.message(judged("confirm"));
      wire.message(turnComplete);
      await pass(delay);
      wire.message(heard("好"));
      await pass(2_400 - delay);
      expect(decisions(calls)).toEqual([]);
      await pass(200);
      expect(decisions(calls)).toEqual([decision]);
    },
  );

  it.each(["reject", "correct", "unclear"] as const)(
    "never raises %s because consent was transcribed",
    async (decision) => {
      const calls = await start();
      await answer(call, decision, "好，照這樣");
      expect(decisions(calls)).toEqual([decision]);
      expect(call.spoken()).toEqual([
        decision === "unclear" ? REASK : "CONFIRMATION_RESULT",
      ]);
    },
  );

  it("records the caller's repeated refusal", async () => {
    const calls = await start();
    await answer(call, "confirm", "不要，先不用");
    await answer(call, "reject", "不要");
    expect(decisions(calls)).toEqual(["unclear", "reject"]);
    expect(call.spoken()).toEqual([REASK, "CONFIRMATION_RESULT"]);
    await converse(120_000);
    expect(names(calls)).not.toContain("request_handoff");
  });

  it("accepts a clear consent after being asked again", async () => {
    const calls = await start();
    await answer(call, "confirm", "要");
    await repeatQuestion(call);
    await answer(call, "confirm", "好，照這樣");
    expect(decisions(calls)).toEqual(["unclear", "confirm"]);
    expect(attested(calls)).toHaveLength(1);
  });
});

const refused =
  (
    error_code: NonNullable<VoiceToolExecutionResult["error_code"]>,
  ): Parameters<typeof fakeApi>[0] =>
  ({ toolCall }, result) =>
    toolCall.name === "respond_to_confirmation"
      ? Promise.resolve({
          tool: toolCall.name,
          outcome: "rejected",
          error_code,
          error_message: "refused",
          correlation_ref: result.correlation_ref,
          data: {},
        })
      : undefined;

// The offline reproduction of paid run 51408490862: the API needs three
// requests of 8 ms, and the judgment ends its turn before the last one.
describe.each([3, 5, 10, 15])(
  "a judgment that ends its turn %i ms after the decision",
  (gap) => {
    async function slowCall(respond?: Parameters<typeof fakeApi>[0]) {
      const { api, calls } = fakeApi(respond);
      const delayed = withLatency(api, 8);
      call = startCall(delayed.api);
      await call.present();
      delayed.latency.slow = true;
      return calls;
    }
    async function judgeWithGap(
      decision: "confirm" | "reject" | "correct" | "unclear",
      text: string,
      order: "before" | "after" = "before",
    ) {
      say();
      const wire = await call.judge();
      if (order === "before") {
        // Let the transcript settle, so the turn ends while the API is asked.
        wire.message(heard(text, true));
        await pass(300);
      }
      wire.message(judged(decision));
      await pass(gap);
      expect(wire.closed).toBe(false);
      wire.message(turnComplete);
      if (order === "after") wire.message(heard(text, true));
      await pass(3_000);
      return wire;
    }

    it.each(["before", "after"] as const)(
      "confirms a genuine consent once, transcribed %s the decision",
      async (order) => {
        const calls = await slowCall();
        const wire = await judgeWithGap("confirm", "好，照這樣", order);
        expect(decisions(calls)).toEqual(["confirm"]);
        expect(attested(calls)).toHaveLength(1);
        expect(attested(calls)[0]!.context.sourceUtteranceRefs).toHaveLength(1);
        expect(wire.sent.at(-1)?.toolResponse.functionResponses).toHaveLength(
          1,
        );
        expect(call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
        await converse(120_000);
        expect(decisions(calls)).toEqual(["confirm"]);
        expect(call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
      },
    );

    it.each([
      ["a refusal", "reject", "不要，先不用", "CONFIRMATION_RESULT"],
      ["a correction", "correct", "改成下午三點", "CONFIRMATION_RESULT"],
      ["an unclear answer", "unclear", "我想一下", REASK],
    ] as const)(
      "never confirms %s, and tells the main dialogue",
      async (_name, decision, text, told) => {
        const calls = await slowCall();
        await judgeWithGap(decision, text);
        expect(decisions(calls)).toEqual([decision]);
        expect(attested(calls)).toEqual([]);
        expect(call.spoken()).toEqual([told]);
      },
    );

    it.each(["before", "after"] as const)(
      "never confirms a refusal misjudged as consent, transcribed %s it",
      async (order) => {
        const calls = await slowCall();
        await judgeWithGap("confirm", "不要，先不用", order);
        expect(decisions(calls)).toEqual(["unclear"]);
        expect(attested(calls)).toEqual([]);
        expect(call.spoken()).toEqual([REASK]);
      },
    );

    it("tells the main dialogue to ask again if the API refuses it", async () => {
      const calls = await slowCall(refused("CONFIRMATION_SOURCE_AMBIGUOUS"));
      for (let i = 0; i < 3; i++) await judgeWithGap("confirm", "好");
      expect(call.spoken()).toEqual([REASK, REASK, LIMIT]);
      await judgeWithGap("confirm", "好");
      expect(names(calls).at(-1)).toBe("request_handoff");
      expect(call.spoken().slice(3)).toEqual([
        "CONFIRMATION_HANDOFF_REQUESTED",
      ]);
    });

    it("relays an API refusal that asking again cannot resolve", async () => {
      await slowCall(refused("PROPOSAL_EXPIRED"));
      await judgeWithGap("confirm", "好");
      expect(call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
      expect(call.texts().at(-1)).toContain("PROPOSAL_EXPIRED");
    });
  },
);

// Review of a0129f5b5: 不要, a pause, then 好，謝謝 stored a callback, because
// each part was judged on its own and the first one had no result.
describe("a refusal without a result, then a consent", () => {
  const level = (rms: number, packets: number) =>
    callerFrames(Array(packets).fill(rms));
  const refuse = (rms = 2_000, packets = 20) => {
    call.inbound(level(rms, packets));
    call.silence();
  };
  /** A real pause: its packets arrive one by one. The first 320 ms of it
   * have already been delivered. */
  async function pause(ms: number) {
    for (let done = 320; done < ms; done += 20) {
      call.silence(1);
      await pass(20);
    }
  }
  async function consent() {
    say();
    const wire = await call.judge();
    wire.message(judged("confirm"));
    wire.message(heard("好，謝謝", true));
    wire.message(turnComplete);
    await pass(3_000);
  }
  const states: Record<string, () => Promise<unknown>> = {
    "is still being judged": async () => refuse(),
    "is being judged as 不要": async () => {
      refuse();
      const wire = await call.judge();
      wire.message(judged("confirm"));
      wire.message(heard("不要"));
      await settle();
    },
    "was lowered to unclear": async () => {
      refuse();
      const wire = await call.judge();
      wire.message(judged("confirm"));
      wire.message(heard("不要，先不用", true));
      wire.message(turnComplete);
      await pass(300);
      expect(call.spoken()).toEqual([REASK]);
    },
    "took longer than 8 s": async () => {
      refuse(2_000, 450);
      expect(call.spoken()).toEqual([REASK]);
    },
    "lost its judgment": async () => {
      refuse();
      const wire = await call.judge();
      wire.message(heard("不要", true));
      wire.close();
      await settle();
      expect(call.spoken()).toEqual([REASK]);
    },
    "was never judged in time": async () => {
      refuse();
      await call.judge();
      await pass(10_000);
      expect(call.spoken()).toEqual([REASK]);
    },
    "stayed at 380 RMS": async () => refuse(380, 12),
    "stayed at 250 RMS": async () => refuse(250, 12),
    "stayed at 150 RMS": async () => refuse(150, 12),
    // The shortest and quietest one measured: a fast 不. See README.md.
    "was a single quiet 不": async () => refuse(100, 5),
  };

  describe.each(Object.keys(states))("that %s", (state) => {
    it.each([320, 400, 600, 1_000, 2_000, 5_000])(
      "never confirms after a pause of %i ms, until the question was repeated",
      async (gap) => {
        const calls = await start();
        await states[state]!();
        await pause(gap);
        await consent();
        expect(attested(calls)).toEqual([]);
        expect(decisions(calls)).not.toContain("confirm");
        expect(call.spoken().at(-1)).toBe(REASK);

        await repeatQuestion(call);
        await consent();
        expect(attested(calls)).toHaveLength(1);
        expect(decisions(calls).at(-1)).toBe("confirm");
        await converse(120_000);
        expect(decisions(calls).filter((d) => d === "confirm")).toHaveLength(1);
        expect(names(calls)).not.toContain("request_handoff");
      },
    );
  });

  it("never confirms if the API did not take the refusal", async () => {
    let failing = true;
    const calls = await start(({ toolCall }) =>
      toolCall.name === "respond_to_confirmation" && failing
        ? Promise.reject(new Error("offline"))
        : undefined,
    );
    await answer(call, "reject", "不要");
    failing = false;
    await consent();
    expect(decisions(calls)).toEqual(["reject", "unclear"]);
    expect(attested(calls)).toEqual([]);
  });

  it.each([
    ["before the summary is armed", 2_000],
    ["over its last words and beyond", 1_960],
  ])("counts a quiet refusal %s", async (_name, played) => {
    const { api, calls } = fakeApi();
    call = startCall(api, {
      async beforeArm(current) {
        await vi.advanceTimersByTimeAsync(played);
        for (const frame of level(250, 12)) {
          current.inbound([frame]);
          await vi.advanceTimersByTimeAsync(20);
        }
        current.silence();
      },
    });
    await call.present();
    await consent();
    expect(decisions(calls)).toEqual(["unclear"]);
  });

  it("counts speech that began without a pause after a dropped answer", async () => {
    const calls = await start();
    call.inbound(level(2_000, 401));
    expect(call.spoken()).toEqual([]);
    call.silence(5);
    call.inbound(level(2_000, 12));
    call.silence();
    expect(call.spoken()).toEqual([REASK]);
    await consent();
    expect(attested(calls)).toEqual([]);
  });

  it.each([
    ["still being judged", 0],
    ["waiting for its transcript", 1],
  ])(
    "does not confirm if 不要 follows quietly while 好 is %s",
    async (_s, n) => {
      const calls = await start();
      say();
      const wire = await call.judge();
      if (n) wire.message(judged("confirm"));
      await settle();
      call.inbound(level(250, 12));
      call.silence();
      if (!n) wire.message(judged("confirm"));
      wire.message(heard("好", true));
      wire.message(turnComplete);
      await pass(3_000);
      expect(decisions(calls)).toEqual(["unclear"]);
      expect(attested(calls)).toEqual([]);
      expect(call.spoken()).toEqual([REASK]);
    },
  );

  it("ends with a transfer if the caller never waits for the question", async () => {
    const calls = await start();
    refuse();
    for (let i = 0; i < 4; i++) await consent();
    expect(attested(calls)).toEqual([]);
    expect(call.spoken()).toEqual([
      REASK,
      REASK,
      LIMIT,
      "CONFIRMATION_HANDOFF_REQUESTED",
    ]);
  });

  describe("only counts a question that was heard in full", () => {
    async function asked() {
      const calls = await start();
      await answer(call, "confirm", "不要");
      expect(call.spoken()).toEqual([REASK]);
      return calls;
    }
    it.each<[string, () => Promise<unknown>]>([
      [
        "still playing",
        async () => {
          call.speak(1_000);
          await pass(900);
        },
      ],
      [
        "not finished by the model",
        async () => {
          call.speak(1_000, null);
          await pass(1_000);
        },
      ],
      [
        "interrupted by the caller",
        async () => {
          call.speak(1_000);
          await pass(500);
          call.inbound(level(2_000, 2));
          call.silence();
          await pass(1_000);
        },
      ],
      [
        "followed by another quiet refusal",
        async () => {
          await repeatQuestion(call);
          refuse(250, 12);
        },
      ],
      [
        "spoken over by a quiet refusal",
        async () => {
          call.speak(1_000);
          await pass(500);
          refuse(250, 12);
          await pass(1_000);
        },
      ],
    ])("not one %s", async (_name, act) => {
      const calls = await asked();
      await act();
      await consent();
      expect(attested(calls)).toEqual([]);
      expect(decisions(calls)).not.toContain("confirm");
    });

    it("not a reply that was already being spoken when it was requested", async () => {
      const calls = await start();
      refuse();
      const wire = await call.judge();
      call.speak(500, null);
      wire.message(judged("confirm"));
      wire.message(heard("不要", true));
      wire.message(turnComplete);
      await pass(300);
      expect(call.spoken()).toEqual([REASK]);
      call.speak(500);
      await pass(1_500);
      await consent();
      expect(attested(calls)).toEqual([]);
      // The next turn is the question.
      await repeatQuestion(call);
      await consent();
      expect(attested(calls)).toHaveLength(1);
    });

    it("but does not wait for a late end of the turn", async () => {
      const calls = await asked();
      call.speak(1_000, { serverContent: { generationComplete: true } });
      await pass(1_000);
      await consent();
      expect(decisions(calls)).toEqual(["unclear", "confirm"]);
      expect(attested(calls)).toHaveLength(1);
    });

    it("and keeps it while the model is asked to repeat it again", async () => {
      const calls = await asked();
      await repeatQuestion(call);
      await pass(8_000);
      expect(call.spoken()).toEqual([REASK, REASK]);
      await consent();
      expect(decisions(calls)).toEqual(["unclear", "confirm"]);
    });
  });

  it.each([
    ["a click below the VAD threshold", 390, 1],
    ["a breath shorter than a syllable", 250, 4],
    ["a murmur below 64 RMS", 50, 30],
  ])("still confirms a consent after %s", async (_name, rms, packets) => {
    const calls = await start();
    call.inbound(level(rms, packets));
    call.silence();
    await consent();
    expect(decisions(calls)).toEqual(["confirm"]);
    expect(attested(calls)).toHaveLength(1);
  });

  it("asks only for consent to the summary", async () => {
    await start();
    await answer(call, "confirm", "不要");
    const prompt = call.texts().find((text) => text.startsWith(`[${REASK}]`));
    expect(prompt).toContain("只問一個問題：是否同意剛才覆誦的內容");
    expect(prompt).toContain("不得改問是否取消、更改");
  });
});

describe("a decision that cannot be used", () => {
  it.each(["CONFIRMATION_SOURCE_AMBIGUOUS", "NEWER_INPUT_PENDING"] as const)(
    "asks again a bounded number of times after %s, then transfers",
    async (code) => {
      const calls = await start(refused(code));
      for (let i = 0; i < 3; i++) await answer(call, "confirm", "好");
      expect(call.spoken()).toEqual([REASK, REASK, LIMIT]);
      expect(names(calls)).not.toContain("request_handoff");
      await answer(call, "unclear");
      expect(names(calls).at(-1)).toBe("request_handoff");
      expect(call.spoken().slice(3)).toEqual([
        "CONFIRMATION_HANDOFF_REQUESTED",
      ]);
      const count = calls.length;
      await pass(120_000);
      expect(calls).toHaveLength(count);
      expect(call.spoken()).toHaveLength(4);
    },
  );

  it("never waits in silence if the caller stops answering", async () => {
    const calls = await start();
    // Paid run 51408490862: a refusal judged as consent, then 33 s of silence.
    await answer(call, "confirm", "不要，先不用");
    // The model repeats the question each time. If it did not, the caller
    // would get a human sooner (VOICE-SILENT-CALL-GUARD-20261224).
    expect(call.spoken()).toEqual([REASK]);
    await repeatQuestion(call);
    await pass(8_000);
    expect(call.spoken()).toEqual([REASK, REASK]);
    await repeatQuestion(call);
    await pass(8_000);
    expect(call.spoken()).toEqual([REASK, REASK, LIMIT]);
    await repeatQuestion(call);
    await pass(8_000);
    expect(call.spoken().at(-1)).toBe("CONFIRMATION_HANDOFF_REQUESTED");
    expect(names(calls).filter((name) => name === "request_handoff")).toEqual([
      "request_handoff",
    ]);
    expect(decisions(calls)).toEqual(["unclear"]);
  });

  it("tells the caller if no transfer is possible", async () => {
    await start(({ toolCall }, result) =>
      toolCall.name === "request_handoff"
        ? Promise.reject(new Error("offline"))
        : toolCall.name === "respond_to_confirmation"
          ? Promise.resolve({ ...result, data: { decision_status: "unclear" } })
          : undefined,
    );
    for (let i = 0; i < 4; i++) await answer(call, "unclear");
    expect(call.spoken().at(-1)).toBe("CONFIRMATION_HANDOFF_UNAVAILABLE");
  });

  it.each([
    ["ends its turn without a decision", 0],
    ["closes the connection", 1],
    ["never replies", 2],
  ])("asks again when the judgment %s", async (_name, kind) => {
    const calls = await start();
    say();
    const wire = await call.judge();
    if (kind === 0) wire.message(turnComplete);
    if (kind === 1) wire.close();
    await pass(kind === 2 ? 10_000 : 0);
    expect(call.spoken()).toEqual([REASK]);
    expect(decisions(calls)).toEqual([]);
    await repeatQuestion(call);
    await answer(call, "confirm", "好");
    expect(decisions(calls)).toEqual(["confirm"]);
  });

  it("does not take consent to a transfer as consent to the booking", async () => {
    const calls = await start();
    for (let i = 0; i < 3; i++) await answer(call, "unclear");
    expect(call.spoken().at(-1)).toBe(LIMIT);
    await answer(call, "confirm", "好");
    expect(decisions(calls)).toEqual([
      "unclear",
      "unclear",
      "unclear",
      "unclear",
    ]);
    expect(attested(calls)).toEqual([]);
  });

  it("does not confirm another proposal", async () => {
    const calls = await start();
    await answer(call, "confirm", "好", "prop_other");
    expect(attested(calls)).toEqual([]);
    expect(call.spoken()).toEqual([REASK]);
  });

  it("lets newer speech replace a judgment still waiting for its transcript", async () => {
    const calls = await start();
    say();
    const first = await call.judge();
    first.message(judged("confirm"));
    await pass(0);
    say();
    first.message(heard("好", true));
    const second = await call.judge();
    second.message(judged("reject"));
    second.message(turnComplete);
    await pass(3_000);
    expect(attested(calls)).toEqual([]);
    expect(decisions(calls)).not.toContain("confirm");
    expect(decisions(calls).at(-1)).toBe("reject");
  });

  it("asks for a new summary once this one has expired", async () => {
    const calls = await start();
    await answer(call, "unclear");
    await pass(1);
    vi.setSystemTime(Date.now() + 200_000);
    await pass(8_000);
    expect(call.spoken()).toEqual([REASK, "CONFIRMATION_RESULT"]);
    expect(call.texts().at(-1)).toContain("PROPOSAL_EXPIRED");
    expect(attested(calls)).toEqual([]);
  });

  describe("once the repeated question no longer fits the echo reference", () => {
    // The reference holds 30 s: a 26 s summary leaves no room for a reask.
    async function overflow() {
      const { api, calls } = fakeApi();
      call = startCall(api, {
        prompt: promptFrames(1_300),
        // The PBX reports the end of the playout, not of the hand-over.
        beforeArm: () => pass(26_000),
      });
      await call.present();
      await answer(call, "confirm", "要");
      expect(call.spoken()).toEqual([REASK]);
      const before = call.played.length;
      call.speak(5_000);
      await pass(5_000);
      expect(call.played.length).toBeGreaterThan(before);
      return calls;
    }

    it("still does not wait in silence", async () => {
      const calls = await overflow();
      await pass(8_000);
      expect(call.spoken()).toEqual([REASK, LIMIT]);
      call.speak(3_000);
      await pass(11_000);
      expect(call.spoken()).toEqual([
        REASK,
        LIMIT,
        "CONFIRMATION_HANDOFF_REQUESTED",
      ]);
      expect(names(calls).at(-1)).toBe("request_handoff");
      expect(decisions(calls)).toEqual(["unclear"]);
      await pass(120_000);
      expect(call.spoken()).toHaveLength(3);
    });

    it("leaves the call to the main dialogue once it replies", async () => {
      const calls = await overflow();
      say();
      call.speak(2_000);
      await converse(120_000);
      expect(call.spoken()).toEqual([REASK]);
      expect(names(calls)).not.toContain("request_handoff");
    });

    it("accepts a clear consent to a repeated summary", async () => {
      const calls = await overflow();
      await pass(8_000);
      expect(call.spoken()).toEqual([REASK, LIMIT]);
      await call.present();
      await answer(call, "confirm", "好");
      expect(decisions(calls)).toEqual(["unclear", "confirm"]);
      expect(attested(calls)).toHaveLength(1);
      await converse(120_000);
      expect(names(calls)).not.toContain("request_handoff");
    });
  });
});
