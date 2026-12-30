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
 *
 * When `stripMainDialogueTranscription` is `true`, this models draft PR #4980
 * (`4ea80cb3298b05591d16fb7d5f95f6275d7d688e`), which omits
 * `inputAudioTranscription` on main dialogue setups by default (leaving
 * isolated confirmation sockets untouched).
 */
function createRealisticVertexMockTransport(options: {
  stripMainDialogueTranscription: boolean;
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
          const isIsolatedConfirmation =
            (
              setupCopy.realtimeInputConfig as
                | { automaticActivityDetection?: { disabled?: boolean } }
                | undefined
            )?.automaticActivityDetection?.disabled === true;
          if (
            options.stripMainDialogueTranscription &&
            !isIsolatedConfirmation
          ) {
            delete setupCopy.inputAudioTranscription;
          }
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

describe("VOICE-GEMINI-TRANSCRIPTION-DISCONNECT-20261230: PR #4980 bypass repro", () => {
  it("allows prepare_booking(on_demand) when PR #4980 omits main-dialogue inputAudioTranscription and server emits no inputTranscription", async () => {
    const mocks: RealisticVertexMock[] = [];
    const events: NativeVoiceDuplexEvent[] = [];
    const session = new GeminiLiveDuplexSession(
      () => {
        const mock = createRealisticVertexMockTransport({
          stripMainDialogueTranscription: true,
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

      mock.message({ setupComplete: { sessionId: "pr4980-bypass-1" } });
      await connecting;

      // Caller says they want a reservation for tomorrow; because setup omitted
      // inputAudioTranscription, Vertex sends no inputTranscription message.
      mock.simulateCallerTurn();

      // Model mistakenly calls prepare_booking(on_demand).
      mock.message({
        toolCall: {
          functionCalls: [
            {
              id: "call_pr4980_bypass",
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

      // PR #4980 breaks R1-R4 completely on Gemini main dialogue: on_demand slips through.
      expect(proposals).toHaveLength(1);
      const proposal = proposals[0]!;
      if (proposal.kind !== "tool_proposal") {
        throw new Error("Expected tool_proposal event");
      }
      expect(proposal.proposal.name).toBe("prepare_booking");
      expect(proposal.proposal.args).toMatchObject({
        timing: { mode: "on_demand" },
      });
      expect(toolResponses).toHaveLength(0);
    } finally {
      session.terminate();
    }
  });

  it("blocks prepare_booking(on_demand) on current dev baseline when inputAudioTranscription: {} is sent and server emits inputTranscription", async () => {
    const mocks: RealisticVertexMock[] = [];
    const events: NativeVoiceDuplexEvent[] = [];
    const session = new GeminiLiveDuplexSession(
      () => {
        const mock = createRealisticVertexMockTransport({
          stripMainDialogueTranscription: false,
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

      expect(mock.getEffectiveSetup()?.inputAudioTranscription).toEqual({});
      expect(mock.isInputTranscriptionEnabled()).toBe(true);

      mock.message({ setupComplete: { sessionId: "dev-baseline-1" } });
      await connecting;

      mock.simulateCallerTurn();
      mock.message({
        toolCall: {
          functionCalls: [
            {
              id: "call_dev_baseline",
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
      expect(response.id).toBe("call_dev_baseline");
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

  it("confirms production composition relies on GeminiLiveDuplexSession default main-dialogue inputAudioTranscription (no opt-in flag is wired)", async () => {
    const mocks: RealisticVertexMock[] = [];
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
            stripMainDialogueTranscription: false,
            simulatedCallerTranscript: RESERVATION_UTTERANCE,
          });
          mocks.push(mock);
          return mock.transport;
        },
      },
    );
    expect(factory).toBeDefined();

    const stubFence = {} as VoiceMediaOutputFence;
    const session = factory!("sess-comp-1", stubFence, []);
    try {
      const connecting = session.connect();
      const mock = mocks[0]!;
      mock.open();

      const setup = mock.getEffectiveSetup();
      expect(setup?.inputAudioTranscription).toEqual({});

      // Same session under PR #4980 (no opt-in flag passed anywhere in
      // dialogue-provider-composition.ts) would lose inputAudioTranscription.
      expect(mock.isInputTranscriptionEnabled()).toBe(true);

      mock.message({ setupComplete: { sessionId: "comp-baseline-1" } });
      await connecting;
    } finally {
      session.terminate();
    }
  });
});
