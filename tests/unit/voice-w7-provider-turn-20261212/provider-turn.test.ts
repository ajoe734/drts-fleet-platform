import { expect, it, onTestFinished, vi } from "vitest";
import {
  trustedExecutionContextSchema,
  type TrustedExecutionContext,
} from "@drts/contracts";
import type {
  NativeVoiceTransportLike,
  NativeVoiceTransportEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  OpenAiRealtimeDuplexSession,
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
} from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import {
  NativeVoiceCallRoute,
  type NativeVoiceToolCallMeta,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { createNativeToolCallExecutor } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
class Transport implements NativeVoiceTransportLike {
  constructor(private readonly connection: number) {}
  private listeners = new Map<
    string,
    (event: NativeVoiceTransportEvent) => void
  >();
  sent: string[] = [];
  private sequence = 0;
  addEventListener(
    type: string,
    listener: (event: NativeVoiceTransportEvent) => void,
  ) {
    this.listeners.set(type, listener);
  }
  send(data: string | Uint8Array) {
    this.sent.push(
      typeof data === "string" ? data : new TextDecoder().decode(data),
    );
  }
  open() {
    this.listeners.get("open")?.({});
  }
  close() {
    this.listeners.get("close")?.({});
  }
  receive(frame: object) {
    this.listeners.get("message")?.({ data: JSON.stringify(frame) });
  }
  event(frame: object) {
    this.receive({
      ...frame,
      event_id: `wire-${this.connection}-event-${++this.sequence}`,
    });
  }
  ready() {
    this.open();
    this.event({
      type: "session.created",
      session: { id: "memory-session", type: "realtime" },
    });
  }
  start(id: string) {
    this.event({
      type: "response.created",
      response: { id, status: "in_progress" },
    });
  }
  finish(id: string) {
    this.event({
      type: "response.done",
      response: { id, status: "completed" },
    });
  }
  propose(
    response: string,
    call: string,
    name = "search_service_knowledge",
    args: object = { query: "synthetic question" },
  ) {
    this.event({
      type: "response.function_call_arguments.done",
      response_id: response,
      item_id: "item-" + call,
      output_index: 0,
      call_id: call,
      name,
      arguments: JSON.stringify(args),
    });
  }
  frames(type: string) {
    return this.sent.map((s) => JSON.parse(s)).filter((e) => e.type === type);
  }
  results() {
    return this.frames("conversation.item.create").map((e) => [
      e.item.call_id,
      JSON.parse(e.item.output).correlation_ref,
    ]);
  }
}

function deferred() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

function setup(gemini = false, getAccessToken?: () => Promise<string>) {
  const sockets: Transport[] = [];
  const factory = () => {
    const socket = new Transport(sockets.length + 1);
    sockets.push(socket);
    return socket;
  };
  const adapter = gemini
    ? new GeminiLiveDuplexSession(factory, {
        url: "wss://example.invalid",
        headers: {},
        ...(getAccessToken ? { getAccessToken } : {}),
        model: "models/fixture",
        voice: "Aoede",
      })
    : new OpenAiRealtimeDuplexSession(
        factory,
        "wss://example.invalid",
        "in-memory",
        DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
      );
  const contexts: TrustedExecutionContext[] = [];
  const metadata: NativeVoiceToolCallMeta[] = [];
  const waiting = new Map<string, ReturnType<typeof deferred>>();
  const api: Parameters<typeof createNativeToolCallExecutor>[0] = {
    getSession: async () =>
      ({
        session: {
          voiceSessionId: "session",
          resourceScopeId: "scope",
          sessionVersion: 3,
          routeProfileVersion: 1,
          leaseEpoch: 2,
        },
      }) as never,
    issueCapability: async () => ({ token: "memory" }) as never,
    executeToolCall: async (_sessionId, _token, request) => {
      const context = trustedExecutionContextSchema.parse(
        request.trustedContext,
      );
      contexts.push(context);
      const gate = deferred();
      waiting.set(context.providerCallId, gate);
      await gate.ready;
      return {
        tool: request.toolCall.name,
        outcome: "ok",
        correlation_ref: context.executionRef,
        data: {},
      };
    },
  };
  const execute = createNativeToolCallExecutor(api);
  const sendAudio = vi.fn();
  const route = new NativeVoiceCallRoute({
    sessionId: "session",
    scopeId: "scope",
    principalId: "worker",
    outputSampleRateHz: 8000,
    pbx: { sendAudio, flush: vi.fn() },
    createDuplexSession: () => adapter,
    executeToolCall: (proposal, id, signal, meta) => {
      metadata.push(meta!);
      return execute("session", proposal, id, signal, meta);
    },
  });
  onTestFinished(() => route.close());
  async function finish(call: string) {
    expect(waiting.has(call)).toBe(true);
    waiting.get(call)!.release();
    await tick();
  }
  return {
    adapter,
    route,
    get socket() {
      return sockets[0]!;
    },
    sockets,
    sendAudio,
    api,
    contexts,
    metadata,
    finish,
  };
}

it("keeps one real response and two original call IDs through reverse completion and a single scheduler trigger", async () => {
  const { socket, contexts, finish } = setup();
  socket.ready();
  socket.start("wire-turn-a");
  socket.propose("wire-turn-a", "slow", "get_booking", {
    booking_ref: "fixture-booking",
  });
  socket.propose("wire-turn-a", "fast");
  socket.propose("wire-turn-a", "fast");
  socket.finish("wire-turn-a");
  await tick();
  expect(
    contexts.map((c) => [
      c.providerConnectionGeneration,
      c.providerResponseId,
      c.providerCallId,
      c.executionRef,
    ]),
  ).toEqual([
    [1, "wire-turn-a", "slow", "exec_slow"],
    [1, "wire-turn-a", "fast", "exec_fast"],
  ]);
  await finish("fast");
  expect(socket.results()).toEqual([["fast", "exec_fast"]]);
  expect(socket.frames("response.create")).toHaveLength(0);
  await finish("slow");
  expect(socket.results()).toEqual([
    ["fast", "exec_fast"],
    ["slow", "exec_slow"],
  ]);
  expect(socket.frames("response.create")).toHaveLength(1);
});

it("captures the admitting turn of a serialized write across a later response and rejects late proposals and repeated calls", async () => {
  const { socket, contexts, finish } = setup();
  socket.ready();
  socket.start("first-turn");
  socket.propose("first-turn", "read");
  socket.propose("first-turn", "write", "prepare_callback", {
    contact_ref: "fixture",
    callback_window: "tomorrow",
    pending_goal: "help",
  });
  socket.finish("first-turn");
  socket.start("next-turn");
  socket.propose("first-turn", "late");
  socket.propose("next-turn", "read");
  socket.propose("next-turn", "next");
  socket.finish("next-turn");
  await tick();
  expect(contexts.map((c) => c.providerCallId)).toEqual(["read"]);
  await finish("read");
  expect(contexts.map((c) => c.providerCallId)).toEqual(["read", "write"]);
  expect(contexts[1]?.providerResponseId).toBe("first-turn");
  await finish("write");
  expect(contexts[2]?.providerResponseId).toBe("next-turn");
  await finish("next");
  expect(socket.results()).toEqual([
    ["read", "exec_read"],
    ["write", "exec_write"],
    ["next", "exec_next"],
  ]);
  expect(socket.frames("response.create")).toHaveLength(1);
});

it("keeps the provider generation independent from a caller barge-in and rejects old response audio/tool attribution", async () => {
  const { socket, route, contexts, metadata, finish, sendAudio } = setup();
  socket.ready();
  socket.start("old");
  socket.propose("old", "old-call");
  await tick();
  route.handleInboundAudio(new Uint8Array(160).fill(0x1e));
  socket.propose("old", "barred");
  socket.start("new");
  const audio = (id: string) =>
    socket.event({
      type: "response.output_audio.delta",
      response_id: id,
      item_id: "audio-" + id,
      output_index: 0,
      content_index: 0,
      delta: Buffer.alloc(160, 0xff).toString("base64"),
    });
  audio("old");
  expect(sendAudio).not.toHaveBeenCalled();
  audio("new");
  expect(sendAudio).toHaveBeenCalledTimes(1);
  socket.propose("new", "new-call");
  await tick();
  expect(
    contexts.map((c) => [c.providerConnectionGeneration, c.providerResponseId]),
  ).toEqual([
    [1, "old"],
    [1, "new"],
  ]);
  expect(metadata[1]!.playbackGeneration).toBeGreaterThan(
    metadata[0]!.playbackGeneration,
  );
  await finish("old-call");
  expect(socket.frames("response.create")).toHaveLength(0);
  socket.finish("new");
  await finish("new-call");
  expect(socket.results()).toEqual([
    ["old-call", "exec_old-call"],
    ["new-call", "exec_new-call"],
  ]);
  expect(socket.frames("response.create")).toHaveLength(1);
});

it("fences an old in-flight reply and queued mutation after the real OpenAI adapter reconnects", async () => {
  const { adapter, socket, sockets, contexts, finish } = setup();
  socket.ready();
  socket.start("old");
  socket.propose("old", "pending");
  socket.propose("old", "queued", "prepare_callback", {
    contact_ref: "fixture",
    callback_window: "tomorrow",
    pending_goal: "help",
  });
  await tick();
  const connected = adapter.reconnect();
  const fresh = sockets.at(-1)!;
  fresh.open();
  await connected;
  fresh.receive({
    type: "session.created",
    event_id: "new-session",
    session: { id: "second", type: "realtime" },
  });
  socket.propose("old", "stale-connection");
  fresh.start("new");
  fresh.propose("new", "pending");
  fresh.propose("new", "fresh");
  fresh.finish("new");
  await finish("pending");
  expect(
    contexts.map((c) => [
      c.providerConnectionGeneration,
      c.providerResponseId,
      c.providerCallId,
    ]),
  ).toEqual([
    [1, "old", "pending"],
    [2, "new", "fresh"],
  ]);
  expect(socket.results()).toEqual([]);
  expect(fresh.results()).toEqual([]);
  expect(fresh.frames("response.create")).toHaveLength(0);
  await finish("fresh");
  expect(fresh.results()).toEqual([["fresh", "exec_fresh"]]);
  expect(fresh.frames("response.create")).toHaveLength(1);
});

it("keeps the first OpenAI response when session.created arrives before reconnect resolves", async () => {
  const { adapter, socket, sockets, contexts, finish } = setup();
  socket.ready();
  socket.start("old");
  socket.propose("old", "pending");
  await tick();
  const connected = adapter.reconnect();
  const fresh = sockets[1]!;
  fresh.ready();
  fresh.start("new");
  fresh.propose("new", "first");
  await connected;
  await tick();
  expect(contexts[1]).toMatchObject({
    providerConnectionGeneration: 2,
    providerResponseId: "new",
    providerCallId: "first",
  });
  await finish("first");
  expect(fresh.results()).toEqual([["first", "exec_first"]]);
  expect(fresh.frames("response.create")).toHaveLength(0);
  fresh.finish("new");
  expect(fresh.frames("response.create")).toHaveLength(1);
  await finish("pending");
  expect(fresh.results()).toEqual([["first", "exec_first"]]);
  expect(fresh.frames("response.create")).toHaveLength(1);
});

it("does not dispatch empty or malformed call IDs or elevate model-supplied fields", async () => {
  const { socket, contexts, finish } = setup();
  socket.ready();
  socket.start("wire");
  socket.event({
    type: "response.function_call_arguments.done",
    response_id: "wire",
    item_id: "missing-call-id",
    output_index: 0,
    name: "list_bookings",
    arguments: "{}",
  });
  for (const id of ["", " ", " padded ", "x".repeat(161)])
    socket.propose("wire", id);
  socket.propose("wire", "forged", "search_service_knowledge", {
    query: "question",
    providerResponseId: "fake",
    providerConnectionGeneration: 88,
  });
  socket.propose("wire", "valid");
  socket.finish("wire");
  await tick();
  expect(contexts.map((c) => c.providerCallId)).toEqual(["valid"]);
  await finish("valid");
});

it("preserves per-call fallbacks without authoritative connection metadata", async () => {
  const { socket, contexts, adapter, finish } = setup();
  socket.ready();
  vi.spyOn(adapter, "getConnectionGeneration").mockReturnValue(0);
  socket.start("untrusted");
  socket.propose("untrusted", "one");
  socket.propose("untrusted", "two");
  socket.finish("untrusted");
  await tick();
  expect(
    contexts.map((c) => [c.providerConnectionGeneration, c.providerResponseId]),
  ).toEqual([
    [0, "resp_one"],
    [0, "resp_two"],
  ]);
  await finish("one");
  await finish("two");
});

it("uses Gemini's live connection generation without promoting its local response counter to wire evidence", async () => {
  const { socket, sockets, adapter, contexts, finish } = setup(true);
  expect(adapter.getConnectionGeneration()).toBeUndefined();
  const ready = (s: Transport) => {
    s.open();
    s.receive({ setupComplete: {} });
  };
  const calls = (s: Transport, ids: string[]) =>
    s.receive({
      toolCall: {
        functionCalls: ids.map((id) => ({
          id,
          name: "list_bookings",
          args: {},
        })),
      },
    });
  ready(socket);
  calls(socket, ["", " leading", "one", "two", "one"]);
  await tick();
  expect(
    contexts.map((c) => [
      c.providerConnectionGeneration,
      c.providerResponseId,
      c.providerCallId,
    ]),
  ).toEqual([
    [1, "resp_1:one", "1:one"],
    [1, "resp_1:two", "1:two"],
  ]);
  await finish("1:two");
  await finish("1:one");
  expect(
    socket.sent
      .slice(1)
      .map((s) => JSON.parse(s).toolResponse.functionResponses[0].id),
  ).toEqual(["two", "one"]);
  const connected = adapter.reconnect();
  expect(adapter.getConnectionGeneration()).toBeUndefined();
  const next = sockets.at(-1)!;
  ready(next);
  await connected;
  calls(next, ["one"]);
  await tick();
  expect(contexts[2]).toMatchObject({
    providerConnectionGeneration: 2,
    providerResponseId: "resp_2:one",
    providerCallId: "2:one",
  });
  await finish("2:one");
  adapter.terminate();
  expect(adapter.getConnectionGeneration()).toBeUndefined();
});

it.each(["static", "refresh"])(
  "retires Gemini calls before the first new frame after %s setup",
  async (mode) => {
    const fixture = setup(
      true,
      mode === "refresh" ? async () => "fixture" : undefined,
    );
    const { adapter, contexts, sockets, finish, api } = fixture;
    const execute = vi.spyOn(api, "executeToolCall");
    const reconnects: number[] = [];
    adapter.onEvent((event) => {
      if (event.kind === "reconnected") reconnects.push(event.attempt);
    });
    const begin = (transport: Transport) => {
      transport.open();
      transport.receive({ setupComplete: {} });
      transport.receive({
        toolCall: {
          functionCalls: [{ id: "read", name: "list_bookings", args: {} }],
        },
      });
    };
    await tick();
    begin(fixture.socket);
    await tick();
    expect(contexts.map((c) => c.providerCallId)).toEqual(["1:read"]);
    const previous = execute.mock.calls[0]![3]!;
    const connected = adapter.reconnect();
    await tick();
    const fresh = sockets[1]!;
    begin(fresh);
    await connected;
    await tick();
    expect(reconnects).toEqual([1]);
    expect(previous.aborted).toBe(true);
    expect(contexts.map((c) => c.providerCallId)).toEqual(["1:read", "2:read"]);
    await finish("1:read");
    expect(fresh.sent).toHaveLength(1);
    await finish("2:read");
    expect(
      JSON.parse(fresh.sent[1]!).toolResponse.functionResponses[0].id,
    ).toBe("read");
  },
);

it("checks the live generation again if reconnect starts during capability acquisition", async () => {
  const { adapter, socket, sockets, api, contexts } = setup();
  socket.ready();
  const admission = deferred();
  const issue = vi
    .spyOn(api, "issueCapability")
    .mockImplementationOnce(async () => {
      await admission.ready;
      return { token: "old" } as never;
    });
  socket.start("waiting");
  socket.propose("waiting", "waiting-call");
  await tick();
  expect(issue).toHaveBeenCalledTimes(1);
  const connecting = adapter.reconnect();
  admission.release();
  await tick();
  expect(contexts).toEqual([]);
  expect(socket.results()).toEqual([]);
  const fresh = sockets.at(-1)!;
  fresh.open();
  await connecting;
  expect(fresh.results()).toEqual([]);
  expect(fresh.frames("response.create")).toHaveLength(0);
});

it("does not convert an empty or unbound provider response into same-turn evidence", async () => {
  const { socket, contexts } = setup();
  socket.ready();
  socket.propose("no-start", "unbound");
  socket.start("");
  socket.propose("", "empty");
  await tick();
  expect(contexts).toEqual([]);
  expect(socket.results()).toEqual([]);
});

it("rejects generation changes between response start and tool proposal", async () => {
  const { socket, contexts, adapter } = setup();
  socket.ready();
  socket.start("older");
  vi.spyOn(adapter, "getConnectionGeneration").mockReturnValue(7);
  socket.propose("older", "wrong-generation");
  await tick();
  expect(contexts).toEqual([]);
  expect(socket.results()).toEqual([]);
});
