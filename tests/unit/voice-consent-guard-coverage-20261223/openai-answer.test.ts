import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  callerFrames,
  decisions,
  fakeApi,
  pass,
  PROPOSAL,
  settle,
  useVoiceTimers,
  type ApiCall,
} from "../voice-confirm-reject-misheard-20261223/harness";
import {
  openAiAnswer,
  startOpenAiCall,
  type OpenAiCall,
  type OpenAiWire,
} from "./openai-call";

const REASK = "CONFIRMATION_ANSWER_DISCARDED";
const LIMIT = "CONFIRMATION_ANSWER_RETRY_LIMIT";

let call: OpenAiCall;
let logged: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  useVoiceTimers();
  logged = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
});
afterEach(() => {
  call.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function start(
  respond?: Parameters<typeof fakeApi>[0],
  options?: Parameters<typeof startOpenAiCall>[1],
) {
  const { api, calls } = fakeApi(respond);
  call = startOpenAiCall(api, options);
  await call.present();
  return calls;
}
const names = (calls: readonly ApiCall[]) =>
  calls.map(({ toolCall }) => toolCall.name);
const attested = (calls: readonly ApiCall[]) =>
  calls.filter(({ context }) => context.confirmationUtterance);

describe("an explicit consent on the OpenAI path", () => {
  it.each(["好", "好，照這樣。", "對，沒錯", "沒問題，謝謝"])(
    "confirms %s exactly once",
    async (text) => {
      const calls = await start();
      const { callId, wire } = await openAiAnswer(call, "confirm", text);
      expect(decisions(calls)).toEqual(["confirm"]);
      expect(attested(calls)).toHaveLength(1);
      expect(attested(calls)[0]!.context.confirmationUtterance).toMatchObject({
        startedAfterPlaybackSeq: 1,
        echoFiltered: true,
        providerCallId: callId,
      });
      expect(call.output(callId)).toMatchObject({
        outcome: "ok",
        data: { receipt_status: "succeeded" },
      });
      expect(wire.closed).toBe(true);
      call.say();
      await pass(120_000);
      expect(decisions(calls)).toEqual(["confirm"]);
      expect(names(calls)).not.toContain("request_handoff");
      expect(call.told()).not.toContain(REASK);
    },
  );

  it.each([500, 2_000, 5_000])(
    "waits %i ms for the transcript, and confirms only then",
    async (delay) => {
      const calls = await start();
      call.say();
      const judgment = await call.judgment();
      judgment.decide("confirm");
      await pass(delay);
      expect(decisions(calls)).toEqual([]);
      judgment.hear("好");
      await pass(100);
      expect(decisions(calls)).toEqual(["confirm"]);
    },
  );

  it("transcribes the very audio that was judged, on a connection of its own", async () => {
    await start();
    // Past the time in which an echo of the summary could still return.
    await pass(1_500);
    // A quiet onset, the syllable at full level, and its quiet end.
    call.inbound(callerFrames([120, 150, 200]));
    call.say([...Array(12).fill(2_000), 300, 150]);
    const { wire, request } = await call.judgment();
    wire.open();
    const [setup, append, commit, ...rest] = wire.sent;
    expect(rest).toEqual([]);
    expect(setup).toMatchObject({
      type: "session.update",
      session: {
        type: "realtime",
        audio: {
          input: {
            format: { type: "audio/pcmu" },
            turn_detection: null,
            transcription: { model: "gpt-transcribe", languages: ["zh"] },
          },
        },
      },
    });
    expect(append).toEqual({
      type: "input_audio_buffer.append",
      audio: request.input[0].content[0].audio,
    });
    expect(commit).toEqual({ type: "input_audio_buffer.commit" });
    // The three quiet packets before the onset are part of both.
    expect(Buffer.from(append!.audio, "base64").subarray(0, 480)).toEqual(
      Buffer.concat(callerFrames([120, 150, 200])),
    );
    expect(wires(call)).toHaveLength(2);
    expect(wire).not.toBe(call.main);
  });
});
const wires = ({ wires }: OpenAiCall): readonly OpenAiWire[] => wires;

describe("an OpenAI model that takes a refusal for consent", () => {
  it.each([
    // refusals
    "不要，先不用",
    "不要",
    "不用",
    "先不要",
    "取消",
    "算了",
    "不同意",
    "不可以",
    // corrections
    "不對",
    "不對，改成下午三點",
    "好，但是時間不對",
    "可以，不過改成明天",
    // questions
    "好嗎",
    "是不是？",
    "可以嗎？",
    "多少錢",
    // taken back, or unclear
    "好，不要",
    "好像不對",
    "要",
    "嗯",
    "我想一下",
  ])("never confirms %s, and asks again", async (text) => {
    const calls = await start();
    const { callId } = await openAiAnswer(call, "confirm", text);
    expect(decisions(calls)).toEqual(["unclear"]);
    expect(attested(calls)).toEqual([]);
    expect(call.output(callId)?.data.receipt_status).toBeUndefined();
    expect(call.told()).toEqual([REASK]);
    expect(call.requested("prompt_ref")).toHaveLength(1);
  });

  it.each(["reject", "correct", "unclear"] as const)(
    "never raises %s to a consent because consent was transcribed",
    async (decision) => {
      const calls = await start();
      await openAiAnswer(call, decision, "好，照這樣");
      expect(decisions(calls)).toEqual([decision]);
      expect(attested(calls)).toEqual([]);
    },
  );

  it("records the refusal the caller repeats", async () => {
    const calls = await start();
    await openAiAnswer(call, "confirm", "不要，先不用");
    await openAiAnswer(call, "reject", "不要");
    expect(decisions(calls)).toEqual(["unclear", "reject"]);
    await pass(120_000);
    expect(names(calls)).not.toContain("request_handoff");
  });

  it("accepts a clear consent after the question was repeated", async () => {
    const calls = await start();
    await openAiAnswer(call, "confirm", "要");
    await call.repeatQuestion();
    await openAiAnswer(call, "confirm", "好，照這樣");
    expect(decisions(calls)).toEqual(["unclear", "confirm"]);
    expect(attested(calls)).toHaveLength(1);
  });

  it("hands over to a person when every answer stays unusable", async () => {
    const calls = await start();
    for (let i = 0; i < 3; i++) {
      await openAiAnswer(call, "confirm", "不要");
      await call.repeatQuestion();
    }
    await pass(120_000);
    expect(decisions(calls)).toEqual(["unclear", "unclear", "unclear"]);
    expect(call.told().filter((tag) => tag === REASK)).toHaveLength(2);
    expect(call.told()).toContain(LIMIT);
    expect(names(calls).filter((name) => name === "request_handoff")).toEqual([
      "request_handoff",
    ]);
    expect(attested(calls)).toEqual([]);
  });
});

describe("an answer without a transcript that belongs to it", () => {
  const committed = (item_id: unknown) => ({
    type: "input_audio_buffer.committed",
    item_id,
  });
  const completed = (item_id: string | undefined, transcript: unknown) => ({
    type: "conversation.item.input_audio_transcription.completed",
    item_id,
    content_index: 0,
    transcript,
  });
  it.each<[string, (wire: OpenAiWire) => void]>([
    ["the transcription never connects", () => {}],
    ["nothing is ever transcribed", (wire) => wire.open()],
    [
      "the audio is accepted, but never transcribed",
      (wire) => {
        wire.open();
        wire.message(committed("a"));
      },
    ],
    ["the connection closes", (wire) => wire.close()],
    [
      "the connection closes before the text",
      (wire) => {
        wire.open();
        wire.message(committed("a"));
        wire.close();
      },
    ],
    [
      "transcription fails",
      (wire) => {
        wire.open();
        wire.message(committed("a"));
        wire.message({
          type: "conversation.item.input_audio_transcription.failed",
          item_id: "a",
          content_index: 0,
          error: { type: "transcription_error", message: "fixture" },
        });
        wire.message(completed("a", "好"));
      },
    ],
    [
      "the provider reports an error",
      (wire) => {
        wire.open();
        wire.message({ type: "error", error: { type: "invalid_request" } });
        wire.message(committed("a"));
        wire.message(completed("a", "好"));
      },
    ],
    [
      "the text belongs to another item",
      (wire) => {
        wire.open();
        wire.message(committed("a"));
        wire.message(completed("b", "好"));
      },
    ],
    [
      "the text comes without an accepted item",
      (wire) => {
        wire.open();
        wire.message(completed("a", "好"));
      },
    ],
    [
      "the text names no item",
      (wire) => {
        wire.open();
        wire.message(committed(undefined));
        wire.message(completed(undefined, "好"));
      },
    ],
    [
      "the audio became two items",
      (wire) => {
        wire.open();
        wire.message(committed("a"));
        wire.message(committed("b"));
        wire.message(completed("a", "好"));
      },
    ],
    [
      "the text is empty",
      (wire) => {
        wire.open();
        wire.message(committed("a"));
        wire.message(completed("a", " "));
      },
    ],
    [
      "the text is no text",
      (wire) => {
        wire.open();
        wire.message(committed("a"));
        wire.message(completed("a", { text: "好" }));
      },
    ],
    [
      "only a partial text arrives",
      (wire) => {
        wire.open();
        wire.message(committed("a"));
        wire.message({
          type: "conversation.item.input_audio_transcription.delta",
          item_id: "a",
          content_index: 0,
          delta: "好",
        });
      },
    ],
  ])("cannot confirm if %s", async (_name, provide) => {
    const calls = await start();
    call.say();
    const judgment = await call.judgment();
    provide(judgment.wire);
    judgment.decide("confirm");
    await pass(6_100);
    expect(decisions(calls)).toEqual(["unclear"]);
    expect(attested(calls)).toEqual([]);
    expect(call.told()).toEqual([REASK]);
    expect(judgment.wire.closed).toBe(true);
  });

  it("does not take a transcript of the call's own input for it", async () => {
    const calls = await start();
    call.say();
    const judgment = await call.judgment();
    call.main.message(completed("spoken_1", "好"));
    judgment.wire.close();
    judgment.decide("confirm");
    await pass(6_100);
    expect(decisions(calls)).toEqual(["unclear"]);
  });

  it("does not use the previous answer's transcript", async () => {
    const calls = await start();
    call.say();
    const first = await call.judgment();
    first.decide("unclear");
    await pass(200);
    await call.repeatQuestion();
    call.say();
    const second = await call.judgment();
    expect(first.wire.closed).toBe(true);
    answerLate(first.wire);
    second.decide("confirm");
    await pass(6_100);
    expect(decisions(calls)).toEqual(["unclear", "unclear"]);
    expect(attested(calls)).toEqual([]);
  });
  const answerLate = (wire: OpenAiWire) => {
    wire.message(committed("a"));
    wire.message(completed("a", "好"));
  };

  it("never transcribes on the connection of the call", async () => {
    const calls = await start(undefined, { sharedSocket: true });
    call.say();
    const judgment = await call.judgment();
    judgment.decide("confirm");
    await pass(6_100);
    expect(decisions(calls)).toEqual(["unclear"]);
    expect(
      call.main.sent.some(({ type }) => type === "input_audio_buffer.commit"),
    ).toBe(false);
  });
});

describe("an OpenAI judgment that never decides", () => {
  it.each<[string, (id: string, metadata: object) => void]>([
    ["ends without a call", (_id, metadata) => call.respond(metadata)],
    ["fails", (_id, metadata) => call.respond(metadata, undefined, "failed")],
    [
      "is refused",
      (event_id) =>
        call.main.message({
          type: "error",
          error: { type: "invalid_request_error", message: "x", event_id },
        }),
    ],
  ])("asks again if it %s", async (_name, end) => {
    const calls = await start();
    call.say();
    const { eventId, request, hear } = await call.judgment();
    hear("好");
    end(eventId, request.metadata);
    await pass(10_100);
    expect(attested(calls)).toEqual([]);
    expect(decisions(calls)).not.toContain("confirm");
    expect(call.told()).toContain(REASK);
  });

  it("attests nothing for a proposal that was not read out", async () => {
    const calls = await start();
    call.say();
    const { hear, decide } = await call.judgment();
    hear("好");
    const callId = decide("confirm", "prop_other");
    await pass(10_100);
    expect(attested(calls)).toEqual([]);
    expect(call.output(callId)?.outcome).not.toBe("ok");
    expect(call.told()).toContain(REASK);
  });

  it("does not let a consent given before the repeated question confirm", async () => {
    const calls = await start();
    call.say();
    const { request } = await call.judgment();
    call.respond(request.metadata);
    await pass(200);
    // Not yet asked again: this may still answer something else.
    await openAiAnswer(call, "confirm", "好");
    expect(attested(calls)).toEqual([]);
    await call.repeatQuestion();
    await openAiAnswer(call, "confirm", "好");
    expect(decisions(calls).at(-1)).toBe("confirm");
    expect(attested(calls)).toHaveLength(1);
  });
});

describe("a caller who goes on while the answer is judged", () => {
  it.each([
    ["at full level", Array(14).fill(2_000)],
    ["quietly", Array(8).fill(150)],
  ])("does not confirm when more follows %s", async (_name, levels) => {
    const calls = await start();
    call.say();
    const judgment = await call.judgment();
    judgment.decide("confirm");
    await pass(200);
    call.inbound(callerFrames(levels));
    call.silence();
    judgment.hear("好");
    await pass(3_000);
    expect(attested(calls)).toEqual([]);
    expect(decisions(calls)).not.toContain("confirm");
  });
});

describe("the transcript of an OpenAI answer", () => {
  const SECRET = "不要，我的電話是零九一二";
  it("reaches neither the logs, the API nor the dialogue", async () => {
    const calls = await start();
    await openAiAnswer(call, "confirm", SECRET);
    await openAiAnswer(call, "confirm", null);
    await pass(60_000);
    const everything = JSON.stringify([
      calls,
      call.wires.map(({ sent }) => sent),
      logged.flatMap((spy) => spy.mock.calls),
    ]);
    expect(everything).toContain(PROPOSAL);
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain("零九一二");
  });

  it("is given up when the caller hangs up", async () => {
    const calls = await start();
    call.say();
    const { wire, decide } = await call.judgment();
    decide("confirm");
    wire.open();
    call.hangUp();
    await settle();
    expect(wire.closed).toBe(true);
    expect(call.main.closed).toBe(true);
    const connections = call.wires.length;
    await pass(60_000);
    expect(call.wires).toHaveLength(connections);
    expect(attested(calls)).toEqual([]);
    expect(decisions(calls)).toEqual([]);
  });
});
