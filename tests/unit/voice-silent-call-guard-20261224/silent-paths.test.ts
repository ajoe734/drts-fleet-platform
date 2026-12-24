import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  failed,
  fakeApi,
  settle,
  speechWav,
  startCall,
  useCallClock,
  type Call,
} from "./harness";

// One case per path of the inventory in README.md. The provider, the PBX and
// the API only misbehave as named. Everything between them is production code
// on its own timers, and the silence is measured on the line itself.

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
const never = () => new Promise<never>(() => undefined);
/** The limit, plus the second the model needs to answer a prompt. */
const LIMIT = 9_500;

async function talk() {
  await call.caller(300);
  call.speak(1_000);
  await call.caller(1_500);
  await call.caller(600, 2_000);
}
/** From the moment the path begins until the caller has been told. */
const longest = (from: number, to?: number) => call.silences(from, to)[0]!;

describe("the model", () => {
  it("does not greet the caller", async () => {
    call = await startCall(fakeApi().api);
    await call.caller(30_000);
    expect(call.spoken()[0]).toBe("CALL_SILENT");
    expect(longest(0)).toBeLessThanOrEqual(LIMIT);
  });

  it("does not answer the caller", async () => {
    call = await startCall(fakeApi().api);
    await talk();
    const from = call.now;
    await call.caller(20_000);
    expect(longest(from)).toBeLessThanOrEqual(LIMIT);
  });

  it("ends its turn without a word", async () => {
    call = await startCall(fakeApi().api);
    await talk();
    const from = call.now;
    await call.caller(500);
    call.emptyTurn();
    await call.caller(6_000);
    expect(call.spoken()).toEqual(["EMPTY_TURN"]);
    expect(longest(from)).toBeLessThanOrEqual(LIMIT);
  });

  it("ends every turn without a word, until the connection is replaced", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api);
    await talk();
    call.model = "mute";
    const from = call.now;
    for (let i = 0; i < 3; i++) {
      await call.caller(300);
      call.emptyTurn();
      await call.caller(3_000);
    }
    expect(call.spoken().slice(0, 2)).toEqual(["EMPTY_TURN", "EMPTY_TURN"]);
    await call.caller(1_000);
    call.model = "speaks";
    await call.connect();
    await call.caller(5_000);
    expect(call.spoken().at(-1)).toBe("CONNECTION_RESTORED");
    expect(longest(from)).toBeLessThanOrEqual(13_500);
  });

  it.each([
    ["dialogue results", "search_service_knowledge", { query: "help" }],
    ["a cancelled transfer", "cancel_handoff", { handoff_ref: "queue_1" }],
  ])("says nothing about %s", async (_name, tool, args) => {
    call = await startCall(fakeApi().api, { recovery: false });
    await talk();
    call.model = "mute";
    const from = call.now;
    call.tool(tool, args);
    await call.caller(8_500);
    call.speak(500);
    expect(call.spoken()).toEqual(["CALL_SILENT"]);
    await call.caller(1_000);
    expect(longest(from)).toBeLessThanOrEqual(LIMIT);
  });
});

describe("a tool", () => {
  it.each([
    [
      "is refused",
      failed("search_service_knowledge", "RESOURCE_NOT_ACCESSIBLE", "rejected"),
    ],
    [
      "is unavailable",
      failed("search_service_knowledge", "CAPABILITY_UNAVAILABLE"),
    ],
  ])("%s, and the model says nothing", async (_name, result) => {
    call = await startCall(fakeApi(() => result).api);
    await talk();
    call.model = "mute";
    const from = call.now;
    call.tool("search_service_knowledge", { query: "help" });
    await call.caller(30_000);
    expect(call.spoken()).toEqual(["CALL_SILENT", "CALL_SILENT"]);
    // Nobody could be reached. The worker says so itself.
    expect(call.syntheses.length).toBeGreaterThan(0);
    expect(longest(from)).toBeLessThanOrEqual(18_500);
  });

  it("never returns: its own 10 s deadline ends it", async () => {
    let hang = true;
    const backend = fakeApi(() => (hang ? never() : undefined));
    call = await startCall(backend.api);
    await talk();
    const from = call.now;
    call.tool("search_service_knowledge", { query: "help" });
    await call.caller(13_000);
    hang = false;
    expect(
      call.main.sent.find((frame) => frame.toolResponse)!.toolResponse
        .functionResponses[0].response.outcome,
    ).toBe("unavailable");
    expect(longest(from)).toBeLessThanOrEqual(11_500);
  });

  it("result cannot be saved, so the dialogue cannot go on", async () => {
    // An unanswered prepare may still take effect. The route must not go on.
    const backend = fakeApi((toolCall) =>
      toolCall.name === "prepare_callback" ? never() : undefined,
    );
    call = await startCall(backend.api);
    await talk();
    const from = call.now;
    call.tool("prepare_callback", {
      contact_ref: "contact_1",
      callback_window: "今天稍後",
      pending_goal: "確認接送地址",
    });
    await call.caller(20_000);
    expect(names(backend)).toEqual(["prepare_callback", "request_handoff"]);
    expect(call.syntheses.map(({ text }) => text)).toEqual([
      expect.stringContaining("專人協助"),
    ]);
    expect(longest(from, from + 12_500)).toBeLessThanOrEqual(11_500);
  });
});

describe("the provider connection", () => {
  it("is lost and restored: the model speaks first", async () => {
    call = await startCall(fakeApi().api);
    await talk();
    const from = call.now;
    call.main.close();
    await call.caller(1_000);
    await call.connect();
    await call.caller(15_000);
    expect(call.spoken()[0]).toBe("CONNECTION_RESTORED");
    expect(longest(from)).toBeLessThanOrEqual(LIMIT);
  });

  it("is lost and never restored: hold notice, transfer, notice", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api);
    await talk();
    const from = call.now;
    call.main.close();
    await call.caller(30_000);
    expect(call.syntheses.map(({ text }) => text)).toEqual([
      "系統連線正在恢復，請稍候。",
      "已為您登記由專人協助，請在線上稍候。",
    ]);
    expect(names(backend)).toEqual(["request_handoff"]);
    expect(longest(from, from + 19_000)).toBeLessThanOrEqual(LIMIT);
    expect(call.route()?.isConnected()).toBe(false);
  });

  it("keeps being lost until the retries are used up", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api);
    await talk();
    const from = call.now;
    for (let i = 0; i < 3; i++) {
      call.main.close();
      await call.caller(1_000);
      if (i < 2) await call.connect();
    }
    await call.caller(5_000);
    expect(names(backend)).toEqual(["request_handoff"]);
    expect(longest(from, from + 6_000)).toBeLessThanOrEqual(LIMIT);
  });

  it("is lost before anything was saved, so it cannot resume", async () => {
    const backend = fakeApi();
    backend.state.restorable = false;
    call = await startCall(backend.api);
    await talk();
    const from = call.now;
    call.main.close();
    await call.caller(1_000);
    await call.connect();
    await call.caller(3_000);
    expect(names(backend)).toEqual(["request_handoff"]);
    expect(longest(from, from + 4_000)).toBeLessThanOrEqual(LIMIT);
  });

  it("is never established", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api, { connect: false });
    await call.caller(30_000);
    expect(call.syntheses[0]!.text).toBe("系統連線正在恢復，請稍候。");
    expect(names(backend)).toEqual(["request_handoff"]);
    expect(longest(0, 20_000)).toBeLessThanOrEqual(LIMIT);
  });

  it("is refused at once", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api, { connect: false });
    call.wires[0]!.close();
    await call.caller(4_000);
    expect(names(backend)).toEqual(["request_handoff"]);
    expect(longest(0, 4_000)).toBeLessThanOrEqual(LIMIT);
  });

  it("is lost on a route that cannot recover", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api, { recovery: false });
    await talk();
    const from = call.now;
    call.main.close();
    await call.caller(25_000);
    expect(call.syntheses).toHaveLength(2);
    expect(names(backend)).toEqual(["request_handoff"]);
    expect(longest(from, from + 19_000)).toBeLessThanOrEqual(LIMIT);
  });

  it("is lost while a readback plays: the confirmation is gone, not the call", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api, {
      synthesize: async () => speechWav(10_000),
    });
    await talk();
    const from = call.now;
    call.present();
    await call.caller(3_000);
    call.main.close();
    await call.caller(1_000);
    await call.connect();
    await call.caller(15_000);
    expect(call.spoken()[0]).toBe("CONNECTION_RESTORED");
    expect(await call.answer()).toBeUndefined();
    expect(backend.state.effects).toBe(0);
    expect(longest(from)).toBeLessThanOrEqual(LIMIT);
  });

  it("and the transfer are lost: the caller is told, up to three times", async () => {
    const backend = fakeApi((toolCall) =>
      toolCall.name === "request_handoff"
        ? failed("request_handoff", "CAPABILITY_UNAVAILABLE")
        : undefined,
    );
    call = await startCall(backend.api);
    await talk();
    const from = call.now;
    call.main.close();
    await call.caller(80_000);
    expect(names(backend)).toEqual(Array(3).fill("request_handoff"));
    expect(
      call.syntheses.filter(({ text }) => text.includes("不會成立")),
    ).toHaveLength(3);
    expect(longest(from, from + 38_000)).toBeLessThanOrEqual(LIMIT);
  });

  it("is not given up for a caller who hangs up", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api);
    await talk();
    call.main.close();
    await call.caller(500);
    call.source.emit("call.ended", { sessionId: "silent-session" });
    await call.caller(40_000);
    expect(names(backend)).toEqual([]);
    expect(call.syntheses).toEqual([]);
  });
});

describe("the API, when the call is answered", () => {
  function failing(times: number) {
    const backend = fakeApi();
    const { getSession } = backend.api;
    let reads = 0;
    backend.api.getSession = async (...args) => {
      if (++reads <= times) throw new Error("unreachable");
      return getSession(...args);
    };
    return backend;
  }

  it("fails twice: the call still gets its dialogue", async () => {
    call = await startCall(failing(2).api, { connect: false });
    await call.caller(1_000);
    await call.connect();
    await call.caller(15_000);
    expect(call.spoken()[0]).toBe("CALL_SILENT");
    expect(longest(0)).toBeLessThanOrEqual(LIMIT + 1_000);
  });

  it.each([
    ["stays unreachable", () => failing(Infinity).api],
    ["never answers", () => ({ ...fakeApi().api, getSession: () => never() })],
  ])("%s: nobody else can speak, so the worker does", async (_name, api) => {
    call = await startCall(api(), { connect: false });
    await call.caller(60_000);
    expect(call.wires).toEqual([]);
    expect(call.syntheses.map(({ text }) => text)).toEqual(
      Array(3).fill(expect.stringContaining("暫時無法轉接專人")),
    );
    expect(longest(0, 26_000)).toBeLessThanOrEqual(LIMIT);
  });

  it("names another owner: this worker stays out of the call", async () => {
    const backend = fakeApi();
    const { getSession } = backend.api;
    backend.api.getSession = async (...args) => {
      const { session } = await getSession(...args);
      return { session: { ...session, controlOwner: "human" } } as never;
    };
    call = await startCall(backend.api, { connect: false });
    await call.caller(30_000);
    expect(call.wires).toEqual([]);
    expect(call.syntheses).toEqual([]);
  });

  it("is of no interest once the caller has hung up", async () => {
    call = await startCall(failing(Infinity).api, { connect: false });
    await call.caller(7_000);
    expect(call.syntheses).toHaveLength(1);
    call.source.emit("call.ended", { sessionId: "silent-session" });
    await call.caller(30_000);
    expect(call.syntheses).toHaveLength(1);
  });
});

describe("the judgment of an answer", () => {
  async function judging() {
    const backend = fakeApi();
    call = await startCall(backend.api);
    await talk();
    call.present();
    await call.caller(3_000);
    const from = call.now;
    return { backend, from, wire: (await call.answer())! };
  }
  it.each(["is closed", "fails to connect", "never decides"] as const)(
    "%s",
    async (how) => {
      const { backend, from, wire } = await judging();
      if (how !== "never decides") wire.close();
      await call.caller(16_000);
      expect(call.spoken()[0]).toBe("CONFIRMATION_ANSWER_DISCARDED");
      expect(longest(from)).toBeLessThanOrEqual(11_500);
      expect(backend.state.effects).toBe(0);
    },
  );
});

describe("a prompt that the model ignores", () => {
  it("CONFIRMATION_RESULT: the stored request is not announced", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api);
    await talk();
    call.present();
    await call.caller(3_000);
    const wire = (await call.answer())!;
    call.model = "mute";
    const from = call.now;
    call.judge(wire, "confirm", "好");
    await call.caller(8_600);
    call.speak(500);
    expect(call.spoken()).toEqual(["CONFIRMATION_RESULT", "CALL_SILENT"]);
    await call.caller(1_000);
    expect(longest(from)).toBeLessThanOrEqual(LIMIT);
    expect(backend.state.effects).toBe(1);
  });

  it("CONFIRMATION_ANSWER_DISCARDED: the question is not repeated", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api);
    await talk();
    call.present();
    await call.caller(3_000);
    const wire = (await call.answer())!;
    call.model = "mute";
    const from = call.now;
    call.judge(wire, "unclear", "我想一下");
    await call.caller(40_000);
    // Not a third time: the caller has heard neither of them.
    expect(call.spoken()).toEqual([
      "CONFIRMATION_ANSWER_DISCARDED",
      "CONFIRMATION_ANSWER_DISCARDED",
    ]);
    expect(names(backend).at(-1)).toBe("request_handoff");
    expect(call.syntheses.at(-1)!.text).toContain("專人協助");
    expect(longest(from, from + 20_000)).toBeLessThanOrEqual(18_500);
    expect(await call.answer()).toBeUndefined();
    expect(backend.state.effects).toBe(0);
  });

  it("a queued transfer is not announced: the worker does it once", async () => {
    const backend = fakeApi();
    call = await startCall(backend.api);
    await talk();
    call.model = "mute";
    const from = call.now;
    call.tool("request_handoff", {
      initiated_by: "customer_request",
      reason_summary: "要求真人",
      customer_goal: "真人接聽",
    });
    await call.caller(10_000);
    expect(call.syntheses.map(({ text }) => text)).toEqual([
      expect.stringContaining("專人協助"),
    ]);
    expect(longest(from, from + 9_500)).toBeLessThanOrEqual(LIMIT);
  });
});

describe("an application event without a prompt of its own", () => {
  it("confirmation_readback_completed: the caller does not answer", async () => {
    call = await startCall(fakeApi().api);
    await talk();
    const from = call.now;
    call.present();
    await call.caller(20_000);
    expect(call.readbacks()).toEqual(["completed"]);
    expect(longest(from)).toBeLessThanOrEqual(LIMIT);
  });

  it("confirmation_readback_interrupted: the model does not answer", async () => {
    call = await startCall(fakeApi().api, {
      synthesize: async () => speechWav(10_000),
    });
    await talk();
    call.present();
    await call.caller(2_000);
    await call.caller(600, 6_000);
    const from = call.now;
    await call.caller(12_000);
    expect(call.readbacks()).toEqual(["interrupted"]);
    expect(call.spoken()).toEqual(["CALL_SILENT"]);
    expect(longest(from)).toBeLessThanOrEqual(LIMIT);
  });
});

it("a speech synthesis that is down as well still leaves a queued transfer", async () => {
  const backend = fakeApi();
  call = await startCall(backend.api, {
    synthesize: async () => {
      throw new Error("tts failed");
    },
  });
  await talk();
  call.model = "mute";
  await call.caller(30_000);
  await settle();
  expect(names(backend)).toEqual(["request_handoff"]);
  // The worker could not say it, so the model was asked to.
  expect(call.spoken().at(-1)).toBe("CALL_HANDOFF_REQUESTED");
});
