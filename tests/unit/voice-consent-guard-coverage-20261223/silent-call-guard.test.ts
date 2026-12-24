import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as misheard from "../voice-confirm-reject-misheard-20261223/harness";
import {
  fakeApi,
  fakeClock,
  judged,
  PROPOSAL,
  startCall,
  turnComplete,
  useCallClock,
  type Call,
} from "../voice-silent-call-guard-20261224/harness";
import { openAiAnswer, startOpenAiCall, type OpenAiCall } from "./openai-call";

// VOICE-SILENT-CALL-GUARD-20261224 watches the line of a Gemini call. Neither
// quiet packets nor waiting for a transcript may set it off or hold it back.
const REASK = "CONFIRMATION_ANSWER_DISCARDED";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the silent call guard of a Gemini call", () => {
  let call: Call;
  beforeEach(() => useCallClock());
  afterEach(() => call.close());

  const start = async (backend: ReturnType<typeof fakeApi>) => {
    call = await startCall(backend.api);
    await call.caller(300);
    call.speak(1_000);
    await call.caller(1_500);
  };
  const names = ({ calls }: ReturnType<typeof fakeApi>) =>
    calls.map(({ toolCall }) => toolCall.name);

  it.each<[string, (ms: number) => Promise<void>]>([
    ["a leg that sends quiet packets", (ms) => call.caller(ms)],
    ["a leg that sends nothing", (ms) => fakeClock.pass(ms)],
  ])("acts at the same moments on %s", async (_leg, wait) => {
    const backend = fakeApi();
    await start(backend);
    await call.caller(600, 2_000);
    call.model = "mute";
    const from = Date.now();
    await wait(30_000);
    expect(
      call.prompts.map(({ type, at }) => [
        type,
        Math.round((at - from) / 500) / 2,
      ]),
    ).toEqual([
      ["CALL_SILENT", 8],
      ["CALL_SILENT", 13],
    ]);
    expect(names(backend)).toEqual(["request_handoff"]);
    expect(call.syntheses).toHaveLength(1);
  });

  it("still ends the silence after an answer without a transcript", async () => {
    const backend = fakeApi();
    await start(backend);
    call.present();
    await call.caller(3_000);
    const from = call.now;
    const judgment = (await call.answer())!;
    call.model = "mute";
    judgment.message(judged("confirm", PROPOSAL));
    judgment.message(turnComplete);
    await call.caller(35_000);
    expect(
      backend.calls.map(({ toolCall }) =>
        toolCall.name === "respond_to_confirmation"
          ? toolCall.args.decision
          : toolCall.name,
      ),
    ).toEqual(["present_confirmation", "unclear", "request_handoff"]);
    // The question itself is all a caller may be asked while it is open.
    expect(call.spoken()[0]).toBe(REASK);
    expect(call.spoken()).not.toContain("CALL_SILENT");
    expect(call.silences(from, from + 25_000)[0]).toBeLessThanOrEqual(18_500);
    expect(backend.state.effects).toBe(0);
  });
});

describe("the transcription connection of an OpenAI call", () => {
  let call: OpenAiCall;
  beforeEach(() => misheard.useVoiceTimers());
  afterEach(() => call.close());

  it("that never answers costs 6 s, and neither ends nor hands over the call", async () => {
    const { api, calls } = misheard.fakeApi();
    call = startOpenAiCall(api);
    await call.present();
    call.say();
    const { wire, decide } = await call.judgment();
    wire.open();
    decide("confirm");
    await misheard.pass(5_900);
    expect(misheard.decisions(calls)).toEqual([]);
    expect(call.told()).toEqual([]);
    await misheard.pass(300);
    expect(misheard.decisions(calls)).toEqual(["unclear"]);
    // The caller is asked again at once.
    expect(call.told()).toEqual([REASK]);
    expect(call.requested("prompt_ref")).toHaveLength(1);
    expect(wire.closed).toBe(true);
    expect(call.wires).toHaveLength(2);
    expect(call.session.isConnected()).toBe(true);

    await call.repeatQuestion();
    await openAiAnswer(call, "confirm", "好");
    expect(misheard.decisions(calls)).toEqual(["unclear", "confirm"]);
    expect(call.wires).toHaveLength(3);
    expect(call.wires.slice(1).every(({ closed }) => closed)).toBe(true);

    // Nothing of it speaks, reconnects or asks for a person later.
    await misheard.pass(60_000);
    expect(call.wires).toHaveLength(3);
    expect(call.session.isConnected()).toBe(true);
    expect(call.told()).toEqual([REASK]);
    expect(call.texts().filter((text) => /^\[CALL_/.test(text))).toEqual([]);
    expect(calls.map(({ toolCall }) => toolCall.name)).not.toContain(
      "request_handoff",
    );
  });

  it("is opened once per answer, and never without one", async () => {
    const { api, calls } = misheard.fakeApi();
    call = startOpenAiCall(api);
    await call.present();
    // Quiet packets are no answer, however many there are.
    call.silence(500);
    expect(call.wires).toHaveLength(1);
    for (let answers = 1; answers <= 3; answers++) {
      await openAiAnswer(call, "confirm", "不要");
      expect(call.wires).toHaveLength(1 + answers);
      expect(call.wires.slice(1).every(({ closed }) => closed)).toBe(true);
      if (answers < 3) await call.repeatQuestion();
    }
    // The budget is spent. A caller who only speaks on opens no more.
    await misheard.pass(60_000);
    expect(calls.map(({ toolCall }) => toolCall.name)).toContain(
      "request_handoff",
    );
    const opened = call.wires.length;
    call.say();
    await misheard.pass(10_000);
    expect(call.wires).toHaveLength(opened);
    expect(misheard.decisions(calls)).not.toContain("confirm");
  });
});
