import { describe, expect, it } from "vitest";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { OpenAiRealtimeDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";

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

describe("VOICE-RESERVATION-MODE-MISMATCH-20261229 offline baseline reproduction (pre-wiring)", () => {
  it("GeminiLiveDuplexSession main dialogue omits inputAudioTranscription and emits prepare_booking(on_demand) directly after a reservation utterance", async () => {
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
      // Baseline gap #1: main-dialogue setup does not enable inputAudioTranscription.
      expect(setupFrame.setup?.inputAudioTranscription).toBeUndefined();

      socket.message({ setupComplete: { sessionId: "repro-gemini-1" } });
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
      // Model mistakenly emits prepare_booking with timing.mode=on_demand.
      socket.message({
        toolCall: {
          functionCalls: [
            {
              id: "call_repro_1",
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

      // Baseline gap #2: session still emits the on_demand proposal directly without
      // returning a clarification toolResponse (requires scope expansion to wire
      // gemini-live-duplex-session.ts).
      expect(proposals).toHaveLength(1);
      expect(proposals[0]!.proposal.name).toBe("prepare_booking");
      if (proposals[0]!.proposal.name === "prepare_booking") {
        expect(proposals[0]!.proposal.args.timing.mode).toBe("on_demand");
      }
      expect(toolResponses).toHaveLength(0);
    } finally {
      session.terminate();
    }
  });

  it("OpenAiRealtimeDuplexSession emits prepare_booking(on_demand) directly after a reservation input transcript", async () => {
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
        session: { id: "repro-openai-1", type: "realtime" },
      });
      await connecting;

      socket.message({
        event_id: "evt_transcript",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_caller_1",
        content_index: 0,
        transcript: "我要預約明天早上六點半的一般計程車",
      });
      socket.message({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_1" },
      });
      socket.message({
        event_id: "evt_fc_done",
        type: "response.function_call_arguments.done",
        response_id: "resp_1",
        item_id: "item_fc_1",
        output_index: 0,
        call_id: "call_openai_repro_1",
        name: "prepare_booking",
        arguments: JSON.stringify(ON_DEMAND_BOOKING_ARGS),
      });

      const proposals = events.filter((e) => e.kind === "tool_proposal");
      const functionOutputs = socket.sent.filter(
        (frame) =>
          frame.type === "conversation.item.create" &&
          (frame.item as { type?: string } | undefined)?.type ===
            "function_call_output",
      );

      // Baseline gap: session still emits the on_demand proposal directly without
      // returning a clarification function_call_output (requires scope expansion to wire
      // openai-realtime-duplex-session.ts).
      expect(proposals).toHaveLength(1);
      expect(proposals[0]!.proposal.name).toBe("prepare_booking");
      if (proposals[0]!.proposal.name === "prepare_booking") {
        expect(proposals[0]!.proposal.args.timing.mode).toBe("on_demand");
      }
      expect(functionOutputs).toHaveLength(0);
    } finally {
      session.terminate();
    }
  });
});
