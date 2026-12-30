// The worker half: the first yes is stored, its reply is lost, and the caller
// answers again. Real bridge, route, Gemini session, recovery and executor.
import type {
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openAiAnswer,
  startOpenAiCall,
  type OpenAiCall,
} from "../voice-consent-guard-coverage-20261223/openai-call";
import { PROPOSAL as OPENAI_PROPOSAL } from "../voice-confirm-reject-misheard-20261223/harness";
import {
  failed,
  heard,
  judged,
  PROPOSAL,
  startCall,
  turnComplete,
  useCallClock,
  type Call,
} from "../voice-silent-call-guard-20261224/harness";
import {
  answers,
  lookups,
  LOST,
  PREPARE,
  storingApi,
  type Decision,
  type Effect,
} from "./stored-api";

const REASK = "CONFIRMATION_ANSWER_DISCARDED";

let call: Call;
let openAi: OpenAiCall | undefined;
beforeEach(() => useCallClock());
afterEach(() => {
  (openAi ?? call).close();
  openAi = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Prepares a tool request. For default no-transcript Gemini on_demand
 * bookings, verifies N1 blocks with zero proposal/execution first, plays
 * non-empty model question audio, waits for a real new caller utterance, and
 * retries with the same valid locations. */
async function prepare(
  backend: ReturnType<typeof storingApi>,
  name: VoiceAgentToolCall["name"],
  args: object,
): Promise<VoiceToolExecutionResult> {
  const outputsBefore = outputs().length;
  const preparedBefore = backend.answered.prepared;
  const callsBefore = backend.calls.length;
  call.tool(name, args);
  await call.caller(500);
  const first = outputs()[outputsBefore];
  expect(first).toBeDefined();
  if (name !== "prepare_booking") return first!;

  expect(first).toMatchObject({
    tool: "prepare_booking",
    outcome: "needs_input",
    data: { reason: "timing_mode_mismatch" },
  });
  expect(first!.data).not.toHaveProperty("proposal_ref");
  expect(backend.answered.prepared).toBe(preparedBefore);
  expect(backend.calls).toHaveLength(callsBefore);

  call.speak(400);
  await call.caller(500);
  await call.caller(300, 2_000);
  await call.caller(400);

  const retryIndex = outputs().length;
  call.tool(name, args);
  await call.caller(500);
  const retry = outputs()[retryIndex];
  expect(retry).toBeDefined();
  return retry!;
}

/** The model has prepared a request, and its summary was played. */
async function start(backend: ReturnType<typeof storingApi>, effect?: Effect) {
  call = await startCall(backend.api);
  call.model = "mute";
  const [name, args] = PREPARE[effect ?? "create_booking"];
  const prepared = await prepare(backend, name, args);
  expect(prepared.outcome).toBe("ok");
  expect(typeof prepared.data.proposal_ref).toBe("string");
  expect(prepared.data.proposal_ref).toBe(PROPOSAL);
  expect(backend.answered.prepared).toBe(1);
  call.tool("present_confirmation", {
    proposal_ref: prepared.data.proposal_ref as string,
  });
  await call.caller(4_000);
  expect(call.readbacks()).toEqual(["completed"]);
}
/** Results of judged answers, as the main model received them. */
const told = () =>
  call.wires[0]!.sent.flatMap((frame) => {
    const text = String(frame.clientContent?.turns?.[0]?.parts?.[0]?.text);
    const [, json] = text.split("[CONFIRMATION_RESULT] ");
    return json ? [JSON.parse(json) as VoiceToolExecutionResult] : [];
  });
/** Replies to the tool calls of the main model. */
const outputs = () =>
  call.wires[0]!.sent.flatMap((frame) =>
    (
      (frame.toolResponse?.functionResponses ?? []) as {
        response: VoiceToolExecutionResult;
      }[]
    ).map(({ response }) => response),
  );

/** What the model was asked to say, apart from results. */
const prompted = () =>
  call.spoken().filter((type) => type !== "CONFIRMATION_RESULT");

async function say(decision: Decision, end: object = turnComplete) {
  const wire = await call.answer();
  expect(wire, "judgment").toBeDefined();
  wire!.message(judged(decision, PROPOSAL));
  wire!.message(heard(decision === "confirm" ? "好" : "不要", true));
  wire!.message(end);
}
/** Agrees, and never hears back. */
async function agree(
  backend: ReturnType<typeof storingApi>,
  lost: keyof typeof LOST,
) {
  backend.answered.replies.push(LOST[lost]);
  await say("confirm");
  await call.caller(600);
  expect(answers(backend.calls)).toEqual(["confirm with evidence"]);
}
const receipt = (instruction = "這筆叫車訂單先前已經成立") => ({
  outcome: "ok",
  data: {
    booking_ref: "ORD-1",
    receipt_status: "succeeded",
    receipt_instruction: expect.stringContaining(instruction),
  },
});

/** Second answers, and how the caller is described in the receipt. */
const SECOND: [string, () => Promise<void>, string?][] = [
  ["yes", () => say("confirm")],
  ["unclear", () => say("unclear")],
  ["no", () => say("reject"), "表示不要"],
  ["a correction", () => say("correct"), "表示要更正"],
  ["yes, evidence lost", () => say("confirm", { goAway: {} })],
  ["too long to be judged", () => call.caller(9_000, 2_000)],
];
describe.each(["dropped", "overtaken"] as const)("the reply was %s", (lost) => {
  it.each(SECOND)("second answer: %s", async (_name, second, objection) => {
    const backend = storingApi();
    await start(backend);
    await agree(backend, lost);
    const before = told().length;
    await second();
    await call.caller(2_000);

    const results = told().slice(before);
    expect(results).toMatchObject([receipt()]);
    const instruction = String(results[0]!.data.receipt_instruction);
    for (const text of ["表示不要", "表示要更正"])
      expect(instruction.includes(text)).toBe(text === objection);
    expect(results[0]!.suggested_next_actions).toEqual(
      objection && [
        "prepare_booking_cancellation",
        "prepare_booking_change",
        "request_handoff",
      ],
    );
    // Nobody is told that it is open, and nobody is asked again.
    expect(call.spoken()).not.toContain(REASK);
    expect(backend.answered.stored).toBe(1);
    const count = backend.calls.length;
    await call.caller(3_000);
    expect(backend.calls).toHaveLength(count);
  });
});

it.each(["confirm", "reject", "correct"] as const)(
  "only asks for the receipt when an overtaken answer is followed by %s",
  async (decision) => {
    const backend = storingApi();
    await start(backend);
    await agree(backend, "overtaken");
    await say(decision);
    await call.caller(1_000);
    expect(answers(backend.calls)).toEqual([
      "confirm with evidence",
      "unclear",
    ]);
    expect(backend.calls.at(-1)!.context.sourceUtteranceRefs).toEqual([]);
    // The worker still knows the task, so the same trip is not prepared again.
    const duplicate = await prepare(backend, ...PREPARE.create_booking);
    expect(duplicate).toMatchObject({
      outcome: "rejected",
      suggested_next_actions: ["get_operation_status"],
      data: { operation_ref: "op_1" },
    });
    expect(backend.answered.prepared).toBe(1);
  },
);

it("saves the task as stored, for a new connection", async () => {
  const backend = storingApi();
  await start(backend);
  await agree(backend, "dropped");
  expect(backend.savedTask()).toMatchObject({ status: "prepared" });
  await say("reject");
  await call.caller(1_000);
  expect(backend.savedTask()).toMatchObject({
    status: "succeeded",
    activeProposalRef: null,
    resourceRefs: ["ORD-1"],
  });
});

it.each([
  [
    "create_booking",
    "這筆叫車訂單先前已經成立",
    ["prepare_booking_cancellation", "prepare_booking_change"],
  ],
  [
    "change_booking",
    "這筆訂單先前已經更改完成",
    ["prepare_booking_change", "prepare_booking_cancellation"],
  ],
  ["cancel_booking", "這筆訂單先前已經取消完成", ["prepare_booking"]],
  ["schedule_callback", "這筆專人回電先前已經登記", []],
  ["create_customer_case", "這筆需求先前已經受理", []],
] as const)(
  "a no to a stored %s offers what exists",
  async (effect, text, next) => {
    const backend = storingApi(effect);
    await start(backend, effect);
    await agree(backend, "overtaken");
    await say("reject");
    await call.caller(1_000);
    expect(told()).toMatchObject([
      {
        ...receipt(text),
        suggested_next_actions: [...next, "request_handoff"],
      },
    ]);
    const { receipt_instruction } = told()[0]!.data;
    for (const tool of next) expect(receipt_instruction).toContain(tool);
  },
);

it("does not call a stored request done before it succeeded", async () => {
  const backend = storingApi();
  backend.answered.receiptStatus = "processing";
  await start(backend);
  await agree(backend, "dropped");
  await say("reject");
  await call.caller(1_000);
  expect(told().at(-1)).toMatchObject({
    outcome: "ok",
    data: {
      receipt_status: "processing",
      receipt_instruction: expect.stringMatching(
        /不要說已完成，也不要說沒有送出.*get_operation_status/,
      ),
    },
    suggested_next_actions: ["get_operation_status", "request_handoff"],
  });
});

it.each(["reject", "unclear", "confirm"] as const)(
  "answers a repeated %s of the main dialogue with the receipt",
  async (decision) => {
    const backend = storingApi();
    await start(backend);
    await say("confirm");
    await call.caller(1_000);
    // A reply that arrives is not a repetition.
    expect(told()).toHaveLength(1);
    expect(told()[0]!.data).not.toHaveProperty("receipt_instruction");
    call.tool("respond_to_confirmation", { proposal_ref: PROPOSAL, decision });
    await call.caller(500);
    expect(outputs().at(-1)).toMatchObject(receipt());
  },
);

it("tells a silent caller before a transfer is requested", async () => {
  const backend = storingApi();
  await start(backend);
  await agree(backend, "dropped");
  await call.caller(12_000);
  // The lookup is no answer of the caller, so it names no words of theirs.
  expect(lookups(backend.calls)).toMatchObject([
    { decision: "unclear", context: { sourceUtteranceRefs: [] } },
  ]);
  expect(told().at(-1)).toMatchObject(receipt());
  expect(backend.calls.map(({ toolCall }) => toolCall.name)).not.toContain(
    "request_handoff",
  );
  expect(
    call.spoken().filter((type) => /LIMIT|HANDOFF|DISCARD/.test(type)),
  ).toEqual([]);
});

it.each(["confirm", "unclear", "reject"] as const)(
  "OpenAI: a second %s gets the receipt too",
  async (decision) => {
    const backend = storingApi("create_booking", OPENAI_PROPOSAL);
    openAi = startOpenAiCall(backend.api);
    await openAi.present();
    backend.answered.replies.push(LOST.dropped);
    await openAiAnswer(openAi, "confirm", "好");
    expect(backend.answered.stored).toBe(1);
    const { callId } = await openAiAnswer(
      openAi,
      decision,
      decision === "confirm" ? "好" : "不要",
    );
    expect(openAi.output(callId)).toMatchObject(receipt());
    expect(openAi.told()).toEqual([]);
    expect(backend.answered.stored).toBe(1);
  },
);

describe("nothing was stored", () => {
  it("keeps an overtaken proposal refused", async () => {
    const backend = storingApi();
    backend.answered.accepts = false;
    await start(backend);
    await agree(backend, "overtaken");
    await say("confirm");
    await call.caller(1_000);
    expect(answers(backend.calls)).toEqual([
      "confirm with evidence",
      "unclear",
    ]);
    expect(told()).toMatchObject([
      { outcome: "rejected", error_code: "PROPOSAL_EXPIRED" },
    ]);
  });

  it("takes a no to a question that is still open, without a lookup", async () => {
    const backend = storingApi();
    backend.answered.accepts = false;
    await start(backend);
    await agree(backend, "dropped");
    await say("reject");
    await call.caller(1_000);
    expect(answers(backend.calls)).toEqual(["confirm with evidence", "reject"]);
    expect(told().at(-1)).toMatchObject({
      outcome: "ok",
      data: { decision_status: "rejected" },
    });
  });

  it.each([
    ["is still being stored", failedAnswer("OPERATION_PENDING", "rejected")],
    ["cannot be read", failedAnswer("CAPABILITY_UNAVAILABLE", "unavailable")],
  ])("does not call it expired while the result %s", async (_name, reply) => {
    const backend = storingApi();
    backend.answered.accepts = false;
    await start(backend);
    await agree(backend, "overtaken");
    backend.answered.replies.push(() => reply);
    await say("confirm");
    await call.caller(1_000);
    expect(told()).toMatchObject([{ error_code: reply.error_code }]);
  });

  it.each([
    ["finds nothing", undefined],
    ["fails", LOST.dropped],
  ])(
    "asks again if the lookup %s, and accepts one yes",
    async (_name, reply) => {
      const backend = storingApi();
      backend.answered.accepts = false;
      await start(backend);
      await agree(backend, "dropped");
      backend.answered.replies.push(undefined, reply);
      // The executor lowers this one to unclear, which settles nothing.
      await say("confirm", { goAway: {} });
      await call.caller(500);
      expect(lookups(backend.calls)).toHaveLength(1);
      expect(prompted()).toEqual([REASK]);
      call.speak(400);
      await call.caller(1_500);
      backend.answered.accepts = true;
      await say("confirm");
      await call.caller(1_000);
      expect(backend.answered.stored).toBe(1);
      expect(told().at(-1)).toMatchObject({
        outcome: "ok",
        data: { receipt_status: "succeeded" },
      });
      expect(told().at(-1)!.data).not.toHaveProperty("receipt_instruction");
    },
  );

  it("asks again without a lookup if no confirm was sent, or it was answered", async () => {
    const backend = storingApi();
    backend.answered.accepts = false;
    await start(backend);
    await say("unclear");
    await call.caller(500);
    call.speak(400);
    await call.caller(1_500);
    backend.answered.replies.push(() =>
      failedAnswer("CONFIRMATION_SOURCE_AMBIGUOUS", "rejected"),
    );
    await say("confirm");
    await call.caller(500);
    expect(call.spoken()).toEqual([REASK, REASK]);
    expect(answers(backend.calls)).toEqual([
      "unclear",
      "confirm with evidence",
    ]);
  });

  it("transfers the caller if the question cannot be answered any more", async () => {
    const backend = storingApi();
    backend.answered.accepts = false;
    await start(backend);
    await agree(backend, "dropped");
    backend.answered.replies.push(() =>
      failedAnswer("CONFIRMATION_NOT_ARMED", "rejected"),
    );
    await call.caller(9_000, 2_000);
    await call.caller(1_000);
    expect(lookups(backend.calls)).toHaveLength(1);
    expect(prompted()).toEqual(["CONFIRMATION_HANDOFF_REQUESTED"]);
  });

  it("transfers a silent caller as before, after one lookup", async () => {
    const backend = storingApi();
    backend.answered.accepts = false;
    await start(backend);
    await agree(backend, "dropped");
    await call.caller(12_000);
    expect(lookups(backend.calls)).toHaveLength(1);
    expect(backend.calls.at(-1)!.toolCall.name).toBe("request_handoff");
    expect(call.spoken()).toContain("CONFIRMATION_HANDOFF_REQUESTED");
  });
});

it("leaves the word to a newer answer while it looks for the receipt", async () => {
  const backend = storingApi();
  backend.answered.accepts = false;
  await start(backend);
  await agree(backend, "dropped");
  let found!: (result: VoiceToolExecutionResult) => void;
  backend.answered.replies.push(
    undefined,
    () => new Promise<VoiceToolExecutionResult>((done) => (found = done)),
  );
  await say("confirm", { goAway: {} });
  await call.caller(500);
  expect(lookups(backend.calls)).toHaveLength(1);
  await call.caller(200, 2_000);
  found(failedAnswer("CONFIRMATION_NOT_ARMED", "rejected"));
  await call.caller(100, 2_000);
  expect(prompted()).toEqual([]);
});

function failedAnswer(
  code: Parameters<typeof failed>[1],
  outcome: Parameters<typeof failed>[2],
) {
  return failed("respond_to_confirmation", code, outcome);
}
