import { describe, expect, it } from "vitest";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { TIMING_MODE_MISMATCH_CLARIFICATION_ACTION } from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";

interface MockTransport {
  readonly transport: NativeVoiceTransportLike;
  readonly sent: Record<string, unknown>[];
  open(): void;
  message(payload: Record<string, unknown>): void;
  close(): void;
}

function createMockTransport(): MockTransport {
  const listeners = new Map<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  >();
  const sent: Record<string, unknown>[] = [];
  const emit = (type: string, event: NativeVoiceTransportEvent = {}) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  return {
    sent,
    transport: {
      send(data) {
        if (typeof data === "string") {
          sent.push(JSON.parse(data) as Record<string, unknown>);
        }
      },
      close() {
        emit("close");
      },
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
    },
    open() {
      emit("open");
    },
    message(payload) {
      emit("message", { data: JSON.stringify(payload) });
    },
    close() {
      emit("close");
    },
  };
}

const ON_DEMAND_BOOKING_ARGS = {
  pickup_location_ref: "loc_pickup_verified",
  dropoff_location_ref: "loc_dropoff_verified",
  timing: { mode: "on_demand" as const },
  passenger_count: 1,
};

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229 run-36 regression (fixed dual-provider wiring)", () => {
  it("GeminiLiveDuplexSession omits main-dialogue inputAudioTranscription by default (guarded by N1 without transcripts) and applies R1-R4 when opt-in transcription is enabled", async () => {
    const defaultSockets: MockTransport[] = [];
    const defaultEvents: NativeVoiceDuplexEvent[] = [];
    const defaultSession = new GeminiLiveDuplexSession(
      () => {
        const mock = createMockTransport();
        defaultSockets.push(mock);
        return mock.transport;
      },
      {
        url: "wss://example.invalid/gemini",
        headers: {},
        model: "gemini-live-2.5-flash-native-audio",
        voice: "Aoede",
        now: () => new Date("2026-12-29T05:00:00Z"),
      },
    );
    defaultSession.onEvent((event) => defaultEvents.push(event));

    try {
      const connecting = defaultSession.connect();
      const socket = defaultSockets[0]!;
      socket.open();
      const setupFrame = socket.sent[0] as {
        setup?: { inputAudioTranscription?: unknown };
      };
      expect(setupFrame.setup?.inputAudioTranscription).toBeUndefined();
      expect(defaultSession.supportsInputTranscript).toBe(false);
      socket.message({ setupComplete: { sessionId: "fixed-gemini-default" } });
      await connecting;

      // Without requesting transcription, the mock emits NO inputTranscription.
      socket.message({
        toolCall: {
          functionCalls: [
            {
              id: "call_default_unasked",
              name: "prepare_booking",
              args: ON_DEMAND_BOOKING_ARGS,
            },
          ],
        },
      });
      expect(
        defaultEvents.filter((e) => e.kind === "tool_proposal"),
      ).toHaveLength(0);
      const defaultReplies = socket.sent.filter(
        (frame) => "toolResponse" in frame,
      );
      expect(defaultReplies).toHaveLength(1);
      expect(
        (
          defaultReplies[0]!.toolResponse as {
            functionResponses: Array<{
              id: string;
              name: string;
              response: Record<string, unknown>;
            }>;
          }
        ).functionResponses[0]!.response,
      ).toMatchObject({
        tool: "prepare_booking",
        outcome: "needs_input",
        retryable: true,
        data: {
          clarification_required: true,
          reason: "timing_mode_mismatch",
          requested_mode: "on_demand",
          clarification_count: 1,
          escalation_recommended: false,
          action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
        },
      });
    } finally {
      defaultSession.terminate();
    }

    // Opt-in transcription enables main-dialogue inputAudioTranscription and R1-R4 (N5).
    const sockets: MockTransport[] = [];
    const events: NativeVoiceDuplexEvent[] = [];
    const session = new GeminiLiveDuplexSession(
      () => {
        const mock = createMockTransport();
        sockets.push(mock);
        return mock.transport;
      },
      {
        url: "wss://example.invalid/gemini",
        headers: {},
        model: "gemini-live-2.5-flash-native-audio",
        voice: "Aoede",
        now: () => new Date("2026-12-29T05:00:00Z"),
        enableMainDialogueInputTranscription: true,
      },
    );
    session.onEvent((event) => events.push(event));

    try {
      const connecting = session.connect();
      const socket = sockets[0]!;
      socket.open();

      const setupFrame = socket.sent[0] as {
        setup?: { inputAudioTranscription?: unknown };
      };
      expect(setupFrame.setup?.inputAudioTranscription).toEqual({});
      expect(session.supportsInputTranscript).toBe(false);

      socket.message({ setupComplete: { sessionId: "fixed-gemini-opt-in" } });
      await connecting;

      // Caller says they want a reservation for tomorrow morning at 6:30.
      socket.message({
        serverContent: {
          inputTranscription: {
            text: "我要預約明天早上六點半的一般計程車",
            finished: true,
          },
        },
      });
      // Model mistakenly emits prepare_booking(on_demand) twice (42,040ms and 42,718ms, +678ms).
      socket.message({
        toolCall: {
          functionCalls: [
            {
              id: "call_42040ms",
              name: "prepare_booking",
              args: ON_DEMAND_BOOKING_ARGS,
            },
          ],
        },
      });
      socket.message({
        toolCall: {
          functionCalls: [
            {
              id: "call_42718ms",
              name: "prepare_booking",
              args: ON_DEMAND_BOOKING_ARGS,
            },
          ],
        },
      });

      const proposals = events.filter((e) => e.kind === "tool_proposal");
      const toolResponses = socket.sent.filter(
        (frame) => "toolResponse" in frame,
      );

      expect(proposals).toHaveLength(0);
      expect(toolResponses).toHaveLength(2);
      const [first, second] = toolResponses.map(
        (frame) =>
          (
            frame.toolResponse as {
              functionResponses: Array<{
                id: string;
                name: string;
                response: Record<string, unknown>;
              }>;
            }
          ).functionResponses[0]!,
      );
      expect(first!.id).toBe("call_42040ms");
      expect(second!.id).toBe("call_42718ms");
      for (const resp of [first!, second!]) {
        expect(resp.name).toBe("prepare_booking");
        expect(resp.response).toMatchObject({
          tool: "prepare_booking",
          outcome: "needs_input",
          retryable: true,
          data: {
            clarification_required: true,
            reason: "timing_mode_mismatch",
            requested_mode: "on_demand",
            expected_mode: "scheduled",
            clarification_count: 1,
            escalation_recommended: false,
            action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
          },
        });
      }
      expect(second!.response.data).toEqual(first!.response.data);
      expect(second!.response.error_message).toEqual(
        first!.response.error_message,
      );
    } finally {
      session.terminate();
    }
  });

  it("OpenAiRealtimeDuplexSession blocks consecutive 678ms on_demand calls before new caller speech and emits at most one recovery response.create", async () => {
    const sockets: MockTransport[] = [];
    const events: NativeVoiceDuplexEvent[] = [];
    const session = new OpenAiRealtimeDuplexSession(
      () => {
        const mock = createMockTransport();
        sockets.push(mock);
        return mock.transport;
      },
      "wss://example.invalid/openai",
      "offline-test-token",
      undefined,
      { now: () => new Date("2026-12-29T05:00:00Z") },
    );
    session.configureInputTranscription("whisper-1");
    session.onEvent((event) => events.push(event));

    try {
      const connecting = session.connect();
      const socket = sockets[0]!;
      socket.open();
      socket.message({
        event_id: "evt_created",
        type: "session.created",
        session: { id: "fixed-openai-1", type: "realtime" },
      });
      await connecting;

      socket.message({
        event_id: "evt_ss_1",
        type: "input_audio_buffer.speech_started",
        audio_start_ms: 0,
        item_id: "item_caller_1",
      });
      socket.message({
        event_id: "evt_sp_1",
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: 1500,
        item_id: "item_caller_1",
      });
      socket.message({
        event_id: "evt_transcript",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_caller_1",
        content_index: 0,
        transcript: "我要預約明天早上六點半的一般計程車",
      });

      // Turn 1 (42,040ms)
      socket.message({
        event_id: "evt_resp_1",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      socket.message({
        event_id: "evt_fc_1",
        type: "response.function_call_arguments.done",
        response_id: "resp_1",
        item_id: "item_fc_1",
        output_index: 0,
        call_id: "call_42040ms",
        name: "prepare_booking",
        arguments: JSON.stringify(ON_DEMAND_BOOKING_ARGS),
      });
      socket.message({
        event_id: "evt_done_1",
        type: "response.done",
        response: { id: "resp_1", status: "completed", output: [] },
      });

      // Turn 2 (42,718ms, +678ms, no new caller speech)
      socket.message({
        event_id: "evt_resp_2",
        type: "response.created",
        response: { id: "resp_2", status: "in_progress" },
      });
      socket.message({
        event_id: "evt_fc_2",
        type: "response.function_call_arguments.done",
        response_id: "resp_2",
        item_id: "item_fc_2",
        output_index: 0,
        call_id: "call_42718ms",
        name: "prepare_booking",
        arguments: JSON.stringify(ON_DEMAND_BOOKING_ARGS),
      });
      socket.message({
        event_id: "evt_done_2",
        type: "response.done",
        response: { id: "resp_2", status: "completed", output: [] },
      });

      const proposals = events.filter((e) => e.kind === "tool_proposal");
      const functionOutputs = socket.sent.filter(
        (frame) =>
          frame.type === "conversation.item.create" &&
          (frame.item as { type?: string } | undefined)?.type ===
            "function_call_output",
      );
      const responseCreates = socket.sent.filter(
        (frame) => frame.type === "response.create",
      );

      expect(proposals).toHaveLength(0);
      expect(functionOutputs).toHaveLength(2);
      expect(responseCreates).toHaveLength(1);
      const [first, second] = functionOutputs.map((frame) => {
        const item = frame.item as { call_id: string; output: string };
        return {
          call_id: item.call_id,
          parsed: JSON.parse(item.output) as Record<string, unknown>,
        };
      });
      expect(first!.call_id).toBe("call_42040ms");
      expect(second!.call_id).toBe("call_42718ms");
      for (const output of [first!, second!]) {
        expect(output.parsed).toMatchObject({
          tool: "prepare_booking",
          outcome: "needs_input",
          retryable: true,
          data: {
            clarification_required: true,
            reason: "timing_mode_mismatch",
            requested_mode: "on_demand",
            expected_mode: "scheduled",
            clarification_count: 1,
            escalation_recommended: false,
            action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION,
          },
        });
      }
      expect(second!.parsed.data).toEqual(first!.parsed.data);
      expect(second!.parsed.error_message).toEqual(first!.parsed.error_message);
    } finally {
      session.terminate();
    }
  });
});
