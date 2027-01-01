import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  VOICE_AGENT_TOOL_NAMES,
  parseVoiceProviderToolCall,
} from "../../../packages/contracts/src/voice-agent-tools";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import {
  createNativeProviderProjection,
  type NativeProviderObservation,
} from "../../../apps/voice-media-worker/src/providers/native-voice/native-provider-observation";

type WireListener = (event: NativeVoiceTransportEvent) => void;

class FixtureWire implements NativeVoiceTransportLike {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<string, WireListener[]>();

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: WireListener,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(
      typeof data === "string" ? data : Buffer.from(data).toString("utf8"),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.listeners.get("close") ?? []) {
      listener({});
    }
  }

  open(): void {
    for (const listener of this.listeners.get("open") ?? []) {
      listener({});
    }
  }

  message(payload: object): void {
    const text = JSON.stringify(payload);
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data: text });
    }
  }

  sentJson(): Array<Record<string, unknown>> {
    return this.sent.map(
      (entry) => JSON.parse(entry) as Record<string, unknown>,
    );
  }
}

async function createGemini() {
  const wires: FixtureWire[] = [];
  const events: NativeVoiceDuplexEvent[] = [];
  const session = new GeminiLiveDuplexSession(
    () => {
      const wire = new FixtureWire();
      wires.push(wire);
      return wire;
    },
    {
      url: "wss://gemini.fixture.invalid",
      headers: {},
      model: "models/fixture-gemini-live",
      voice: "Aoede",
    },
  );
  session.onEvent((event) => events.push(event));
  const ready = session.connect();
  const wire = wires[0]!;
  wire.open();
  wire.message({ setupComplete: { sessionId: "gem-sess-1" } });
  await ready;
  return { session, wires, wire, events };
}

async function createOpenAi() {
  const wires: FixtureWire[] = [];
  const events: NativeVoiceDuplexEvent[] = [];
  let seq = 0;
  const session = new OpenAiRealtimeDuplexSession(
    () => {
      const wire = new FixtureWire();
      wires.push(wire);
      return wire;
    },
    "wss://openai.fixture.invalid/v1/realtime?model=test",
    "test-token",
  );
  session.onEvent((event) => events.push(event));
  const ready = session.connect();
  const wire = wires[0]!;
  wire.open();
  await ready;
  const emitServer = (target: FixtureWire, event: object) => {
    target.message({ event_id: `evt_${++seq}`, ...event });
  };
  emitServer(wire, {
    type: "session.created",
    session: { type: "realtime", id: "oai-sess-1" },
  });
  return { session, wires, wire, events, emitServer };
}

function openAiOutputs(wire: FixtureWire) {
  return wire
    .sentJson()
    .filter(
      (frame) =>
        frame.type === "conversation.item.create" &&
        (frame.item as Record<string, unknown> | undefined)?.type ===
          "function_call_output",
    );
}

function geminiToolResponses(wire: FixtureWire, startIndex = 0) {
  return wire
    .sentJson()
    .slice(startIndex)
    .filter((frame) => "toolResponse" in frame);
}

it("B02 gives both native sessions the same safe correction for all six rejected selections", async () => {
  const gemini = await createGemini();
  const openai = await createOpenAi();
  try {
    const name = "resolve_location";
    const responseId = "b02";
    openai.emitServer(openai.wire, {
      type: "response.created",
      response: { id: responseId, status: "in_progress" },
    });
    const send = (id: string, args: object) => {
      gemini.wire.message({
        toolCall: { functionCalls: [{ id, name, args }] },
      });
      openai.emitServer(openai.wire, {
        type: "response.function_call_arguments.done",
        response_id: responseId,
        item_id: `item_${id}`,
        output_index: 0,
        call_id: id,
        name,
        arguments: JSON.stringify(args),
      });
    };
    // Run 53110664504 records field presence, not values. Only 249 also
    // lacked the version. Use different synthetic refs to detect any echo.
    const sequences = [249, 315, 316, 323, 330, 331];
    const selection = {
      mode: "select",
      field: "pickup",
      location_task_ref: "private-location",
      candidate_ref: "private-candidate",
    };
    const version = { expected_resolution_version: 1 };
    for (const seq of sequences) {
      send(String(seq), {
        ...selection,
        task_ref: `private-task-${seq}`,
        ...(seq === 249 ? {} : version),
      });
    }
    for (const { events, wire } of [gemini, openai]) {
      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      expect(JSON.stringify([events, wire.sent])).not.toContain("private-");
    }
    const replies = geminiToolResponses(gemini.wire).map((frame) => {
      const { functionResponses } = frame.toolResponse as {
        functionResponses: [{ id: string; response: unknown }];
      };
      return functionResponses[0].response;
    });
    expect(replies).toHaveLength(sequences.length);
    expect(replies[0]).toMatchObject({
      tool: name,
      outcome: "invalid_input",
      error_code: "INVALID_TOOL_ARGUMENTS",
      retryable: true,
      data: {},
      error_message: expect.stringMatching(/omit task_ref/i),
    });
    expect(replies).toEqual(sequences.map(() => replies[0]));
    expect(
      openAiOutputs(openai.wire).map((frame) =>
        JSON.parse((frame.item as { output: string }).output),
      ),
    ).toEqual(replies);

    const corrected = { ...selection, ...version };
    send("corrected", corrected);
    send("corrected", corrected);
    for (const { events } of [gemini, openai]) {
      expect(events.filter((e) => e.kind === "tool_proposal")).toMatchObject([
        { proposal: { name, args: corrected } },
      ]);
    }
  } finally {
    gemini.session.terminate();
    openai.session.terminate();
  }
});

describe("VOICE-UNKNOWN-TOOL-REPLY-20261216: contract parser", () => {
  it("distinguishes UNKNOWN_TOOL from INVALID_TOOL_ARGUMENTS and keeps inputs off wire", () => {
    const unknown = parseVoiceProviderToolCall("create_booking_receipt", {
      secret_field: "secret_val",
    });
    expect(unknown.success).toBe(false);
    if (!unknown.success) {
      expect(unknown.feedback).toMatchObject({
        tool: "unknown",
        outcome: "invalid_input",
        error_code: "UNKNOWN_TOOL",
        retryable: false,
        data: {},
      });
      for (const name of VOICE_AGENT_TOOL_NAMES) {
        expect(unknown.feedback.error_message).toContain(name);
      }
      expect(unknown.feedback.error_message).not.toContain(
        "create_booking_receipt",
      );
      expect(unknown.feedback.error_message).not.toContain("secret_");
    }

    const nonObject = parseVoiceProviderToolCall("list_bookings", [
      "secret_elem",
    ]);
    expect(nonObject.success).toBe(false);
    if (!nonObject.success) {
      expect(nonObject.feedback).toMatchObject({
        tool: "list_bookings",
        outcome: "invalid_input",
        error_code: "INVALID_TOOL_ARGUMENTS",
        retryable: true,
        data: {},
      });
      expect(nonObject.feedback.error_message).toContain("JSON object");
      expect(nonObject.feedback.error_message).not.toContain("secret_");
    }
  });
});

describe("VOICE-UNKNOWN-TOOL-REPLY-20261216: Gemini Live unknown and malformed tool calls", () => {
  it("reproduces B01-reject: replies once with UNKNOWN_TOOL, keeps model input out of logs/receipts, and blocks second sendToolResponse", async () => {
    const { session, wire, events } = await createGemini();
    const observed: NativeProviderObservation[] = [];
    const project = createNativeProviderProjection("gemini_vertex", (e) =>
      observed.push(e),
    );
    project("open");

    try {
      const before = wire.sent.length;
      const frame = {
        toolCall: {
          functionCalls: [
            {
              id: "fn-seq-86",
              name: "create_booking_receipt",
              args: { secret_field: "secret_val" },
            },
          ],
        },
      };
      project("message", JSON.stringify(frame));
      wire.message(frame);
      for (const raw of wire.sent.slice(before)) {
        project("sent", raw);
      }

      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      const errors = events.filter((e) => e.kind === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        kind: "error",
        code: "voice_tool_proposal_invalid",
      });
      expect(JSON.stringify(events)).not.toContain("create_booking_receipt");
      expect(JSON.stringify(events)).not.toContain("secret_");

      const responses = geminiToolResponses(wire, before);
      expect(responses).toHaveLength(1);
      const fnResp = (
        responses[0]!.toolResponse as {
          functionResponses: Array<{
            id: string;
            name: string;
            response: Record<string, unknown>;
          }>;
        }
      ).functionResponses[0]!;
      expect(fnResp.id).toBe("fn-seq-86");
      // Gemini Live BidiGenerateContent FunctionResponse requires `name` on the
      // wire to match FunctionCall.name; this wire-only field must never leak
      // into response payload, duplex events, logs, or observation receipts.
      expect(fnResp.name).toBe("create_booking_receipt");
      expect(fnResp.response).toMatchObject({
        tool: "unknown",
        outcome: "invalid_input",
        error_code: "UNKNOWN_TOOL",
        retryable: false,
        data: {},
      });
      const msg = String(fnResp.response.error_message);
      for (const toolName of VOICE_AGENT_TOOL_NAMES) {
        expect(msg).toContain(toolName);
      }
      const serializedResp = JSON.stringify(fnResp.response);
      expect(serializedResp).not.toContain("create_booking_receipt");
      expect(serializedResp).not.toContain("secret_");
      expect(serializedResp).not.toMatch(/correlation_ref|call_id/);

      expect(JSON.stringify(observed)).not.toContain("create_booking_receipt");
      expect(
        observed.filter((o) => o.event_type === "tool_result_sent"),
      ).toHaveLength(0);

      expect(() =>
        session.sendToolResponse("1:fn-seq-86", { ok: true }),
      ).toThrow("no longer active");
    } finally {
      session.terminate();
    }
  });

  it("replies with INVALID_TOOL_ARGUMENTS for declared tools called with non-object args", async () => {
    const { session, wire, events } = await createGemini();
    try {
      const before = wire.sent.length;
      const badValues: unknown[] = [[], "secret-str", 42, false];
      const calls = [
        ...badValues.map((args, i) => ({
          id: `lb-${i}`,
          name: "list_bookings",
          args,
        })),
        ...badValues.map((args, i) => ({
          id: `rl-${i}`,
          name: "resolve_location",
          args,
        })),
      ];
      wire.message({ toolCall: { functionCalls: calls } });

      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      expect(events.filter((e) => e.kind === "error")).toHaveLength(
        calls.length,
      );
      const responses = geminiToolResponses(wire, before);
      expect(responses).toHaveLength(calls.length);
      for (const [index, call] of calls.entries()) {
        const fnResp = (
          responses[index]!.toolResponse as {
            functionResponses: Array<{
              id: string;
              name: string;
              response: Record<string, unknown>;
            }>;
          }
        ).functionResponses[0]!;
        expect(fnResp.id).toBe(call.id);
        expect(fnResp.name).toBe(call.name);
        expect(fnResp.response).toMatchObject({
          tool: call.name,
          outcome: "invalid_input",
          error_code: "INVALID_TOOL_ARGUMENTS",
          retryable: true,
          data: {},
        });
        expect(String(fnResp.response.error_message)).toContain("JSON object");
        expect(JSON.stringify(fnResp.response)).not.toContain("secret-str");
      }
    } finally {
      session.terminate();
    }
  });

  it("handles unknown non-string, empty, whitespace, missing, and oversized names safely", async () => {
    const { session, wire, events } = await createGemini();
    try {
      const before = wire.sent.length;
      const badNames = [
        { id: "u-empty", name: "", args: {} },
        { id: "u-ws", name: "   ", args: {} },
        { id: "u-num", name: 123, args: {} },
        { id: "u-missing", args: {} },
        { id: "u-long", name: "x".repeat(200), args: {} },
      ];
      wire.message({ toolCall: { functionCalls: badNames } });

      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      const responses = geminiToolResponses(wire, before);
      expect(responses).toHaveLength(badNames.length);
      for (const [index, entry] of badNames.entries()) {
        expect(responses[index]).toMatchObject({
          toolResponse: {
            functionResponses: [
              {
                id: entry.id,
                name: "unknown",
                response: {
                  tool: "unknown",
                  outcome: "invalid_input",
                  error_code: "UNKNOWN_TOOL",
                  retryable: false,
                  data: {},
                },
              },
            ],
          },
        });
      }
    } finally {
      session.terminate();
    }
  });

  it("never replies to invalid call IDs", async () => {
    const { session, wire, events } = await createGemini();
    try {
      const before = wire.sent.length;
      const invalidIds: unknown[] = [
        "",
        " ",
        " padded",
        "x".repeat(156),
        undefined,
        123,
      ];
      wire.message({
        toolCall: {
          functionCalls: invalidIds.flatMap((id) => [
            { id, name: "unknown_tool", args: {} },
            { id, name: "list_bookings", args: [] },
          ]),
        },
      });
      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      expect(events.filter((e) => e.kind === "error")).toHaveLength(
        invalidIds.length * 2,
      );
      expect(geminiToolResponses(wire, before)).toHaveLength(0);
    } finally {
      session.terminate();
    }
  });

  it("handles mixed valid and unknown calls in both orders within the same frame", async () => {
    for (const order of ["unknown_first", "valid_first"] as const) {
      const { session, wire, events } = await createGemini();
      try {
        const before = wire.sent.length;
        const unknownCall = {
          id: "u-mix",
          name: "nonexistent_tool",
          args: {},
        };
        const validCall = {
          id: "v-mix",
          name: "list_bookings",
          args: {},
        };
        wire.message({
          toolCall: {
            functionCalls:
              order === "unknown_first"
                ? [unknownCall, validCall]
                : [validCall, unknownCall],
          },
        });

        const proposals = events.filter((e) => e.kind === "tool_proposal");
        expect(proposals).toHaveLength(1);
        expect(proposals[0]).toMatchObject({
          callId: "1:v-mix",
          proposal: { name: "list_bookings", args: {} },
        });
        expect(geminiToolResponses(wire, before)).toHaveLength(1);
        expect(() => session.sendToolResponse("1:u-mix", { ok: true })).toThrow(
          "no longer active",
        );

        session.submitToolResult("1:v-mix", {
          tool: "list_bookings",
          outcome: "ok",
          data: {},
          correlation_ref: "corr-mix",
        });
        expect(geminiToolResponses(wire, before)).toHaveLength(2);
      } finally {
        session.terminate();
      }
    }
  });

  it("deduplicates duplicate wire IDs for unknown calls and cross-collisions with valid calls", async () => {
    const { session, wire, events } = await createGemini();
    try {
      const before = wire.sent.length;
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "dup-u", name: "unknown_a", args: {} },
            { id: "dup-u", name: "unknown_b", args: {} },
          ],
        },
      });
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "dup-u", name: "list_bookings", args: {} },
            { id: "valid-first", name: "list_bookings", args: {} },
            { id: "valid-first", name: "unknown_after_valid", args: {} },
          ],
        },
      });

      expect(events.filter((e) => e.kind === "tool_proposal")).toHaveLength(1);
      expect(events.filter((e) => e.kind === "tool_proposal")[0]).toMatchObject(
        { callId: "1:valid-first" },
      );
      expect(geminiToolResponses(wire, before)).toHaveLength(1);
    } finally {
      session.terminate();
    }
  });

  it("never replies to cancelled, interrupted, or old-connection unknown calls", async () => {
    const { session, wires, wire, events } = await createGemini();
    try {
      const before = wire.sent.length;
      wire.message({
        toolCallCancellation: { ids: ["cancel-same-frame"] },
        toolCall: {
          functionCalls: [
            { id: "cancel-same-frame", name: "unknown_tool", args: {} },
          ],
        },
      });
      wire.message({
        serverContent: { interrupted: true },
        toolCall: {
          functionCalls: [
            { id: "interrupted-same-frame", name: "unknown_tool", args: {} },
          ],
        },
      });
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "after-interrupt", name: "unknown_tool", args: {} },
          ],
        },
      });
      wire.message({ serverContent: { turnComplete: true } });
      expect(geminiToolResponses(wire, before)).toHaveLength(0);

      // Cancel mid-turn from an error listener
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "valid-turn", name: "list_bookings", args: {} },
          ],
        },
      });
      const unsub = session.onEvent((event) => {
        if (event.kind === "error") session.cancelResponse();
      });
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "cancelled-by-listener", name: "unknown_tool", args: {} },
          ],
        },
      });
      unsub();
      expect(geminiToolResponses(wire, before)).toHaveLength(0);
      expect(events.some((e) => e.kind === "cancelled")).toBe(true);

      const reconnected = session.reconnect();
      const fresh = wires.at(-1)!;
      fresh.open();
      fresh.message({ setupComplete: { sessionId: "gem-sess-2" } });
      await reconnected;

      const freshBefore = fresh.sent.length;
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "stale-socket", name: "unknown_tool", args: {} },
          ],
        },
      });
      expect(geminiToolResponses(wire, before)).toHaveLength(0);
      expect(geminiToolResponses(fresh, freshBefore)).toHaveLength(0);
    } finally {
      session.terminate();
    }
  });

  it("closes isolated confirmation immediately on unknown tool or malformed args without replying or retrying", async () => {
    for (const badCall of [
      { id: "iso-u", name: "unknown_tool", args: {} },
      { id: "iso-arr", name: "respond_to_confirmation", args: [] },
    ]) {
      const { session, wires, wire, events } = await createGemini();
      try {
        const controller = new AbortController();
        session.requestConfirmationDecision(
          {
            requestId: randomUUID(),
            audio: Uint8Array.of(0x7f, 0x7e),
            instructions: "confirm",
          },
          controller.signal,
        );
        const isolated = wires[1]!;
        isolated.open();
        isolated.message({ setupComplete: { sessionId: "iso-1" } });
        await Promise.resolve();

        const isoBefore = isolated.sent.length;
        const primaryBefore = wire.sent.length;
        isolated.message({ toolCall: { functionCalls: [badCall] } });

        expect(isolated.closed).toBe(true);
        expect(geminiToolResponses(isolated, isoBefore)).toHaveLength(0);
        expect(geminiToolResponses(wire, primaryBefore)).toHaveLength(0);
        expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      } finally {
        session.terminate();
      }
    }
  });

  it("bounds consecutive unknown tool replies at MAX_TOOL_CALLS (512)", async () => {
    const { session, wire, events } = await createGemini();
    try {
      const before = wire.sent.length;
      const calls = Array.from({ length: 515 }, (_, i) => ({
        id: `unk-${i}`,
        name: "unknown_tool",
        args: {},
      }));
      wire.message({ toolCall: { functionCalls: calls } });

      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      expect(events.filter((e) => e.kind === "error")).toHaveLength(515);
      expect(geminiToolResponses(wire, before)).toHaveLength(512);
    } finally {
      session.terminate();
    }
  });

  it("replies once per connection generation when the same unknown wire id is reused after reconnect", async () => {
    const { session, wires, wire } = await createGemini();
    try {
      const gen1Before = wire.sent.length;
      wire.message({
        toolCall: {
          functionCalls: [
            { id: "reused-gem-id", name: "unknown_tool", args: {} },
            { id: "reused-gem-id", name: "unknown_tool", args: {} },
          ],
        },
      });
      expect(geminiToolResponses(wire, gen1Before)).toHaveLength(1);

      const reconnected = session.reconnect();
      const fresh = wires.at(-1)!;
      fresh.open();
      fresh.message({ setupComplete: { sessionId: "gem-sess-reused" } });
      await reconnected;

      const gen2Before = fresh.sent.length;
      fresh.message({
        toolCall: {
          functionCalls: [
            { id: "reused-gem-id", name: "unknown_tool", args: {} },
            { id: "reused-gem-id", name: "unknown_tool", args: {} },
          ],
        },
      });
      expect(geminiToolResponses(fresh, gen2Before)).toHaveLength(1);
      expect(geminiToolResponses(wire, gen1Before)).toHaveLength(1);
    } finally {
      session.terminate();
    }
  });

  it("does not leak an unhandled exception when wire send throws during an unknown-tool reply", async () => {
    const { session, wire, events } = await createGemini();
    try {
      wire.send = () => {
        throw new Error("socket write EPIPE");
      };
      expect(() =>
        wire.message({
          toolCall: {
            functionCalls: [
              { id: "gem-send-fail", name: "unknown_tool", args: {} },
            ],
          },
        }),
      ).not.toThrow();

      expect(session.isConnected()).toBe(false);
      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      expect(
        events.filter(
          (e) =>
            e.kind === "error" && e.code === "voice_native_transport_error",
        ),
      ).toHaveLength(1);
      expect(
        events.filter(
          (e) => e.kind === "ended" && e.reason === "transport_error",
        ),
      ).toHaveLength(1);
    } finally {
      session.terminate();
    }
  });
});

describe("VOICE-UNKNOWN-TOOL-REPLY-20261216: OpenAI Realtime unknown and malformed tool calls", () => {
  it("replies once with UNKNOWN_TOOL function_call_output, leaks nothing, and rejects duplicate submitToolResult", async () => {
    const { session, wire, events, emitServer } = await createOpenAi();
    try {
      emitServer(wire, {
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      emitServer(wire, {
        type: "response.function_call_arguments.done",
        response_id: "resp_1",
        item_id: "item_86",
        output_index: 0,
        call_id: "fn-seq-86",
        name: "create_booking_receipt",
        arguments: JSON.stringify({ secret_field: "secret_val" }),
      });

      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      expect(events.filter((e) => e.kind === "error")).toHaveLength(1);
      expect(events.filter((e) => e.kind === "error")[0]).toMatchObject({
        kind: "error",
        code: "voice_tool_proposal_invalid",
      });

      const outputs = openAiOutputs(wire);
      expect(outputs).toHaveLength(1);
      const item = outputs[0]!.item as { call_id: string; output: string };
      expect(item.call_id).toBe("fn-seq-86");
      const parsed = JSON.parse(item.output) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        tool: "unknown",
        outcome: "invalid_input",
        error_code: "UNKNOWN_TOOL",
        retryable: false,
        data: {},
      });
      for (const toolName of VOICE_AGENT_TOOL_NAMES) {
        expect(String(parsed.error_message)).toContain(toolName);
      }

      const serializedAllSent = JSON.stringify(wire.sentJson());
      const serializedEvents = JSON.stringify(events);
      expect(serializedAllSent).not.toContain("create_booking_receipt");
      expect(serializedAllSent).not.toContain("secret_");
      expect(serializedEvents).not.toContain("create_booking_receipt");
      expect(serializedEvents).not.toContain("secret_");
      expect(item.output).not.toMatch(/correlation_ref|call_id/);

      session.submitToolResult("fn-seq-86", {
        tool: "list_bookings",
        outcome: "ok",
        data: {},
        correlation_ref: "corr-dup",
      });
      expect(openAiOutputs(wire)).toHaveLength(1);
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "diagnostic",
          code: "stale_response_ignored",
          detail: expect.objectContaining({
            reason: "duplicate_tool_result",
            callId: "fn-seq-86",
          }),
        }),
      );
    } finally {
      session.terminate();
    }
  });

  it("replies with INVALID_TOOL_ARGUMENTS for declared tools with non-object/unparseable JSON and UNKNOWN_TOOL for unknown tools with malformed JSON", async () => {
    const { session, wire, events, emitServer } = await createOpenAi();
    try {
      emitServer(wire, {
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      const badArgs = [
        { id: "a1", name: "list_bookings", args: "[]" },
        { id: "a2", name: "list_bookings", args: '"secret-str"' },
        { id: "a3", name: "resolve_location", args: "42" },
        { id: "a4", name: "resolve_location", args: "false" },
        { id: "a5", name: "list_bookings", args: "null" },
        { id: "a6", name: "resolve_location", args: "{secret_key:" },
        { id: "a7", name: "list_bookings", args: "" },
      ];
      for (const entry of badArgs) {
        emitServer(wire, {
          type: "response.function_call_arguments.done",
          response_id: "resp_1",
          item_id: `item_${entry.id}`,
          output_index: 0,
          call_id: entry.id,
          name: entry.name,
          arguments: entry.args,
        });
      }
      emitServer(wire, {
        type: "response.function_call_arguments.done",
        response_id: "resp_1",
        item_id: "item_u_malformed",
        output_index: 0,
        call_id: "u_malformed",
        name: "secret_unknown_tool",
        arguments: "{bad",
      });

      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      const outputs = openAiOutputs(wire);
      expect(outputs).toHaveLength(badArgs.length + 1);
      for (let i = 0; i < badArgs.length; i++) {
        const parsed = JSON.parse(
          (outputs[i]!.item as { output: string }).output,
        ) as Record<string, unknown>;
        expect(parsed).toMatchObject({
          tool: badArgs[i]!.name,
          outcome: "invalid_input",
          error_code: "INVALID_TOOL_ARGUMENTS",
          retryable: true,
          data: {},
        });
      }
      const unknownParsed = JSON.parse(
        (outputs.at(-1)!.item as { output: string }).output,
      ) as Record<string, unknown>;
      expect(unknownParsed).toMatchObject({
        tool: "unknown",
        outcome: "invalid_input",
        error_code: "UNKNOWN_TOOL",
        retryable: false,
        data: {},
      });
      expect(JSON.stringify(outputs)).not.toContain("secret");
    } finally {
      session.terminate();
    }
  });

  it("never replies to invalid call IDs", async () => {
    const { session, wire, events, emitServer } = await createOpenAi();
    try {
      emitServer(wire, {
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      for (const badId of [
        "",
        " ",
        " padded",
        "x".repeat(156),
        undefined,
        123,
      ]) {
        emitServer(wire, {
          type: "response.function_call_arguments.done",
          response_id: "resp_1",
          item_id: "item_bad_id",
          output_index: 0,
          call_id: badId,
          name: "unknown_tool",
          arguments: "{}",
        });
      }
      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      expect(events.filter((e) => e.kind === "error")).toHaveLength(6);
      expect(openAiOutputs(wire)).toHaveLength(0);
    } finally {
      session.terminate();
    }
  });

  it("handles mixed valid and unknown calls in both orders and leaves continuation to the route drain", async () => {
    for (const order of ["unknown_first", "valid_first"] as const) {
      const { session, wire, events, emitServer } = await createOpenAi();
      try {
        emitServer(wire, {
          type: "response.created",
          response: { id: "resp_mix", status: "in_progress" },
        });
        const sendUnknown = () =>
          emitServer(wire, {
            type: "response.function_call_arguments.done",
            response_id: "resp_mix",
            item_id: "item_u",
            output_index: 0,
            call_id: "call_u",
            name: "unknown_tool",
            arguments: "{}",
          });
        const sendValid = () =>
          emitServer(wire, {
            type: "response.function_call_arguments.done",
            response_id: "resp_mix",
            item_id: "item_v",
            output_index: 1,
            call_id: "call_v",
            name: "list_bookings",
            arguments: "{}",
          });
        if (order === "unknown_first") {
          sendUnknown();
          sendValid();
        } else {
          sendValid();
          sendUnknown();
        }

        expect(events.filter((e) => e.kind === "tool_proposal")).toHaveLength(
          1,
        );
        expect(openAiOutputs(wire)).toHaveLength(1);
        expect(
          (openAiOutputs(wire)[0]!.item as { call_id: string }).call_id,
        ).toBe("call_u");

        emitServer(wire, {
          type: "response.done",
          response: { id: "resp_mix", status: "completed", output: [] },
        });
        expect(
          wire.sentJson().filter((f) => f.type === "response.create"),
        ).toHaveLength(0);

        session.submitToolResult("call_v", {
          tool: "list_bookings",
          outcome: "ok",
          data: {},
          correlation_ref: "corr-v",
        });
        session.submitToolResult("call_u", {
          tool: "list_bookings",
          outcome: "ok",
          data: {},
          correlation_ref: "corr-u",
        });
        expect(openAiOutputs(wire)).toHaveLength(2);
      } finally {
        session.terminate();
      }
    }
  });

  it("deduplicates duplicate call_id for unknown calls across different event_ids", async () => {
    const { session, wire, events, emitServer } = await createOpenAi();
    try {
      emitServer(wire, {
        type: "response.created",
        response: { id: "resp_dup", status: "in_progress" },
      });
      emitServer(wire, {
        type: "response.function_call_arguments.done",
        response_id: "resp_dup",
        item_id: "item_1",
        output_index: 0,
        call_id: "dup_call",
        name: "unknown_tool",
        arguments: "{}",
      });
      emitServer(wire, {
        type: "response.function_call_arguments.done",
        response_id: "resp_dup",
        item_id: "item_1",
        output_index: 0,
        call_id: "dup_call",
        name: "list_bookings",
        arguments: "{}",
      });

      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      expect(openAiOutputs(wire)).toHaveLength(1);
    } finally {
      session.terminate();
    }
  });

  it("never replies after cancelResponse, barge-in speech_started, response.done, or on an old connection after reconnect", async () => {
    // 1. cancelResponse
    {
      const { session, wire, emitServer } = await createOpenAi();
      try {
        emitServer(wire, {
          type: "response.created",
          response: { id: "resp_cancel", status: "in_progress" },
        });
        session.cancelResponse("resp_cancel");
        emitServer(wire, {
          type: "response.function_call_arguments.done",
          response_id: "resp_cancel",
          item_id: "item_c",
          output_index: 0,
          call_id: "call_c",
          name: "unknown_tool",
          arguments: "{}",
        });
        emitServer(wire, {
          type: "response.done",
          response: { id: "resp_cancel", status: "cancelled", output: [] },
        });
        expect(openAiOutputs(wire)).toHaveLength(0);
        expect(
          wire.sentJson().filter((f) => f.type === "response.create"),
        ).toHaveLength(0);
      } finally {
        session.terminate();
      }
    }

    // 2. Barge-in speech_started + response.done + stale transport after reconnect
    {
      const { session, wires, wire, emitServer } = await createOpenAi();
      try {
        emitServer(wire, {
          type: "response.created",
          response: { id: "resp_barge", status: "in_progress" },
        });
        emitServer(wire, {
          type: "input_audio_buffer.speech_started",
          audio_start_ms: 0,
          item_id: "utt_1",
        });
        emitServer(wire, {
          type: "response.function_call_arguments.done",
          response_id: "resp_barge",
          item_id: "item_b",
          output_index: 0,
          call_id: "call_b",
          name: "unknown_tool",
          arguments: "{}",
        });
        emitServer(wire, {
          type: "response.done",
          response: { id: "resp_barge", status: "completed", output: [] },
        });
        emitServer(wire, {
          type: "response.function_call_arguments.done",
          response_id: "resp_barge",
          item_id: "item_after_done",
          output_index: 0,
          call_id: "call_after_done",
          name: "unknown_tool",
          arguments: "{}",
        });
        expect(openAiOutputs(wire)).toHaveLength(0);
        expect(
          wire.sentJson().filter((f) => f.type === "response.create"),
        ).toHaveLength(0);

        const reconnectPromise = session.reconnect();
        const fresh = wires.at(-1)!;
        fresh.open();
        await reconnectPromise;
        emitServer(fresh, {
          type: "session.created",
          session: { type: "realtime", id: "oai-sess-2" },
        });
        emitServer(wire, {
          type: "response.created",
          response: { id: "resp_old", status: "in_progress" },
        });
        emitServer(wire, {
          type: "response.function_call_arguments.done",
          response_id: "resp_old",
          item_id: "item_old",
          output_index: 0,
          call_id: "call_old",
          name: "unknown_tool",
          arguments: "{}",
        });
        expect(openAiOutputs(wire)).toHaveLength(0);
        expect(openAiOutputs(fresh)).toHaveLength(0);
      } finally {
        session.terminate();
      }
    }
  });

  it("never replies or retries in isolated confirmation stage on unknown tool or malformed args", async () => {
    for (const call of [
      { name: "unknown_tool", args: "{}" },
      { name: "respond_to_confirmation", args: "[]" },
      { name: "respond_to_confirmation", args: "{bad" },
    ]) {
      const { session, wire, events, emitServer } = await createOpenAi();
      try {
        const ac = new AbortController();
        session.requestConfirmationDecision(
          {
            requestId: "req-iso-1",
            audio: Uint8Array.of(0x7f, 0x7e),
            instructions: "confirm",
          },
          ac.signal,
        );
        const before = wire.sent.length;
        emitServer(wire, {
          type: "response.created",
          response: {
            id: "resp_iso",
            status: "in_progress",
            metadata: { confirmation_request_id: "req-iso-1" },
          },
        });
        emitServer(wire, {
          type: "response.function_call_arguments.done",
          response_id: "resp_iso",
          item_id: "item_iso",
          output_index: 0,
          call_id: "call_iso",
          name: call.name,
          arguments: call.args,
        });
        emitServer(wire, {
          type: "response.done",
          response: {
            id: "resp_iso",
            status: "completed",
            output: [],
            metadata: { confirmation_request_id: "req-iso-1" },
          },
        });

        expect(wire.sent.slice(before)).toHaveLength(0);
        expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      } finally {
        session.terminate();
      }
    }
  });

  it("converges consecutive unknown tool calls after one recovery response.create until caller speaks", async () => {
    const { session, wire, emitServer } = await createOpenAi();
    try {
      const triggerUnknownTurn = (respId: string, callId: string) => {
        emitServer(wire, {
          type: "response.created",
          response: { id: respId, status: "in_progress" },
        });
        emitServer(wire, {
          type: "response.function_call_arguments.done",
          response_id: respId,
          item_id: `item_${callId}`,
          output_index: 0,
          call_id: callId,
          name: "unknown_tool",
          arguments: "{}",
        });
        emitServer(wire, {
          type: "response.done",
          response: { id: respId, status: "completed", output: [] },
        });
      };

      triggerUnknownTurn("resp_1", "u1");
      expect(openAiOutputs(wire)).toHaveLength(1);
      expect(
        wire.sentJson().filter((f) => f.type === "response.create"),
      ).toHaveLength(1);

      triggerUnknownTurn("resp_2", "u2");
      expect(openAiOutputs(wire)).toHaveLength(2);
      expect(
        wire.sentJson().filter((f) => f.type === "response.create"),
      ).toHaveLength(1);

      triggerUnknownTurn("resp_3", "u3");
      expect(openAiOutputs(wire)).toHaveLength(3);
      expect(
        wire.sentJson().filter((f) => f.type === "response.create"),
      ).toHaveLength(1);

      // Caller utterance resets correctionAttempted so a fresh turn can recover once.
      emitServer(wire, {
        type: "input_audio_buffer.speech_started",
        audio_start_ms: 0,
        item_id: "utt_reset",
      });
      triggerUnknownTurn("resp_4", "u4");
      expect(openAiOutputs(wire)).toHaveLength(4);
      expect(
        wire.sentJson().filter((f) => f.type === "response.create"),
      ).toHaveLength(2);
    } finally {
      session.terminate();
    }
  });

  it("scopes pendingToolCalls deduplication to connectGeneration so a reused call_id replies once on the new connection", async () => {
    const { session, wires, wire, events, emitServer } = await createOpenAi();
    try {
      emitServer(wire, {
        type: "response.created",
        response: { id: "resp_g1", status: "in_progress" },
      });
      emitServer(wire, {
        type: "response.function_call_arguments.done",
        response_id: "resp_g1",
        item_id: "item_g1_1",
        output_index: 0,
        call_id: "reused_unknown",
        name: "unknown_tool",
        arguments: "{}",
      });
      emitServer(wire, {
        type: "response.function_call_arguments.done",
        response_id: "resp_g1",
        item_id: "item_g1_2",
        output_index: 0,
        call_id: "reused_unknown",
        name: "unknown_tool",
        arguments: "{}",
      });
      expect(openAiOutputs(wire)).toHaveLength(1);

      const reconnectPromise = session.reconnect();
      const fresh = wires.at(-1)!;
      fresh.open();
      await reconnectPromise;
      emitServer(fresh, {
        type: "session.created",
        session: { type: "realtime", id: "oai-sess-reused" },
      });
      emitServer(fresh, {
        type: "response.created",
        response: { id: "resp_g2", status: "in_progress" },
      });
      emitServer(fresh, {
        type: "response.function_call_arguments.done",
        response_id: "resp_g2",
        item_id: "item_g2_1",
        output_index: 0,
        call_id: "reused_unknown",
        name: "unknown_tool",
        arguments: "{}",
      });
      emitServer(fresh, {
        type: "response.function_call_arguments.done",
        response_id: "resp_g2",
        item_id: "item_g2_2",
        output_index: 0,
        call_id: "reused_unknown",
        name: "unknown_tool",
        arguments: "{}",
      });

      const freshOutputs = openAiOutputs(fresh);
      expect(freshOutputs).toHaveLength(1);
      expect((freshOutputs[0]!.item as { call_id: string }).call_id).toBe(
        "reused_unknown",
      );
      expect(
        JSON.parse((freshOutputs[0]!.item as { output: string }).output),
      ).toMatchObject({
        tool: "unknown",
        error_code: "UNKNOWN_TOOL",
      });
      expect(openAiOutputs(wire)).toHaveLength(1);

      session.submitToolResult("reused_unknown", {
        tool: "list_bookings",
        outcome: "ok",
        data: {},
        correlation_ref: "corr-reused-g2",
      });
      expect(openAiOutputs(fresh)).toHaveLength(1);
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "diagnostic",
          code: "stale_response_ignored",
          detail: expect.objectContaining({
            reason: "duplicate_tool_result",
            callId: "reused_unknown",
          }),
        }),
      );
    } finally {
      session.terminate();
    }
  });

  it("contains sendClientEvent failure during unknown-tool reply without leaking an unhandled exception", async () => {
    const { session, wire, events, emitServer } = await createOpenAi();
    try {
      emitServer(wire, {
        type: "response.created",
        response: { id: "resp_send_fail", status: "in_progress" },
      });
      wire.send = () => {
        throw new Error("socket write EPIPE");
      };

      expect(() =>
        emitServer(wire, {
          type: "response.function_call_arguments.done",
          response_id: "resp_send_fail",
          item_id: "item_sf",
          output_index: 0,
          call_id: "call_sf",
          name: "unknown_tool",
          arguments: "{}",
        }),
      ).not.toThrow();

      expect(session.isConnected()).toBe(false);
      expect(events.filter((e) => e.kind === "tool_proposal")).toEqual([]);
      expect(
        events.filter(
          (e) =>
            e.kind === "error" && e.code === "voice_native_transport_error",
        ),
      ).toHaveLength(1);
      expect(
        events.filter(
          (e) => e.kind === "ended" && e.reason === "transport_error",
        ),
      ).toHaveLength(1);
    } finally {
      session.terminate();
    }
  });
});
