import { describe, expect, it } from "vitest";
import { composeNativeVoiceDuplexSessionFactoryForProvider } from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import type { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import { TIMING_MODE_MISMATCH_CLARIFICATION_ACTION } from "../../../apps/voice-media-worker/src/providers/native-voice/booking-timing-intent";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";

interface RealisticVertexMock {
  readonly transport: NativeVoiceTransportLike;
  readonly rawSent: Record<string, unknown>[];
  readonly getEffectiveSetup: () => Record<string, unknown> | undefined;
  readonly isInputTranscriptionEnabled: () => boolean;
  readonly open: () => void;
  readonly simulateCallerTurn: () => void;
  readonly message: (payload: Record<string, unknown>) => void;
  readonly close: () => void;
}

/**
 * Models Vertex AI Live API (`BidiGenerateContent`) input-transcription gating:
 * the server ONLY emits `serverContent.inputTranscription` when the effective
 * `setup` frame contains `inputAudioTranscription`.
 */
function createRealisticVertexMockTransport(options: {
  simulatedCallerTranscript: string;
}): RealisticVertexMock {
  const listeners = new Map<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  >();
  const rawSent: Record<string, unknown>[] = [];
  let effectiveSetup: Record<string, unknown> | undefined;
  let serverInputTranscriptionEnabled = false;

  const emit = (type: string, event: NativeVoiceTransportEvent = {}) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };

  return {
    rawSent,
    getEffectiveSetup: () => effectiveSetup,
    isInputTranscriptionEnabled: () => serverInputTranscriptionEnabled,
    transport: {
      send(data) {
        if (typeof data !== "string") return;
        const parsed = JSON.parse(data) as Record<string, unknown>;
        rawSent.push(parsed);
        if (parsed.setup && typeof parsed.setup === "object") {
          const setupCopy: Record<string, unknown> = structuredClone(
            parsed.setup as Record<string, unknown>,
          );
          effectiveSetup = setupCopy;
          serverInputTranscriptionEnabled =
            setupCopy.inputAudioTranscription !== undefined;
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
    simulateCallerTurn() {
      // Exact Vertex Live contract: no inputTranscription frame is emitted
      // when setup.inputAudioTranscription was omitted.
      if (!serverInputTranscriptionEnabled) return;
      emit("message", {
        data: JSON.stringify({
          serverContent: {
            inputTranscription: {
              text: options.simulatedCallerTranscript,
              finished: true,
            },
          },
        }),
      });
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

const RESERVATION_UTTERANCE = "我要預約明天早上六點半的一般計程車";

describe("VOICE-GEMINI-TRANSCRIPTION-DISCONNECT-20261230: PR #4980 bypass regression (fixed by N1-N5)", () => {
  it("blocks prepare_booking(on_demand) when default Gemini setup omits main-dialogue inputAudioTranscription and server emits no inputTranscription", async () => {
    const mocks: RealisticVertexMock[] = [];
    const events: NativeVoiceDuplexEvent[] = [];
    const session = new GeminiLiveDuplexSession(
      () => {
        const mock = createRealisticVertexMockTransport({
          simulatedCallerTranscript: RESERVATION_UTTERANCE,
        });
        mocks.push(mock);
        return mock.transport;
      },
      {
        url: "wss://example.invalid/gemini",
        headers: {},
        model: "gemini-live-2.5-flash-native-audio",
        voice: "Aoede",
        now: () => new Date("2026-12-30T05:00:00Z"),
      },
    );
    session.onEvent((event) => events.push(event));

    try {
      const connecting = session.connect();
      const mock = mocks[0]!;
      mock.open();

      expect(mock.getEffectiveSetup()?.inputAudioTranscription).toBeUndefined();
      expect(mock.isInputTranscriptionEnabled()).toBe(false);

      mock.message({ setupComplete: { sessionId: "pr4980-fixed-1" } });
      await connecting;

      // Caller says they want a reservation for tomorrow; because setup omitted
      // inputAudioTranscription, Vertex sends no inputTranscription message.
      mock.simulateCallerTurn();

      // Model mistakenly calls prepare_booking(on_demand).
      mock.message({
        toolCall: {
          functionCalls: [
            {
              id: "call_pr4980_fixed",
              name: "prepare_booking",
              args: ON_DEMAND_BOOKING_ARGS,
            },
          ],
        },
      });

      const proposals = events.filter((e) => e.kind === "tool_proposal");
      const toolResponses = mock.rawSent.filter(
        (frame) => "toolResponse" in frame,
      );

      // Previously (PR #4980 alone) on_demand slipped through (1 proposal, 0 needs_input).
      // With N1-N4 ImmediateBookingQuestionGuard, on_demand is blocked until asked and answered.
      expect(proposals).toHaveLength(0);
      expect(toolResponses).toHaveLength(1);
      const response = (
        toolResponses[0]!.toolResponse as {
          functionResponses: Array<{
            id: string;
            name: string;
            response: Record<string, unknown>;
          }>;
        }
      ).functionResponses[0]!;
      expect(response.id).toBe("call_pr4980_fixed");
      expect(response.name).toBe("prepare_booking");
      expect(response.response).toMatchObject({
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
      session.terminate();
    }
  });

  it("keeps R1-R4 active (expected_mode=scheduled) when opt-in enableMainDialogueInputTranscription is true and server emits inputTranscription", async () => {
    const mocks: RealisticVertexMock[] = [];
    const events: NativeVoiceDuplexEvent[] = [];
    const session = new GeminiLiveDuplexSession(
      () => {
        const mock = createRealisticVertexMockTransport({
          simulatedCallerTranscript: RESERVATION_UTTERANCE,
        });
        mocks.push(mock);
        return mock.transport;
      },
      {
        url: "wss://example.invalid/gemini",
        headers: {},
        model: "gemini-live-2.5-flash-native-audio",
        voice: "Aoede",
        now: () => new Date("2026-12-30T05:00:00Z"),
        enableMainDialogueInputTranscription: true,
      },
    );
    session.onEvent((event) => events.push(event));

    try {
      const connecting = session.connect();
      const mock = mocks[0]!;
      mock.open();

      expect(mock.getEffectiveSetup()?.inputAudioTranscription).toEqual({});
      expect(mock.isInputTranscriptionEnabled()).toBe(true);

      mock.message({ setupComplete: { sessionId: "opt-in-r1-r4-1" } });
      await connecting;

      mock.simulateCallerTurn();
      mock.message({
        toolCall: {
          functionCalls: [
            {
              id: "call_opt_in_r1_r4",
              name: "prepare_booking",
              args: ON_DEMAND_BOOKING_ARGS,
            },
          ],
        },
      });

      const proposals = events.filter((e) => e.kind === "tool_proposal");
      const toolResponses = mock.rawSent.filter(
        (frame) => "toolResponse" in frame,
      );

      expect(proposals).toHaveLength(0);
      expect(toolResponses).toHaveLength(1);
      const response = (
        toolResponses[0]!.toolResponse as {
          functionResponses: Array<{
            id: string;
            name: string;
            response: Record<string, unknown>;
          }>;
        }
      ).functionResponses[0]!;
      expect(response.id).toBe("call_opt_in_r1_r4");
      expect(response.name).toBe("prepare_booking");
      expect(response.response).toMatchObject({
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
    } finally {
      session.terminate();
    }
  });

  it("confirms production composition omits main-dialogue transcription, blocks unasked on_demand via N1, and keeps isolated confirmation transcription enabled", async () => {
    const mocks: RealisticVertexMock[] = [];
    const events: NativeVoiceDuplexEvent[] = [];
    const factory = composeNativeVoiceDuplexSessionFactoryForProvider(
      "gemini_live",
      {
        env: {
          VOICE_NATIVE_PROVIDER: "gemini_live",
          VOICE_NATIVE_GEMINI_PROJECT: "drts-dev-devcc-20260825",
          VOICE_NATIVE_GEMINI_LOCATION: "us-central1",
          VOICE_NATIVE_GEMINI_MODEL_ID: "gemini-live-2.5-flash-native-audio",
          VOICE_NATIVE_GEMINI_ACCESS_TOKEN: "offline-dummy-token",
        },
        transportFactory: () => {
          const mock = createRealisticVertexMockTransport({
            simulatedCallerTranscript: RESERVATION_UTTERANCE,
          });
          mocks.push(mock);
          return mock.transport;
        },
      },
    );
    expect(factory).toBeDefined();

    const stubFence = {} as VoiceMediaOutputFence;
    const session = factory!(
      "sess-comp-1",
      stubFence,
      [],
    ) as GeminiLiveDuplexSession;
    session.onEvent((event) => events.push(event));
    try {
      const connecting = session.connect();
      const mock = mocks[0]!;
      mock.open();

      expect(mock.getEffectiveSetup()?.inputAudioTranscription).toBeUndefined();
      expect(mock.isInputTranscriptionEnabled()).toBe(false);

      mock.message({ setupComplete: { sessionId: "comp-default-1" } });
      await connecting;

      // Without transcription, caller says reservation and model emits on_demand -> blocked by N1.
      mock.simulateCallerTurn();
      mock.message({
        toolCall: {
          functionCalls: [
            {
              id: "call_comp_n1",
              name: "prepare_booking",
              args: ON_DEMAND_BOOKING_ARGS,
            },
          ],
        },
      });
      expect(events.filter((e) => e.kind === "tool_proposal")).toHaveLength(0);
      expect(
        mock.rawSent.filter((frame) => "toolResponse" in frame),
      ).toHaveLength(1);

      // Isolated confirmation child socket still sends inputAudioTranscription: {}.
      const abort = new AbortController();
      session.requestConfirmationDecision(
        {
          requestId: "req-confirm-1",
          audio: new Uint8Array(160).fill(0x3f),
          instructions: "confirm test",
        },
        abort.signal,
      );
      const childMock = mocks[1]!;
      childMock.open();
      expect(childMock.getEffectiveSetup()?.inputAudioTranscription).toEqual(
        {},
      );
      expect(childMock.isInputTranscriptionEnabled()).toBe(true);
      abort.abort();
    } finally {
      session.terminate();
    }
  });
});
