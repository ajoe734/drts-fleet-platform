import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  failed,
  fakeApi,
  speechWav,
  startCall,
  useCallClock,
  type Call,
  type CallOptions,
} from "./harness";

let call: Call;
beforeEach(() => useCallClock());
afterEach(() => {
  call.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type Backend = ReturnType<typeof fakeApi>;
const names = ({ calls }: Backend) =>
  calls.map(({ toolCall }) => toolCall.name);
const REQUESTED = "已為您登記由專人協助，請在線上稍候。";
const UNAVAILABLE = /暫時無法轉接專人.*不會成立/;

/** The caller has spoken, and it is the model's turn. */
async function start(backend: Backend, options: CallOptions = {}) {
  call = await startCall(backend.api, options);
  await call.caller(300);
  call.speak(1_000);
  await call.caller(1_500);
  await call.caller(600, 2_000);
}
/** Prompts as [type, ms after `from`]. */
const prompts = (from: number) =>
  call.prompts.map(({ type, at }) => [
    type,
    Math.round((at - (Date.now() - call.now) - from) / 100) / 10,
  ]);

describe("a model that has stopped speaking", () => {
  it("is prompted after 8 s, again 5 s later, and then the call is handed over", async () => {
    const backend = fakeApi();
    await start(backend);
    call.model = "mute";
    const from = call.now;
    await call.caller(30_000);
    expect(prompts(from)).toEqual([
      ["CALL_SILENT", 8],
      ["CALL_SILENT", 13],
    ]);
    expect(names(backend)).toEqual(["request_handoff"]);
    expect(backend.calls[0]!.toolCall.args).toMatchObject({
      initiated_by: "assistant_judgment",
    });
    // The worker says so itself. The model is not asked a third time.
    expect(call.syntheses.map(({ text }) => text)).toEqual([REQUESTED]);
    expect(call.silences(from, from + 20_000)[0]).toBeLessThanOrEqual(18_500);
    // Waiting for a human is not a silent call.
    await call.caller(60_000);
    expect(prompts(from)).toHaveLength(2);
    expect(names(backend)).toHaveLength(1);
    expect(call.syntheses).toHaveLength(1);
  });

  it("starts over once it has been heard", async () => {
    const backend = fakeApi();
    await start(backend);
    call.model = "mute";
    for (let round = 0; round < 3; round++) {
      await call.caller(14_000);
      call.speak(1_000);
      await call.caller(1_000);
    }
    expect(call.spoken()).toEqual(Array(6).fill("CALL_SILENT"));
    expect(names(backend)).toEqual([]);
  });

  it("hears a fixed notice if no transfer can be queued, and is tried again", async () => {
    const backend = fakeApi((toolCall) =>
      toolCall.name === "request_handoff"
        ? failed("request_handoff", "CAPABILITY_UNAVAILABLE")
        : undefined,
    );
    await start(backend);
    call.model = "mute";
    const from = call.now;
    await call.caller(20_000);
    expect(names(backend)).toEqual(["request_handoff"]);
    expect(call.syntheses).toHaveLength(1);
    expect(call.syntheses[0]!.text).toMatch(UNAVAILABLE);
    // The AI still owns the call, so the guard stays on duty.
    await call.caller(40_000);
    expect(call.silences(from)[0]).toBeLessThanOrEqual(18_500);
    expect(names(backend).length).toBeGreaterThan(1);
  });

  it("counts empty turns too, which are never answered twice", async () => {
    const backend = fakeApi();
    await start(backend);
    call.model = "mute";
    const from = call.now;
    await call.caller(500);
    call.emptyTurn();
    await call.caller(25_000);
    expect(prompts(from)).toEqual([
      ["EMPTY_TURN", 3.5],
      ["CALL_SILENT", 8.5],
    ]);
    expect(names(backend)).toEqual(["request_handoff"]);
  });
});

describe("nobody is prompted", () => {
  it("while a tool is running", async () => {
    const backend = fakeApi(async (toolCall) => {
      if (toolCall.name === "search_service_knowledge")
        await new Promise((resolve) => setTimeout(resolve, 9_800));
      return undefined;
    });
    await start(backend);
    call.tool("search_service_knowledge", { query: "help" });
    await call.caller(13_000);
    expect(call.spoken()).toEqual([]);
    // The model spoke by itself once it had the result.
    expect(call.silences(0)[0]).toBeLessThanOrEqual(11_500);
  });

  it("while the model still gets its results, call after call", async () => {
    const backend = fakeApi();
    await start(backend);
    call.model = "mute";
    for (let i = 0; i < 4; i++) {
      await call.caller(4_000);
      call.tool("search_service_knowledge", { query: "help" });
    }
    expect(call.spoken()).toEqual([]);
    // But not without end.
    for (let i = 0; i < 2; i++) {
      await call.caller(4_000);
      call.tool("search_service_knowledge", { query: "help" });
    }
    expect(call.spoken()).toEqual(["CALL_SILENT"]);
  });

  it("while the caller speaks", async () => {
    const backend = fakeApi();
    await start(backend);
    await call.caller(20_000, 2_000);
    expect(call.spoken()).toEqual([]);
    await call.caller(7_500);
    expect(call.spoken()).toEqual([]);
  });

  it("while the model speaks, or its speech is still being played", async () => {
    const backend = fakeApi();
    await start(backend);
    call.speak(8_000);
    await call.caller(15_500);
    expect(call.spoken()).toEqual([]);
    await call.caller(1_000);
    expect(call.spoken()).toEqual(["CALL_SILENT"]);
  });

  it("while the summary plays", async () => {
    const backend = fakeApi();
    await start(backend, { synthesize: async () => speechWav(28_000) });
    call.present();
    await call.caller(29_000);
    expect(call.readbacks()).toEqual(["completed"]);
    expect(call.spoken()).toEqual([]);
  });

  it("while an answer is being judged", async () => {
    const backend = fakeApi();
    await start(backend);
    call.present();
    await call.caller(3_000);
    const wire = (await call.answer())!;
    await call.caller(9_000);
    expect(call.spoken()).toEqual([]);
    call.judge(wire, "confirm", "好");
    await call.caller(1_000);
    expect(call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
    expect(backend.state.effects).toBe(1);
  });

  it("while a human is awaited or has taken over", async () => {
    const backend = fakeApi();
    await start(backend);
    call.tool("request_handoff", {
      initiated_by: "customer_request",
      reason_summary: "要求真人",
      customer_goal: "真人接聽",
    });
    await call.caller(90_000);
    expect(names(backend)).toEqual(["request_handoff"]);
    expect(call.spoken()).toEqual([]);
    expect(call.syntheses).toEqual([]);
  });

  it("after the call has ended", async () => {
    const backend = fakeApi();
    await start(backend);
    call.source.emit("call.ended", { sessionId: "silent-session" });
    await call.caller(60_000);
    expect(call.spoken()).toEqual([]);
    expect(names(backend)).toEqual([]);
    expect(call.syntheses).toEqual([]);
  });
});

it("tells the caller about a transfer the model did not mention", async () => {
  const backend = fakeApi();
  await start(backend);
  call.model = "mute";
  call.tool("request_handoff", {
    initiated_by: "customer_request",
    reason_summary: "要求真人",
    customer_goal: "真人接聽",
  });
  await call.caller(12_000);
  expect(call.syntheses.map(({ text }) => text)).toEqual([REQUESTED]);
  await call.caller(60_000);
  expect(call.syntheses).toHaveLength(1);
  expect(call.spoken()).toEqual([]);
});

describe("beside the existing question after a summary", () => {
  it("a caller who does not answer is asked again by that alone", async () => {
    const backend = fakeApi();
    await start(backend);
    call.present();
    await call.caller(60_000);
    expect(call.spoken()).toEqual([
      "CONFIRMATION_ANSWER_DISCARDED",
      "CONFIRMATION_ANSWER_DISCARDED",
      "CONFIRMATION_ANSWER_RETRY_LIMIT",
      "CONFIRMATION_HANDOFF_REQUESTED",
    ]);
    expect(names(backend)).toEqual(["present_confirmation", "request_handoff"]);
    expect(backend.state.effects).toBe(0);
    // Each is a full limit after the previous question was heard.
    const times = call.prompts.map(({ at }) => at);
    for (let i = 1; i < times.length; i++)
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(8_000);
  });

  it("and a clear answer to the repeated question still counts once", async () => {
    const backend = fakeApi();
    await start(backend);
    call.present();
    await call.caller(12_500);
    expect(call.spoken()).toEqual(["CONFIRMATION_ANSWER_DISCARDED"]);
    const wire = (await call.answer())!;
    call.judge(wire, "confirm", "好");
    await call.caller(2_000);
    expect(backend.state.effects).toBe(1);
  });
});

describe("a prompt of this guard is not an answer", () => {
  it("confirms nothing by itself, nor does a consent that follows it", async () => {
    const backend = fakeApi();
    await start(backend);
    call.present();
    await call.caller(3_000);
    // The task is settled, and the model falls silent.
    let wire = (await call.answer())!;
    call.judge(wire, "correct", "改成下午三點");
    await call.caller(12_000);
    expect(call.spoken()).toEqual(["CONFIRMATION_RESULT", "CALL_SILENT"]);
    const wires = call.wires.length;
    wire = (await call.answer())!;
    expect(wire).toBeUndefined();
    expect(call.wires).toHaveLength(wires);
    // Even a model that takes the prompt for consent cannot confirm.
    call.tool("respond_to_confirmation", {
      proposal_ref: "prop_silent_1",
      decision: "confirm",
    });
    await call.caller(1_000);
    expect(backend.calls.at(-1)!.context.confirmationUtterance).toBeUndefined();
    expect(backend.state.effects).toBe(0);
  });

  it("contains no words of a caller, and forbids treating it as one", async () => {
    const backend = fakeApi();
    await start(backend);
    call.model = "mute";
    await call.caller(9_000);
    const text = call.main.sent.filter((frame) => frame.clientContent).at(-1)!
      .clientContent.turns[0].parts[0].text;
    expect(text).toMatch(/^\[CALL_SILENT\]/);
    expect(text).toContain("不是來電者的答覆");
    expect(text).toContain("不要呼叫 respond_to_confirmation");
  });
});

it("does not wait for the end of a turn the provider never closes", async () => {
  const backend = fakeApi();
  await start(backend);
  call.model = "mute";
  call.speak(1_000, call.main, false);
  await call.caller(10_000);
  expect(call.spoken()).toEqual(["CALL_SILENT"]);
});
