import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { makeSpeechMuLawFrame } from "./bridge-fixture";
import { muLawToPcm16 } from "../../../apps/voice-media-worker/src/media/audio-codec";
import type {
  NativeVoiceTransportLike,
  NativeVoiceToolProposalEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";

// Test only the external socket protocol here. The main() and bridge suites
// separately execute the resulting calls through the confirmation service.
class Wire implements NativeVoiceTransportLike {
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<
    string,
    Parameters<NativeVoiceTransportLike["addEventListener"]>[1]
  >();
  closed = false;
  private sequence = 0;
  addEventListener(
    type: string,
    listener: Parameters<NativeVoiceTransportLike["addEventListener"]>[1],
  ) {
    this.listeners.set(type, listener);
  }
  send(data: string | Uint8Array) {
    this.sent.push(JSON.parse(data.toString()));
  }
  open() {
    this.listeners.get("open")?.({});
  }
  message(event: object) {
    this.listeners.get("message")?.({
      data: JSON.stringify({ event_id: `e${++this.sequence}`, ...event }),
    });
  }
  close() {
    this.closed = true;
    this.listeners.get("close")?.({});
  }
}

const tool = {
  name: "respond_to_confirmation",
  args: { proposal_ref: "proposal", decision: "confirm" },
};
function collect(
  session: OpenAiRealtimeDuplexSession | GeminiLiveDuplexSession,
) {
  const calls: NativeVoiceToolProposalEvent[] = [];
  session.onEvent((event) => {
    if (event.kind === "tool_proposal") calls.push(event);
  });
  return calls;
}

async function connectGemini() {
  const sockets: Wire[] = [];
  const session = new GeminiLiveDuplexSession(
    () => {
      const socket = new Wire();
      sockets.push(socket);
      return socket;
    },
    {
      url: "wss://fixture.invalid",
      headers: {},
      model: "models/test",
      voice: "Aoede",
    },
  );
  const calls = collect(session);
  const ready = session.connect();
  const primary = sockets[0]!;
  primary.open();
  primary.message({ setupComplete: { sessionId: "main" } });
  await ready;
  return { session, sockets, primary, calls };
}

describe("R03 provider confirmation correlation", () => {
  it.each([
    "matched",
    "automatic",
    "different request",
    "cancelled",
    "second tool",
    "wrong item",
    "wrong decision",
    "aborted",
  ])("OpenAI explicit audio and terminal output (%s)", async (scenario) => {
    const socket = new Wire();
    const session = new OpenAiRealtimeDuplexSession(
      () => socket,
      "wss://fixture.invalid",
      "fixture",
    );
    const calls = collect(session);
    const ready = session.connect();
    socket.open();
    socket.message({ type: "session.created", session: { id: "s" } });
    await ready;
    try {
      const cancel = new AbortController();
      const audio = makeSpeechMuLawFrame();
      session.beginConfirmationInput(cancel.signal);
      expect(socket.sent.at(-1)).toMatchObject({
        type: "session.update",
        session: {
          audio: { input: { turn_detection: { create_response: false } } },
        },
      });
      session.requestConfirmationDecision(
        { requestId: randomUUID(), audio, instructions: "確認" },
        cancel.signal,
      );
      const response = socket.sent.at(-1)!.response as {
        metadata: { confirmation_request_id: string };
      };
      expect(response).toMatchObject({
        conversation: "auto",
        input: [
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_audio",
                audio: Buffer.from(audio).toString("base64"),
              },
            ],
          },
        ],
        tools: [{ name: tool.name }],
      });
      const metadata =
        scenario === "automatic"
          ? null
          : scenario === "different request"
            ? { confirmation_request_id: randomUUID() }
            : response.metadata;
      socket.message({
        type: "response.created",
        response: { id: "r", status: "in_progress", metadata },
      });
      if (scenario === "aborted") cancel.abort();
      const call = {
        type: "response.function_call_arguments.done",
        response_id: "r",
        item_id: "item",
        call_id: "call",
        name: tool.name,
        arguments: JSON.stringify(tool.args),
      };
      socket.message(call);
      if (scenario === "second tool")
        socket.message({ ...call, call_id: "other", item_id: "other" });
      expect(calls.some((c) => c.confirmationRequestId)).toBe(false);
      socket.message({
        type: "response.done",
        response: {
          id: "r",
          status: scenario === "cancelled" ? "cancelled" : "completed",
          output: [
            {
              type: "function_call",
              id: scenario === "wrong item" ? "other" : "item",
              call_id: "call",
              name: tool.name,
              arguments:
                scenario === "wrong decision"
                  ? JSON.stringify({ ...tool.args, decision: "correct" })
                  : call.arguments,
            },
          ],
        },
      });
      const correlated = calls.filter((c) => c.confirmationRequestId);
      if (scenario === "matched") {
        expect(correlated).toHaveLength(1);
        expect(correlated[0]).toMatchObject({
          confirmationRequestId: response.metadata.confirmation_request_id,
          callId: "call",
          responseId: "r",
          itemId: "item",
        });
      } else expect(correlated).toHaveLength(0);
      cancel.abort();
      expect(socket.sent.at(-1)).toMatchObject({
        type: "session.update",
        session: {
          audio: { input: { turn_detection: { create_response: true } } },
        },
      });
    } finally {
      session.terminate();
    }
  });

  it.each([
    "matched",
    "primary only",
    "before input",
    "two tools",
    "cancelled",
    "abort",
    "disconnect",
  ])(
    "Gemini only associates the one isolated PCM input (%s)",
    async (scenario) => {
      const { session, sockets, primary, calls } = await connectGemini();
      try {
        const cancel = new AbortController();
        const audio = makeSpeechMuLawFrame();
        const requestId = randomUUID();
        session.requestConfirmationDecision(
          { requestId, audio, instructions: "確認" },
          cancel.signal,
        );
        const isolated = sockets[1]!;
        isolated.open();
        isolated.message({ setupComplete: { sessionId: "one" } });
        const reply = {
          toolCall: { functionCalls: [{ id: "call", ...tool }] },
        };
        if (scenario === "before input") isolated.message(reply);
        await Promise.resolve();
        if (scenario === "before input") {
          expect(isolated.closed).toBe(true);
          expect(calls).toHaveLength(0);
          return;
        }
        expect(isolated.sent).toHaveLength(4);
        expect(isolated.sent[0]).toMatchObject({
          setup: {
            model: "models/test",
            realtimeInputConfig: {
              automaticActivityDetection: { disabled: true },
            },
            tools: [{ functionDeclarations: [{ name: tool.name }] }],
          },
        });
        expect(isolated.sent[1]).toEqual({
          realtimeInput: { activityStart: {} },
        });
        const input = isolated.sent[2]!.realtimeInput as {
          audio: { mimeType: string; data: string };
        };
        expect(input.audio.mimeType).toBe("audio/pcm;rate=16000");
        const pcm = Buffer.from(input.audio.data, "base64");
        expect(pcm.length).toBe(audio.length * 4);
        expect(Array.from(audio, (_, i) => pcm.readInt16LE(i * 4 + 2))).toEqual(
          [...muLawToPcm16(audio)],
        );
        expect(isolated.sent[3]).toEqual({
          realtimeInput: { activityEnd: {} },
        });
        if (scenario === "abort") cancel.abort();
        if (scenario === "disconnect") primary.close();
        if (scenario === "primary only") primary.message(reply);
        else if (scenario === "two tools")
          isolated.message({
            toolCall: {
              functionCalls: [
                { id: "a", ...tool },
                { id: "b", ...tool },
              ],
            },
          });
        else isolated.message(reply);
        if (scenario === "cancelled")
          isolated.message({ toolCallCancellation: { ids: ["call"] } });
        const current = calls.filter(
          (c) =>
            c.confirmationRequestId === requestId &&
            c.isConfirmationCurrent?.(),
        );
        expect(current).toHaveLength(scenario === "matched" ? 1 : 0);
        if (scenario === "cancelled") {
          expect(calls[0]?.confirmationSignal?.aborted).toBe(true);
        }
        cancel.abort();
        expect(isolated.closed).toBe(true);
      } finally {
        session.terminate();
      }
    },
  );

  it.each([
    "repeated turnComplete",
    "interrupted",
    "toolCallCancellation",
    "replayed tool",
    "isolated disconnect",
    "primary disconnect",
    "caller abort",
    "replacement",
    "terminate",
  ])(
    "Gemini keeps the primary tool reply separate from a revoked confirmation (%s)",
    async (scenario) => {
      const { session, sockets, primary, calls } = await connectGemini();
      // Wire IDs are local to a connection. Use the same one on every socket.
      const id = "shared";
      const reply = { toolCall: { functionCalls: [{ id, ...tool }] } };
      const complete = { serverContent: { turnComplete: true } };
      const startDecision = async (signal: AbortSignal, frequency: number) => {
        const requestId = randomUUID();
        session.requestConfirmationDecision(
          {
            requestId,
            audio: makeSpeechMuLawFrame(frequency),
            instructions: "確認",
          },
          signal,
        );
        const wire = sockets.at(-1)!;
        wire.open();
        wire.message({ setupComplete: { sessionId: "isolated" } });
        await Promise.resolve();
        expect(wire.sent.at(-1)).toEqual({
          realtimeInput: { activityEnd: {} },
        });
        wire.message(reply);
        const call = calls.at(-1)!;
        expect(call.confirmationRequestId).toBe(requestId);
        expect(call.isConfirmationCurrent?.()).toBe(true);
        expect(call.confirmationSignal?.aborted).toBe(false);
        return { wire, call };
      };
      try {
        const cancel = new AbortController();
        const { wire, call } = await startDecision(cancel.signal, 233);
        primary.message({
          toolCall: {
            functionCalls: [
              { id: "bad", name: "get_operation_status", args: {} },
              {
                id,
                name: "get_operation_status",
                args: { operation_ref: "op" },
              },
            ],
          },
        });
        primary.message(complete);
        expect(calls).toHaveLength(2);
        const ordinary = calls[1]!;
        expect(ordinary.confirmationRequestId).toBeUndefined();
        expect(primary.sent.at(-1)).toMatchObject({
          toolResponse: {
            functionResponses: [
              { id: "bad", response: { error_code: "INVALID_TOOL_ARGUMENTS" } },
            ],
          },
        });
        session.sendToolResponse(ordinary.callId, { status: "pending" });
        expect(primary.sent.at(-1)).toMatchObject({
          toolResponse: {
            functionResponses: [{ id, name: "get_operation_status" }],
          },
        });
        expect(call.isConfirmationCurrent?.()).toBe(true);
        switch (scenario) {
          case "repeated turnComplete":
            // The first one only ends the turn which made the call. The API
            // is still deciding, and its answer needs this evidence.
            wire.message(complete);
            expect(wire.closed).toBe(false);
            expect(call.isConfirmationCurrent?.()).toBe(true);
            expect(call.confirmationSignal?.aborted).toBe(false);
            wire.message(complete);
            break;
          case "interrupted":
            wire.message({ serverContent: { interrupted: true } });
            break;
          case "toolCallCancellation":
            wire.message({ toolCallCancellation: { ids: [id] } });
            break;
          case "replayed tool":
            wire.message(reply);
            break;
          case "isolated disconnect":
            wire.close();
            break;
          case "primary disconnect":
            primary.close();
            break;
          case "caller abort":
            cancel.abort();
            break;
          case "replacement":
            await startDecision(new AbortController().signal, 329);
            break;
          case "terminate":
            session.terminate();
            break;
        }
        expect(wire.closed).toBe(true);
        expect(call.confirmationSignal?.aborted).toBe(true);
        wire.message(reply);
        wire.message(complete);
        expect(call.isConfirmationCurrent?.()).toBe(false);
        expect(() =>
          session.submitToolResult(call.callId, {
            tool: "respond_to_confirmation",
            outcome: "rejected",
            data: {},
            correlation_ref: call.callId,
          }),
        ).toThrow("no longer active");
        expect(wire.sent.some((message) => message.toolResponse)).toBe(false);
        expect(primary.sent.some((message) => message.clientContent)).toBe(
          false,
        );
        expect(calls).toHaveLength(scenario === "replacement" ? 3 : 2);
        if (scenario === "replacement") {
          expect(calls[2]!.callId).not.toBe(call.callId);
          expect(calls[2]!.isConfirmationCurrent?.()).toBe(true);
        }
      } finally {
        session.terminate();
      }
    },
  );
});
