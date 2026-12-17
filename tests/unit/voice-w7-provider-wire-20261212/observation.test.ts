import { expect, it, onTestFinished, vi } from "vitest";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { subscribeNativeProviderObservation } from "../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket";
import { FramedNetworkTransport } from "../../../apps/voice-media-worker/src/providers/native-voice/native-network-transport";
import {
  MemorySocket,
  collect,
  delta,
  digest,
  done,
  fixture,
  headers,
  openAI,
  output,
  token,
  vertex,
} from "./memory";

async function connectGemini() {
  const { factory, url, sockets } = fixture(vertex);
  const session = new GeminiLiveDuplexSession(factory, {
    url,
    headers,
    voice: "Aoede",
    model:
      "projects/offline-project/locations/us-central1/publishers/google/models/offline-model",
  });
  onTestFinished(() => session.terminate());
  const connected = session.connect();
  const socket = sockets[0]!;
  socket.open();
  socket.frame({ setupComplete: {} });
  await connected;
  return { session, socket };
}

it("isolates a broken internal projection from socket delivery and shutdown", async () => {
  const socket = new MemorySocket();
  const transport = new FramedNetworkTransport(
    socket,
    Date.now() + 60_000,
    new AbortController().signal,
    undefined,
    (phase) => {
      if (phase === "sent")
        return Promise.reject(new Error("observer rejected"));
      throw new Error("projection failed");
    },
  );
  const received = vi.fn();
  const closed = vi.fn();
  transport.addEventListener("message", received);
  transport.addEventListener("close", closed);
  socket.open();
  transport.send("request");
  socket.receive("reply");
  transport.close();
  await Promise.resolve();
  expect(socket.sent).toEqual(["request"]);
  expect(received).toHaveBeenCalledExactlyOnceWith({ data: "reply" });
  expect(closed).toHaveBeenCalledTimes(1);
  expect(socket.readyState).toBe(3);
});

it("accepts a complete Gemini call on the actual adapter without claiming a delta, response ID or dispatcher execution", async () => {
  const { events } = collect();
  const { session, socket } = await connectGemini();
  const proposals: string[] = [];
  session.onEvent((event) => {
    if (event.kind === "tool_proposal") proposals.push(event.callId);
  });
  socket.frame(delta);
  const id = "gemini-wire-call";
  const call = {
    id,
    name: "search_service_knowledge",
    args: { query: "private content" },
  };
  socket.frame({ toolCall: { functionCalls: [call, call] } });
  expect(proposals).toEqual(["1:" + id]);
  session.submitToolResult(proposals[0]!, {
    tool: "search_service_knowledge",
    outcome: "ok",
    data: {},
    correlation_ref: "private",
  });
  session.terminate();
  expect(events.map((e) => e.event_type)).toEqual([
    "provider_connected",
    "arguments_complete",
    "arguments_complete",
    "tool_result_sent",
    "provider_disconnected",
  ]);
  for (const event of events.slice(1, -1)) {
    expect(event).toMatchObject({
      provider: "gemini_vertex",
      call_id_sha256: digest(id),
      tool_name: call.name,
    });
    expect(event).not.toHaveProperty("provider_turn_sha256");
  }
  expect(
    JSON.parse(socket.sent.at(-1)!).toolResponse.functionResponses[0].id,
  ).toBe(id);
});

it("observes Gemini empty arguments accepted by the adapter and pairs each result with its wire call", async () => {
  const { events } = collect();
  const { session, socket } = await connectGemini();
  const proposals: Array<{ callId: string; args: unknown }> = [];
  session.onEvent((event) => {
    if (event.kind === "tool_proposal") {
      proposals.push({ callId: event.callId, args: event.proposal.args });
    }
  });
  const name = "list_bookings";
  const malformed = [[], "{}", 42, false].map((args, index) => ({
    id: `malformed-${index}`,
    name,
    args,
  }));
  socket.frame({
    toolCall: {
      functionCalls: malformed,
    },
  });
  expect(proposals).toEqual([]);
  expect(events.map((event) => event.event_type)).toEqual([
    "provider_connected",
    ...malformed.map(() => "tool_result_sent"),
  ]);
  const malformedReplies = socket.sent.slice(1).map((sent) => JSON.parse(sent));
  expect(malformedReplies).toHaveLength(malformed.length);
  expect(malformedReplies).toMatchObject(
    malformed.map(({ id }) => ({
      toolResponse: {
        functionResponses: [
          {
            id,
            name,
            response: {
              tool: name,
              outcome: "invalid_input",
              error_code: "INVALID_TOOL_ARGUMENTS",
              retryable: true,
              data: {},
            },
          },
        ],
      },
    })),
  );

  const calls = [
    { id: "omitted-args", name },
    { id: "null-args", name, args: null },
    { id: "empty-object", name, args: {} },
  ];
  socket.frame({ toolCall: { functionCalls: calls } });
  expect(proposals).toEqual(
    calls.map(({ id }) => ({ callId: "1:" + id, args: {} })),
  );
  for (const { callId } of proposals) {
    session.submitToolResult(callId, {
      tool: name,
      outcome: "ok",
      data: {},
      correlation_ref: "synthetic-empty-args",
    });
  }
  expect(events).toHaveLength(1 + malformed.length + calls.length * 2);
  expect(events.slice(1)).toMatchObject([
    ...malformed.map(({ id }) => ({
      event_type: "tool_result_sent",
      call_id_sha256: digest(id),
      tool_name: name,
    })),
    ...calls.map(({ id }) => ({
      event_type: "arguments_complete",
      call_id_sha256: digest(id),
      tool_name: name,
    })),
    ...calls.map(({ id }) => ({
      event_type: "tool_result_sent",
      call_id_sha256: digest(id),
      tool_name: name,
    })),
  ]);
  expect(
    socket.sent
      .slice(-calls.length)
      .map((sent) => JSON.parse(sent).toolResponse.functionResponses[0].id),
  ).toEqual(calls.map(({ id }) => id));
});

it("projects only approved primitive metadata and never leaks arbitrary frame or credential content", () => {
  const { events } = collect();
  const { socket, transport } = fixture().connect();
  socket.frame({ ...delta, metadata: token });
  socket.frame(done("first-call"));
  socket.frame(done("other", "unknown-private-tool", { token }));
  socket.frame({ type: "response.output_audio.delta", delta: "raw-audio" });
  socket.frame({
    type: "response.output_audio_transcript.delta",
    delta: "transcript",
  });
  transport.send(output("first-call"));
  transport.send(
    JSON.stringify({
      type: "response.create",
      response: { instructions: "private-text" },
    }),
  );
  transport.close();
  const connection = events[0]!.connection_sha256;
  expect(connection).toMatch(/^[0-9a-f]{64}$/);
  const turn = digest(connection + ":original-response");
  const call = {
    provider_turn_sha256: turn,
    call_id_sha256: digest("first-call"),
  };
  const expected = [
    { event_type: "provider_connected" },
    {
      event_type: "argument_delta",
      event_id_sha256: digest("first-fragment"),
      ...call,
    },
    {
      event_type: "arguments_complete",
      event_id_sha256: digest("event-first-call"),
      tool_name: "search_service_knowledge",
      ...call,
    },
    {
      event_type: "tool_result_sent",
      tool_name: "search_service_knowledge",
      ...call,
    },
    { event_type: "response_create" },
    { event_type: "provider_disconnected", termination: "close" },
  ];
  expect(events).toStrictEqual(
    expected.map((fields, index) => ({
      provider: "openai",
      connection_sha256: connection,
      sequence: index + 1,
      ...fields,
    })),
  );
  expect(events.every(Object.isFrozen)).toBe(true);
});

it("does not reassemble socket fragments, inspect tool payloads or turn other protocols into deltas", () => {
  const { events } = collect();
  const { socket, transport } = fixture().connect();
  const inbound: unknown[] = [];
  transport.addEventListener("message", (event) => {
    inbound.push(event.data);
  });
  const text = JSON.stringify(delta);
  for (const frame of [text.slice(0, -3), text.slice(-3), "{", "null", "[]"])
    socket.receive(frame);
  socket.frame({
    toolCall: { functionCalls: [{ name: "list_bookings", id: "x", args: {} }] },
  });
  socket.frame({ ...delta, delta: 42 });
  socket.frame({ ...delta, call_id: null });
  socket.frame({ ...done("wrong"), arguments: {} });
  socket.frame(JSON.parse(output("wrong-direction")));
  transport.send(text);
  expect(events.map((e) => e.event_type)).toEqual(["provider_connected"]);
  expect(inbound).toHaveLength(10);
  socket.receive(new TextEncoder().encode(text).buffer);
  expect(events.at(-1)?.event_type).toBe("argument_delta");
  expect(inbound.at(-1)).toBe(text);
  socket.receive(Uint8Array.of(0xff).buffer);
  expect(events.at(-1)).toMatchObject({
    event_type: "provider_disconnected",
    termination: "error",
  });
  expect(socket.readyState).toBe(3);
});

it("keeps unobserved and stopped sockets inert, isolates listener failures and ignores late close events", async () => {
  const hosted = fixture();
  const prior = hosted.connect();
  const bad = vi.fn(() => {
    throw new Error("observer failure");
  });
  const rejected = vi.fn(async () => {
    throw new Error("async observer failure");
  });
  onTestFinished(subscribeNativeProviderObservation(bad));
  onTestFinished(subscribeNativeProviderObservation(rejected));
  const { events, stop } = collect();
  const peer = collect();
  prior.socket.frame(delta);
  expect(events).toEqual([]);
  const { socket, transport } = hosted.connect();
  socket.frame(delta);
  stop();
  stop();
  socket.frame(done("first-call"));
  transport.send(output("first-call"));
  await Promise.resolve();
  expect(socket.readyState).toBe(1);
  transport.close();
  socket.close();
  socket.frame(delta);
  expect(events.map((e) => e.event_type)).toEqual([
    "provider_connected",
    "argument_delta",
  ]);
  expect(peer.events.map((e) => e.event_type)).toEqual([
    "provider_connected",
    "argument_delta",
    "arguments_complete",
    "tool_result_sent",
    "provider_disconnected",
  ]);
  expect(bad).toHaveBeenCalledTimes(5);
  expect(rejected).toHaveBeenCalledTimes(5);
});

it("isolates reused wire IDs across simultaneous sockets, even when one is retired and replaced", () => {
  const { events } = collect();
  const hosted = fixture();
  const one = hosted.connect();
  const two = hosted.connect();
  one.socket.frame(done("shared"));
  two.socket.frame(done("shared", "get_booking", { booking_ref: "book" }));
  two.transport.send(output("shared"));
  one.transport.send(output("shared"));
  one.transport.close();
  const three = hosted.connect();
  three.transport.send(output("shared"));
  one.socket.frame(delta);
  two.transport.close();
  three.transport.close();
  const streams = events
    .filter((e) => e.event_type === "provider_connected")
    .map((start) =>
      events.filter((e) => e.connection_sha256 === start.connection_sha256),
    );
  expect(streams).toHaveLength(3);
  for (const stream of streams) {
    expect(stream.map((e) => e.sequence)).toEqual(stream.map((_, i) => i + 1));
  }
  const [a, b, c] = streams.map(
    (stream) => stream.find((e) => e.event_type === "tool_result_sent")!,
  );
  expect(a?.tool_name).toBe("search_service_knowledge");
  expect(b?.tool_name).toBe("get_booking");
  expect(a?.provider_turn_sha256).not.toBe(b?.provider_turn_sha256);
  expect(c?.call_id_sha256).toBe(digest("shared"));
  expect(c).not.toHaveProperty("tool_name");
  expect(c).not.toHaveProperty("provider_turn_sha256");
});

it("does not attribute a reused call ID to a guessed provider turn", () => {
  const { events } = collect();
  const { socket, transport } = fixture().connect();
  socket.frame(done("ambiguous"));
  socket.frame({
    ...done("ambiguous"),
    response_id: "another-response",
    event_id: "another-event",
  });
  transport.send(output("ambiguous"));
  expect(events.at(-1)).toMatchObject({
    event_type: "tool_result_sent",
    call_id_sha256: digest("ambiguous"),
  });
  expect(events.at(-1)).not.toHaveProperty("provider_turn_sha256");
});

it("ignores malformed OpenAI argument envelopes without losing the original result turn", () => {
  const { events } = collect();
  const { socket, transport } = fixture().connect();
  const received = vi.fn();
  transport.addEventListener("message", received);
  const completed = { ...done(delta.call_id), output_index: 1 };
  socket.frame({ ...delta, output_index: 1 });
  socket.frame(completed);

  const malformed = [
    { item_id: undefined },
    { item_id: "" },
    { item_id: 42 },
    { output_index: undefined },
    { output_index: "0" },
    { output_index: -1 },
    { output_index: 0.5 },
  ];
  for (const overrides of malformed) {
    socket.frame({ ...delta, ...overrides });
    socket.frame({
      ...completed,
      response_id: "another-response",
      event_id: "another-event",
      ...overrides,
    });
  }
  transport.send(output(delta.call_id));

  expect(received).toHaveBeenCalledTimes(2 + malformed.length * 2);
  expect(events.map((event) => event.event_type)).toEqual([
    "provider_connected",
    "argument_delta",
    "arguments_complete",
    "tool_result_sent",
  ]);
  const turn = digest(events[0]!.connection_sha256 + ":" + delta.response_id);
  for (const event of events.slice(1)) {
    expect(event).toMatchObject({
      call_id_sha256: digest(delta.call_id),
      provider_turn_sha256: turn,
    });
  }
});

it("never reports a rejected send, and preserves grant, expiry, endpoint, revocation and Vertex setup checks", () => {
  const { events } = collect();
  const denied = fixture(openAI, false);
  const expired = fixture(openAI, true, Date.now() - 1);
  const hosted = fixture();
  expect(denied.connect).toThrow(/not authorized/);
  expect(expired.connect).toThrow(/not authorized/);
  expect(() => hosted.factory(hosted.url + "/other", headers)).toThrow(
    /not authorized/,
  );
  expect(() =>
    hosted.factory(hosted.url, { ...headers, extra: "header" }),
  ).toThrow(/single bearer/);
  expect([
    ...denied.sockets,
    ...expired.sockets,
    ...hosted.sockets,
  ]).toHaveLength(0);
  expect(events).toEqual([]);
  const invalid = fixture(vertex).connect();
  expect(() =>
    invalid.transport.send(JSON.stringify({ setup: { model: "other" } })),
  ).toThrow(/rejected/);
  expect(invalid.socket.sent).toEqual([]);
  const failed = hosted.connect();
  failed.socket.failSend = true;
  expect(() => failed.transport.send(output("failed"))).toThrow(
    /could not send/,
  );
  const revoked = hosted.connect();
  hosted.revoke.abort();
  expect(() => revoked.transport.send(output("revoked"))).toThrow(/not open/);
  expect(events.map((e) => e.event_type)).toEqual(
    Array(3).fill(["provider_connected", "provider_disconnected"]).flat(),
  );
  expect(events.filter((e) => e.termination === "error")).toHaveLength(3);
});
