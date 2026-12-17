import { expect, it, onTestFinished, vi } from "vitest";
import {
  OpenAiRealtimeDuplexSession,
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
} from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { NativeVoiceCallRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { collect, delta, digest, done, fixture, token } from "./memory";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function setup() {
  const { events } = collect();
  const hosted = fixture();
  const adapter = new OpenAiRealtimeDuplexSession(
    hosted.factory,
    hosted.url,
    token,
    DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
  );
  const dispatches: { call: string; afterSequence: number }[] = [];
  const releases = new Map<string, () => void>();
  const route = new NativeVoiceCallRoute({
    sessionId: "memory-session",
    scopeId: "memory-scope",
    principalId: "memory-worker",
    outputSampleRateHz: 8000,
    pbx: { sendAudio: vi.fn(), flush: vi.fn() },
    createDuplexSession: () => adapter,
    // This callback is the real scheduler's execution boundary. No observer
    // event is taken as proof that a wire message passed the contract.
    executeToolCall: async (proposal, call) => {
      dispatches.push({ call, afterSequence: events.at(-1)!.sequence });
      await new Promise<void>((resolve) => {
        releases.set(call, resolve);
      });
      return {
        tool: proposal.name,
        outcome: "ok",
        data: {},
        correlation_ref: call,
      };
    },
  });
  onTestFinished(() => route.close());
  const socket = hosted.sockets[0]!;
  socket.open();
  socket.frame({
    type: "session.created",
    event_id: "session-event",
    session: { type: "realtime", id: "session-id" },
  });
  socket.frame({
    type: "response.created",
    event_id: "response-event",
    response: { id: "original-response", status: "in_progress" },
  });
  const finish = () =>
    socket.frame({
      type: "response.done",
      event_id: "response-end",
      response: { id: "original-response", status: "completed" },
    });
  const release = async (call: string) => {
    expect(releases.has(call)).toBe(true);
    releases.get(call)!();
    await tick();
  };
  return { socket, events, dispatches, finish, release };
}

it("requires complete, schema-valid OpenAI arguments before the first dispatch and does not wait for response.done", async () => {
  const { socket, events, dispatches, finish, release } = setup();
  // A schema rejection sends a result without going through executeToolCall.
  const expectReplies = (
    ...expected: { call_id: string; output: object }[]
  ) => {
    expect(
      events
        .filter((e) => e.event_type === "tool_result_sent")
        .map((e) => e.call_id_sha256),
    ).toEqual(expected.map(({ call_id }) => digest(call_id)));
    const outputs = socket.sent
      .map((s) => JSON.parse(s))
      .filter((f) => f.type === "conversation.item.create")
      .map(({ item }) => ({ ...item, output: JSON.parse(item.output) }));
    expect(outputs).toMatchObject(
      expected.map((reply) => ({ type: "function_call_output", ...reply })),
    );
  };
  const malformedJson = {
    call_id: "bad-json",
    output: { outcome: "invalid_input", error_code: "INVALID_TOOL_ARGUMENTS" },
  };
  const rejection = {
    call_id: "bad-schema",
    output: { outcome: "invalid_input", error_code: "INVALID_TOOL_ARGUMENTS" },
  };
  const success = { call_id: "first-call", output: { outcome: "ok" } };
  socket.frame(delta);
  await tick();
  expect(events.at(-1)).toMatchObject({
    event_type: "argument_delta",
    call_id_sha256: digest("first-call"),
  });
  expect(dispatches).toEqual([]);
  socket.frame({ ...done("bad-json"), arguments: '{"query":' });
  await tick();
  expectReplies(malformedJson);
  const invalid = done("bad-schema", "search_service_knowledge", { query: 34 });
  socket.frame(invalid);
  await tick();
  expect(dispatches).toEqual([]);
  expectReplies(malformedJson, rejection);
  socket.frame({ ...invalid, event_id: "replayed-bad-schema" });
  socket.frame({ ...delta, event_id: "second-fragment", delta: 'question"}' });
  await tick();
  expect(dispatches).toEqual([]);
  const complete = done("first-call");
  socket.frame(complete);
  await tick();
  const observed = events.at(-1)!;
  expect(observed).toMatchObject({
    event_type: "arguments_complete",
    call_id_sha256: digest("first-call"),
  });
  expect(dispatches).toEqual([
    { call: "first-call", afterSequence: observed.sequence },
  ]);
  socket.frame(complete);
  socket.frame({ ...complete, event_id: "different-event-same-call" });
  await tick();
  expect(dispatches).toHaveLength(1);
  expect(
    events.filter((e) => e.event_id_sha256 === digest(complete.event_id)),
  ).toHaveLength(2);
  expectReplies(malformedJson, rejection);
  await release("first-call");
  expect(events.at(-1)?.event_type).toBe("tool_result_sent");
  expectReplies(malformedJson, rejection, success);
  socket.frame({ ...complete, event_id: "replayed-after-output" });
  await tick();
  expectReplies(malformedJson, rejection, success);
  finish();
  await tick();
  expect(events.slice(-2).map((e) => e.event_type)).toEqual([
    "response_done",
    "response_create",
  ]);
  expect(dispatches).toEqual([
    { call: "first-call", afterSequence: observed.sequence },
  ]);
  expectReplies(malformedJson, rejection, success);
  expect(events.filter((e) => e.event_type === "response_create")).toHaveLength(
    1,
  );
});

it("joins two same-turn results to the exact original call and emits a single response.create after both", async () => {
  const { socket, events, dispatches, finish, release } = setup();
  socket.frame(
    done("slow", "get_booking", { booking_ref: "synthetic-booking" }),
  );
  socket.frame(done("fast"));
  await tick();
  expect(dispatches.map((d) => d.call)).toEqual(["slow", "fast"]);
  finish();
  await release("fast");
  expect(events.at(-1)?.event_type).toBe("tool_result_sent");
  await release("slow");
  const calls = events.filter((e) => e.event_type === "arguments_complete");
  const results = events.filter((e) => e.event_type === "tool_result_sent");
  expect(calls.map((e) => e.call_id_sha256)).toEqual([
    digest("slow"),
    digest("fast"),
  ]);
  expect(calls[0]!.provider_turn_sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(calls[1]!.provider_turn_sha256).toBe(calls[0]!.provider_turn_sha256);
  expect(
    results.map((e) => [e.call_id_sha256, e.provider_turn_sha256, e.tool_name]),
  ).toEqual([
    [
      digest("fast"),
      calls[0]!.provider_turn_sha256,
      "search_service_knowledge",
    ],
    [digest("slow"), calls[0]!.provider_turn_sha256, "get_booking"],
  ]);
  expect(events.slice(-3).map((e) => e.event_type)).toEqual([
    "tool_result_sent",
    "tool_result_sent",
    "response_create",
  ]);
  expect(
    socket.sent
      .map((s) => JSON.parse(s))
      .filter((f) => f.type === "conversation.item.create")
      .map((f) => f.item.call_id),
  ).toEqual(["fast", "slow"]);
  expect(events.filter((e) => e.event_type === "response_create")).toHaveLength(
    1,
  );
});

it.each(["MR", "RMR", "RRM"])(
  "respects the real mutation barrier and drains %s exactly once",
  async (order) => {
    const { socket, events, dispatches, finish, release } = setup();
    const ids = [...order].map((kind, n) => kind + n);
    for (const id of ids) {
      socket.frame(
        id.startsWith("M")
          ? done(id, "prepare_callback", {
              contact_ref: "synthetic-ref",
              callback_window: "tomorrow",
              pending_goal: "callback",
            })
          : done(id),
      );
    }
    await tick();
    expect(dispatches.map((d) => d.call)).toEqual(
      ids.slice(0, order === "RRM" ? 2 : 1),
    );
    finish();
    for (const id of ids) {
      expect(events.some((e) => e.event_type === "response_create")).toBe(
        false,
      );
      await release(id);
    }
    expect(dispatches.map((d) => d.call)).toEqual(ids);
    expect(
      events
        .filter((e) => e.event_type === "tool_result_sent")
        .map((e) => e.call_id_sha256),
    ).toEqual(ids.map(digest));
    expect(
      events.filter((e) => e.event_type === "response_create"),
    ).toHaveLength(1);
  },
);
