import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROPOSAL,
  failed,
  fakeApi,
  settle,
  speechWav,
  startCall,
  useCallClock,
  type Call,
  type CallOptions,
  type Synthesis,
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
const decisions = ({ calls }: Backend) =>
  calls.flatMap(({ toolCall }) =>
    toolCall.name === "respond_to_confirmation" ? [toolCall.args.decision] : [],
  );
const never = () => new Promise<never>(() => undefined);

async function start(backend: Backend, options: CallOptions = {}) {
  call = await startCall(backend.api, options);
  await call.caller(200);
  call.speak(1_000);
  await call.caller(1_500);
  return call;
}

/** One readback that fails `times` times at a given stage. */
interface Failure {
  readonly synthesize?: (attempt: number) => ReturnType<Synthesis>;
  readonly arrange?: (backend: Backend) => void;
  /** When the API has presented it, just before it is played. */
  readonly before?: () => void;
  readonly during?: () => void;
  /** The line was silent for long, so the caller is asked to wait first. */
  readonly slow?: true;
  /** Longest silence. By default the limit of 8 s, 1 s for the model to
   * react, and the rest of the turn before the readback. */
  readonly silence?: number;
}
const FAILURES: Record<string, (failing: () => boolean) => Failure> = {
  "the synthesis reports an error": (failing) => ({
    synthesize: async () => {
      if (failing()) throw new Error("tts failed");
      return speechWav(2_000);
    },
  }),
  "the synthesis returns no audio": (failing) => ({
    synthesize: async () => (failing() ? new Uint8Array(0) : speechWav(2_000)),
  }),
  "the summary is longer than the player allows": (failing) => ({
    // The evidence of run 51474844704: 0 frames sent, not aborted.
    synthesize: async () => speechWav(failing() ? 33_000 : 2_000),
  }),
  "the synthesis hangs": (failing) => ({
    synthesize: () => (failing() ? never() : Promise.resolve(speechWav(2_000))),
    slow: true,
  }),
  "the PBX discards the audio": (failing) => ({
    during: () => {
      if (failing()) call.source.flush();
    },
  }),
  "the PBX stops taking audio": (failing) => ({
    before: () => {
      call.asterisk.pauseAfter = failing() ? 50 : Infinity;
      call.asterisk.text("MEDIA_XON");
    },
    slow: true,
    // The request to wait cannot be heard either. It gets its full 5 s.
    silence: 13_500,
  }),
  "the playout marker is lost": (failing) => ({
    during: () => {
      call.asterisk.loseMarkers = failing();
    },
    slow: true,
  }),
  "the API does not arm it": (failing) => ({
    arrange: ({ state }) => {
      state.acknowledge = async () => {
        if (failing()) throw new Error("refused");
      };
    },
  }),
  "the API never acknowledges it": (failing) => ({
    arrange: ({ state }) => {
      state.acknowledge = () => (failing() ? never() : Promise.resolve());
    },
    slow: true,
  }),
};

/** Presents the summary, which fails `times` times at the given stage. */
async function presentFailing(stage: string, times: number) {
  const backend = fakeApi();
  let attempts = 0;
  const failure = FAILURES[stage]!(() => attempts <= times);
  failure.arrange?.(backend);
  const present = backend.api.executeToolCall;
  backend.api.executeToolCall = (...args) => {
    if (args[2].toolCall.name === "present_confirmation") {
      attempts++;
      failure.before?.();
      // Right after the readback has begun.
      setTimeout(() => failure.during?.(), 100);
    }
    return present(...args);
  };
  await start(backend, {
    synthesize: async (text, count) =>
      text === "系統摘要" && failure.synthesize
        ? failure.synthesize(attempts)
        : speechWav(text === "系統摘要" ? 2_000 : 1_000 + count),
  });
  const from = call.now;
  call.present();
  return { backend, from, failure };
}

describe.each(Object.keys(FAILURES))("%s", (stage) => {
  it("plays the summary once more, which alone can be confirmed, once", async () => {
    const { backend, from, failure } = await presentFailing(stage, 1);
    const { state } = backend;
    while (!call.readbacks().length && call.now < from + 25_000)
      await call.caller(100);
    await call.caller(500);
    expect(names(backend)).toEqual([
      "present_confirmation",
      "present_confirmation",
    ]);
    // A new confirmation. The first one can never be used again.
    expect([...state.confirmations.values()]).toEqual([
      "invalidated",
      "awaiting_answer",
    ]);
    expect(call.readbacks()).toEqual(["completed"]);
    expect(
      call.spoken().filter((type) => type.startsWith("CONFIRMATION_READBACK")),
    ).toEqual(failure.slow ? ["CONFIRMATION_READBACK_RETRYING"] : []);
    expect(call.silences(from)[0]).toBeLessThanOrEqual(
      failure.silence ?? 9_500,
    );

    const wire = (await call.answer())!;
    call.judge(wire, "confirm", "好");
    await call.caller(2_000);
    expect(decisions(backend)).toEqual(["confirm"]);
    const { confirmationUtterance } = backend.calls.at(-1)!.context;
    expect(confirmationUtterance).toMatchObject({
      confirmationId: "conf_2",
      startedAfterPlaybackSeq: 2,
    });
    expect(state.effects).toBe(1);
    await call.answer();
    await call.caller(2_000);
    expect(state.effects).toBe(1);
  });

  it("says so and hands over after a second failure, and accepts nothing", async () => {
    const { backend, from, failure } = await presentFailing(stage, 2);
    const { state } = backend;
    await call.caller(30_000);
    expect(names(backend)).toEqual([
      "present_confirmation",
      "present_confirmation",
      "request_handoff",
    ]);
    expect(call.spoken().at(-1)).toBe(
      "CONFIRMATION_READBACK_HANDOFF_REQUESTED",
    );
    expect([...state.confirmations.values()]).toEqual([
      "invalidated",
      "invalidated",
    ]);
    expect(call.readbacks()).toEqual([]);
    const told = call.prompts.at(-1)!.at;
    expect(
      call.silences(from, call.now - (Date.now() - told) + 1_000)[0],
    ).toBeLessThanOrEqual(failure.silence ?? 9_500);

    // No judgment is even opened for what the caller says now.
    expect(await call.answer()).toBeUndefined();
    await call.caller(2_000);
    expect(decisions(backend)).toEqual([]);
    expect(state.effects).toBe(0);
  });
});

const failing: Synthesis = async (text) => {
  if (text === "系統摘要") throw new Error("tts failed");
  return speechWav(1_500);
};

describe("a handoff that cannot be queued after two failed readbacks", () => {
  it("is said, and the API does not keep waiting for the readback", async () => {
    const backend = fakeApi((toolCall) =>
      toolCall.name === "request_handoff"
        ? failed("request_handoff", "CAPABILITY_UNAVAILABLE")
        : undefined,
    );
    await start(backend, { synthesize: failing });
    call.present();
    await call.caller(6_000);
    expect(call.spoken()).toEqual([
      "CONFIRMATION_READBACK_HANDOFF_UNAVAILABLE",
    ]);
    expect(names(backend)).toEqual([
      "present_confirmation",
      "present_confirmation",
      "request_handoff",
      "respond_to_confirmation",
    ]);
    // The worker takes it back. No speech of the caller is claimed for that.
    const last = backend.calls.at(-1)!;
    expect(last.toolCall.args).toEqual({
      proposal_ref: PROPOSAL,
      decision: "reject",
    });
    expect(last.context.sourceUtteranceRefs).toEqual([]);
    expect(last.context.confirmationUtterance).toBeUndefined();
    expect([...backend.state.confirmations.values()]).toEqual([
      "invalidated",
      "invalidated",
    ]);
    expect(await call.answer()).toBeUndefined();
    expect(backend.state.effects).toBe(0);
  });

  it("does not take back a summary that was played in full before", async () => {
    let broken = false;
    const backend = fakeApi((toolCall) =>
      toolCall.name === "request_handoff"
        ? failed("request_handoff", "CAPABILITY_UNAVAILABLE")
        : undefined,
    );
    await start(backend, {
      synthesize: async (text) => {
        if (broken && text === "系統摘要") throw new Error("tts failed");
        return speechWav(1_500);
      },
    });
    call.present();
    await call.caller(3_000);
    expect(call.readbacks()).toEqual(["completed"]);
    const wire = (await call.answer())!;
    broken = true;
    call.judge(wire, "confirm", "好");
    await call.caller(3_000);
    expect(decisions(backend)).toEqual(["confirm"]);
    expect(backend.state.effects).toBe(1);
  });
});

describe("while the caller waits for the second attempt", () => {
  async function untilHold() {
    const backend = fakeApi();
    let hang = true;
    await start(backend, {
      synthesize: () => (hang ? never() : Promise.resolve(speechWav(2_000))),
    });
    call.present();
    await call.caller(8_200);
    expect(call.spoken()).toEqual(["CONFIRMATION_READBACK_RETRYING"]);
    hang = false;
    return backend;
  }

  it("starts it only after the model has finished asking them to wait", async () => {
    await untilHold();
    await call.caller(3_000);
    const [, second] = call.syntheses;
    // The prompt is answered after 1 s, for 1 s.
    expect(second!.at - call.prompts[0]!.at).toBeGreaterThanOrEqual(2_000);
    expect(second!.at - call.prompts[0]!.at).toBeLessThanOrEqual(2_500);
  });

  it("starts it anyway if the model stays silent", async () => {
    call?.close();
    const backend = await untilHoldMute();
    await call.caller(8_000);
    expect(names(backend)).toEqual([
      "present_confirmation",
      "present_confirmation",
    ]);
    expect(call.readbacks()).toEqual(["completed"]);
    expect(call.syntheses[1]!.at - call.prompts[0]!.at).toBeLessThanOrEqual(
      5_500,
    );
  });
  async function untilHoldMute() {
    const backend = fakeApi();
    let hang = true;
    await start(backend, {
      synthesize: () => (hang ? never() : Promise.resolve(speechWav(2_000))),
    });
    call.model = "mute";
    call.present();
    await call.caller(8_200);
    hang = false;
    return backend;
  }

  it("leaves the turn to a caller who speaks, as after an interruption", async () => {
    const backend = await untilHold();
    expect(await call.answer()).toBeUndefined();
    await call.caller(6_000);
    expect(names(backend)).toEqual(["present_confirmation"]);
    expect(call.readbacks()).toEqual(["interrupted"]);
    expect(decisions(backend)).toEqual([]);
  });

  it("uses a slow synthesis once it arrives, instead of starting over", async () => {
    const backend = fakeApi();
    let requests = 0;
    await start(backend, {
      synthesize: async (text) => {
        if (text !== "系統摘要") return speechWav(1_000);
        requests++;
        // Every request takes 14 s, just under the limit of the adapter.
        await new Promise((resolve) => setTimeout(resolve, 14_000));
        return speechWav(2_000);
      },
    });
    call.present();
    await call.caller(18_000);
    expect(requests).toBe(2);
    expect(call.readbacks()).toEqual(["completed"]);
    expect([...backend.state.confirmations.values()]).toEqual([
      "invalidated",
      "awaiting_answer",
    ]);
    expect(names(backend)).not.toContain("request_handoff");
  });
});

describe("an interruption by the caller", () => {
  it("is still only reported, never retried or handed over", async () => {
    const backend = fakeApi();
    await start(backend, { synthesize: async () => speechWav(20_000) });
    call.present();
    await call.caller(3_000);
    await call.caller(600, 6_000);
    await call.caller(600);
    expect(call.readbacks()).toEqual(["interrupted"]);
    call.speak(2_000);
    await call.caller(5_000);
    expect(names(backend)).toEqual(["present_confirmation"]);
    expect(call.spoken()).toEqual([]);
    expect(backend.state.effects).toBe(0);
  });
});

it("tells the model if the task expired before the second attempt", async () => {
  const backend = fakeApi((toolCall, count) =>
    toolCall.name === "present_confirmation" && count === 2
      ? failed("present_confirmation", "PROPOSAL_EXPIRED", "rejected")
      : undefined,
  );
  await start(backend, { synthesize: failing });
  call.present();
  await call.caller(4_000);
  expect(names(backend)).toEqual([
    "present_confirmation",
    "present_confirmation",
  ]);
  expect(call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
});

it("counts two failures of the same task, not of the whole call", async () => {
  let attempts = 0;
  const backend = fakeApi();
  await start(backend, {
    synthesize: async (text) => {
      if (text === "系統摘要" && ++attempts % 2) throw new Error("tts failed");
      return speechWav(1_500);
    },
  });
  call.present();
  await call.caller(4_000);
  expect(call.readbacks()).toEqual(["completed"]);
  const wire = (await call.answer())!;
  call.judge(wire, "correct", "改成下午三點");
  await call.caller(4_000);
  call.present();
  await call.caller(4_000);
  await settle();
  expect(call.readbacks()).toEqual(["completed", "completed"]);
  expect(attempts).toBe(4);
  expect(names(backend)).not.toContain("request_handoff");
});
