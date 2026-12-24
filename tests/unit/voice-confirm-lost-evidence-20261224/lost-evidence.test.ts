// Paid run 51628936344: the caller refused, the isolated judgment said confirm
// and its connection ended in the same tick. Without evidence the transcript
// was not checked, and the confirm went to the API.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answer,
  callerFrames,
  decisions,
  fakeApi,
  heard,
  judged,
  pass,
  repeatQuestion,
  startCall,
  turnComplete,
  useVoiceTimers,
  withLatency,
  type ApiCall,
  type Call,
  type Wire,
} from "../voice-confirm-reject-misheard-20261223/harness";
import {
  startOpenAiCall,
  type OpenAiCall,
} from "../voice-consent-guard-coverage-20261223/openai-call";
import { LOSSES, REASK } from "./losses";

const LIMIT = "CONFIRMATION_ANSWER_RETRY_LIMIT";
const TRANSFER = "CONFIRMATION_HANDOFF_REQUESTED";

let call: Call;
let openAi: OpenAiCall | undefined;
beforeEach(() => void useVoiceTimers());
afterEach(() => {
  (openAi ?? call).close();
  openAi = undefined;
  vi.useRealTimers();
});

async function start(respond?: Parameters<typeof fakeApi>[0]) {
  const { api, calls } = fakeApi(respond);
  call = startCall(api);
  await call.present();
  return calls;
}
async function judge() {
  call.inbound(callerFrames(Array(14).fill(2_000)));
  call.silence();
  return call.judge();
}
const deliver = (wire: Wire, frames: readonly object[]) => {
  for (const frame of frames) wire.message(frame);
};
const names = (calls: readonly ApiCall[]) =>
  calls.map(({ toolCall }) => toolCall.name);
const attested = (calls: readonly ApiCall[]) =>
  calls.filter(({ context }) => context.confirmationUtterance);

describe.each(LOSSES)("a judged confirm followed by %s", (_name, after) => {
  async function lose(text = "不要，先不用") {
    const wire = await judge();
    deliver(wire, [heard(text, true), judged("confirm"), ...after]);
    expect(wire.closed).toBe(true);
    await pass(3_000);
  }

  it.each(["不要，先不用", "Bu yao, xian", "好，照這樣"])(
    "in the same tick is sent as unclear and asked again once (%s)",
    async (text) => {
      const calls = await start();
      await lose(text);
      expect(decisions(calls)).toEqual(["unclear"]);
      expect(attested(calls)).toEqual([]);
      expect(call.spoken()).toEqual([REASK]);
    },
  );

  it("accepts a clear consent to the repeated question", async () => {
    const calls = await start();
    await lose();
    await repeatQuestion(call);
    await answer(call, "confirm", "好，照這樣");
    expect(decisions(calls)).toEqual(["unclear", "confirm"]);
    expect(attested(calls)).toHaveLength(1);
    expect(call.spoken()).toEqual([REASK, "CONFIRMATION_RESULT"]);
  });

  it("transfers after the existing number of attempts", async () => {
    const calls = await start();
    for (let i = 0; i < 3; i++) {
      await lose();
      await repeatQuestion(call);
    }
    expect(call.spoken()).toEqual([REASK, REASK, LIMIT]);
    expect(names(calls)).not.toContain("request_handoff");
    await lose();
    expect(decisions(calls)).toEqual(Array(4).fill("unclear"));
    expect(names(calls).at(-1)).toBe("request_handoff");
    expect(call.spoken()).toEqual([REASK, REASK, LIMIT, TRANSFER]);
  });

  it("while the API admits it is sent as unclear, even after 好", async () => {
    const { api, calls } = fakeApi();
    const delayed = withLatency(api, 300);
    call = startCall(delayed.api);
    await call.present();
    delayed.latency.slow = true;
    const wire = await judge();
    deliver(wire, [heard("好", true), judged("confirm")]);
    // The transcript settles after 200 ms, the admission after 600 ms.
    await pass(400);
    expect(wire.closed).toBe(false);
    expect(decisions(calls)).toEqual([]);
    deliver(wire, after);
    expect(wire.closed).toBe(true);
    await pass(3_000);
    expect(decisions(calls)).toEqual(["unclear"]);
    expect(attested(calls)).toEqual([]);
    expect(call.spoken()).toEqual([REASK]);
  });

  it.each(["reject", "correct", "unclear"] as const)(
    "leaves %s as it was judged",
    async (decision) => {
      const calls = await start();
      const wire = await judge();
      deliver(wire, [heard("好", true), judged(decision), ...after]);
      await pass(3_000);
      expect(decisions(calls)).toEqual([decision]);
      expect(call.spoken()).toEqual([
        decision === "unclear" ? REASK : "CONFIRMATION_RESULT",
      ]);
    },
  );
});

it("lowers a judged confirm for another proposal", async () => {
  const calls = await start();
  await answer(call, "confirm", "好", "prop_other");
  expect(decisions(calls)).toEqual(["unclear"]);
  expect(call.spoken()).toEqual([REASK]);
});

it("confirms a clear consent that keeps its evidence", async () => {
  const calls = await start();
  const wire = await judge();
  deliver(wire, [heard("好", true), judged("confirm"), turnComplete]);
  await pass(3_000);
  expect(decisions(calls)).toEqual(["confirm"]);
  expect(attested(calls)).toHaveLength(1);
  expect(call.spoken()).toEqual(["CONFIRMATION_RESULT"]);
});

it("still tells the main dialogue how to present an unarmed confirmation", async () => {
  const guidance = "call present_confirmation with the same proposal_ref";
  const { api, calls } = fakeApi(({ toolCall }, result) =>
    toolCall.name === "respond_to_confirmation"
      ? Promise.resolve({
          ...result,
          outcome: "rejected",
          error_code: "CONFIRMATION_NOT_ARMED",
          error_message: guidance,
          data: {},
        })
      : undefined,
  );
  call = startCall(api);
  call.mainTool("respond_to_confirmation", {
    proposal_ref: "prop_misheard_1",
    decision: "confirm",
  });
  await pass(100);
  // The main dialogue made this decision, so it is sent as it was made.
  expect(decisions(calls)).toEqual(["confirm"]);
  expect(call.toolResponses().at(-1)?.response).toMatchObject({
    error_code: "CONFIRMATION_NOT_ARMED",
    error_message: guidance,
  });
});

// Out of scope here: the API alone still refuses this one, as before.
it("does not change what the OpenAI path sends without evidence", async () => {
  const { api, calls } = fakeApi();
  openAi = startOpenAiCall(api);
  await openAi.present();
  openAi.say();
  const judgment = await openAi.judgment();
  judgment.hear("不要");
  const callId = judgment.decide("confirm");
  // The caller goes on in the same tick, which withdraws the judged answer.
  openAi.inbound(callerFrames(Array(3).fill(2_000)));
  await pass(3_000);
  expect(decisions(calls)).toEqual(["confirm"]);
  expect(attested(calls)).toEqual([]);
  expect(openAi.output(callId)).toMatchObject({
    error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
  });
});
