import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  failed,
  fakeApi,
  speechWav,
  startCall,
  useCallClock,
  type Call,
} from "./harness";

let call: Call;
beforeEach(() => useCallClock());
afterEach(() => {
  call.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The longest the design allows, reached only by a mute model that keeps
 * calling tools: 13 s until the first prompt, then twice 5 s to answer. Half
 * a second covers the polling interval. */
const BOUND_MS = 23_500;
const REQUESTED = "已為您登記";
const UNAVAILABLE = "很抱歉";

/** Reproducible numbers in [0, 1). */
function random(seed: number): () => number {
  let state = seed * 7919;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  next();
  next();
  return next;
}

/** Causes in any order and combination: a mute model, empty turns, tools,
 * readbacks that fail or hang, lost markers, lost connections, answers with
 * and without a decision, and transfers that are refused. The extra seeds
 * found defects while this guard was written. */
it.each([...Array(40).keys(), 47, 50, 87, 97, 114, 132])(
  "random call %i is never silent for longer than the bound",
  async (seed) => {
    const chance = random(seed);
    const noTransfers = chance() < 0.2;
    const { api, state } = fakeApi((tool, count) =>
      tool.name === "request_handoff" &&
      (noTransfers || (chance() < 0.2 && count === 1))
        ? failed("request_handoff", "CAPABILITY_UNAVAILABLE")
        : undefined,
    );
    call = await startCall(api, {
      synthesize: async (text) => {
        if (text !== "系統摘要") return speechWav(1_500);
        const outcome = chance();
        if (outcome < 0.25) throw new Error("synthesis failed");
        if (outcome < 0.4) return new Promise<never>(() => undefined);
        return speechWav(3_000);
      },
    });
    const startedAt = Date.now() - call.now;
    let consents = 0;
    await call.caller(200);
    call.speak(1_000);
    await call.caller(1_200);

    for (let step = 0; step < 14 && state.mode === "active"; step++) {
      const event = chance();
      if (chance() < 0.3) call.model = chance() < 0.5 ? "mute" : "speaks";
      const connected = !call.main.closed;
      if (event < 0.2) {
        if (connected) call.present();
      } else if (event < 0.35) {
        if (connected) call.tool("search_service_knowledge", { query: "help" });
      } else if (event < 0.5) {
        if (connected) call.emptyTurn();
      } else if (event < 0.62) {
        if (connected) call.main.close();
        if (chance() < 0.7) {
          await call.caller(1_000);
          if (
            !call.wires.at(-1)!.closed &&
            call.route()?.isConnected() === false
          )
            await call.connect();
        }
      } else if (event < 0.75) {
        const judgment = await call.answer();
        if (judgment && !judgment.closed && chance() < 0.6) {
          const unclear = chance() < 0.5;
          if (!unclear) consents++;
          call.judge(judgment, unclear ? "unclear" : "confirm", "好");
        }
      } else if (event < 0.8) call.asterisk.loseMarkers = chance() < 0.5;
      await call.caller(200 + Math.floor(chance() * 6_000));
    }
    await call.caller(25_000);

    // Waiting for a human may be silent once the caller was told. So may a
    // call that was given up after the last apology.
    const told = [
      ...call.prompts.filter(({ type }) => /HANDOFF_REQUESTED/.test(type)),
      ...call.syntheses.filter(({ text }) => text.startsWith(REQUESTED)),
    ].map(({ at }) => at - startedAt);
    const apologies = call.syntheses
      .filter(({ text }) => text.startsWith(UNAVAILABLE))
      .map(({ at }) => at - startedAt);
    const until =
      state.mode === "handoff_wait"
        ? Math.max(...told)
        : !call.route()?.isConnected() && apologies.length >= 3
          ? apologies.at(-1)!
          : call.now;
    if (state.mode === "handoff_wait") expect(told).not.toEqual([]);
    expect(call.silences(0, until)[0] ?? 0).toBeLessThanOrEqual(BOUND_MS);
    expect(state.effects).toBeLessThanOrEqual(consents);
  },
);
