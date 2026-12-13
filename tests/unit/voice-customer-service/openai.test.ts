import { describe, it, expect } from "vitest";
import {
  OpenAiRealtimeDuplexSession,
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
} from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import type {
  NativeVoiceTransportLike,
  NativeVoiceTransportEvent,
  NativeVoiceTransportFactory,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import type {
  NativeVoiceProfile,
  OpenAiRealtimeGaServerEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/types";
import { OPENAI_REALTIME_REFERENCE_REF } from "../../../apps/voice-media-worker/src/providers/native-voice/types";

/**
 * VCS-OPENAI-001 (VOICE-LLM-REDESIGN-20261207, depends on VCS-CONTRACT-001):
 * covers the `VoiceAgentDuplexSession` port additions
 * (`openai-realtime-duplex-session.ts`) on top of the GA Realtime protocol
 * documented at `OPENAI_REALTIME_REFERENCE_REF` -- same current (GA) event
 * shapes `tests/unit/voice-native-sip-gcp/uv-native-001.test.ts` already
 * exercises for the base `NativeAudioDuplexSession` contract, reused here
 * rather than re-derived. Every test below drives the session through an
 * in-memory, locally agreed transport double -- never a live network
 * connection: no verified OpenAI account, base URL or credentials exist
 * anywhere in this repo (gated at UV-EXEC-027/028,
 * `DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.accountCapabilityVerified ===
 * false`, asserted below). Passing this event-replay suite is evidence
 * about this adapter's own result-delivery/receipt-retention behavior; it
 * is never itself a live-provider or PSTN acceptance pass.
 */

class FakeNativeVoiceTransport implements NativeVoiceTransportLike {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readyState: number = FakeNativeVoiceTransport.CONNECTING;
  readonly sent: Array<Uint8Array | string> = [];
  private readonly listeners: Record<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  > = {};
  private readonly buffered: Record<string, NativeVoiceTransportEvent[]> = {};

  send(data: Uint8Array | string): void {
    if (this.readyState !== FakeNativeVoiceTransport.OPEN) {
      throw new Error(
        `Cannot send: transport is not OPEN (readyState=${this.readyState}).`,
      );
    }
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === FakeNativeVoiceTransport.CLOSED) return;
    this.readyState = FakeNativeVoiceTransport.CLOSED;
    this.fire("close", {});
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: NativeVoiceTransportEvent) => void,
  ): void {
    (this.listeners[type] ??= []).push(listener);
    const queued = this.buffered[type];
    if (queued?.length) {
      this.buffered[type] = [];
      for (const event of queued) listener(event);
    }
  }

  open(): void {
    this.readyState = FakeNativeVoiceTransport.OPEN;
    this.fire("open", {});
  }

  serverEvent(event: OpenAiRealtimeGaServerEvent): void {
    this.fire("message", { data: JSON.stringify(event) });
  }

  fire(type: string, event: NativeVoiceTransportEvent): void {
    const list = this.listeners[type];
    if (list?.length) {
      for (const listener of list) listener(event);
    } else {
      (this.buffered[type] ??= []).push(event);
    }
  }

  sentClientEvents(): Array<Record<string, unknown>> {
    return this.sent.map((entry) =>
      JSON.parse(
        typeof entry === "string" ? entry : Buffer.from(entry).toString("utf8"),
      ),
    );
  }
}

const FIXTURE_PROFILE: NativeVoiceProfile = {
  ...DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
};

function buildSession(options?: { callerLegId?: string }): {
  session: OpenAiRealtimeDuplexSession;
  transports: FakeNativeVoiceTransport[];
  events: NativeVoiceDuplexEvent[];
} {
  const transports: FakeNativeVoiceTransport[] = [];
  const factory: NativeVoiceTransportFactory = () => {
    const transport = new FakeNativeVoiceTransport();
    transports.push(transport);
    return transport;
  };
  const session = new OpenAiRealtimeDuplexSession(
    factory,
    "wss://api.openai.test/v1/realtime?model=test",
    "test-token-123",
    FIXTURE_PROFILE,
    options?.callerLegId !== undefined
      ? { callerLegId: options.callerLegId }
      : {},
  );
  const events: NativeVoiceDuplexEvent[] = [];
  session.onEvent((event) => events.push(event));
  return { session, transports, events };
}

async function connectAndReady(
  built: ReturnType<typeof buildSession>,
  sessionId = "sess_1",
): Promise<FakeNativeVoiceTransport> {
  const connectPromise = built.session.connect();
  const transport = built.transports[built.transports.length - 1]!;
  transport.open();
  await connectPromise;
  transport.serverEvent({
    event_id: `evt_session_created_${sessionId}`,
    type: "session.created",
    session: { type: "realtime", id: sessionId },
  });
  return transport;
}

function proposeToolCall(
  transport: FakeNativeVoiceTransport,
  input: { responseId: string; itemId: string; callId: string },
): void {
  transport.serverEvent({
    event_id: `evt_resp_created_${input.responseId}`,
    type: "response.created",
    response: { id: input.responseId, status: "in_progress" },
  });
  transport.serverEvent({
    event_id: `evt_fn_${input.callId}`,
    type: "response.function_call_arguments.done",
    response_id: input.responseId,
    item_id: input.itemId,
    output_index: 0,
    call_id: input.callId,
    name: "resolve_location",
    arguments: JSON.stringify({
      mode: "search",
      field: "pickup",
      description: "台北車站",
    }),
  });
}

const SAMPLE_RESULT = {
  tool: "resolve_location" as const,
  outcome: "ok" as const,
  data: {},
  correlation_ref: "corr_sample_1",
};

describe("VCS-OPENAI-001: OpenAI Realtime VoiceAgentDuplexSession port", () => {
  it("never claims live-provider/PSTN acceptance: this adapter has no verified account", () => {
    expect(DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.accountCapabilityVerified).toBe(
      false,
    );
    expect(typeof OPENAI_REALTIME_REFERENCE_REF).toBe("string");
  });

  describe("submitToolResult: deliver once, reject stale generation", () => {
    it("sends function_call_output exactly once even if submitToolResult is called twice for the same call id", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      proposeToolCall(transport, {
        responseId: "resp_1",
        itemId: "item_1",
        callId: "call_1",
      });

      built.session.submitToolResult("call_1", SAMPLE_RESULT);
      built.session.submitToolResult("call_1", SAMPLE_RESULT);

      const outputs = transport
        .sentClientEvents()
        .filter(
          (e) =>
            e.type === "conversation.item.create" &&
            (e.item as Record<string, unknown>)?.type ===
              "function_call_output",
        );
      expect(outputs).toHaveLength(1);
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "diagnostic",
          code: "stale_response_ignored",
          detail: expect.objectContaining({
            reason: "duplicate_tool_result",
            callId: "call_1",
          }),
        }),
      );
    });

    it("rejects a tool result for a call id proposed under an earlier connection generation after reconnect()", async () => {
      const built = buildSession();
      const first = await connectAndReady(built);
      proposeToolCall(first, {
        responseId: "resp_1",
        itemId: "item_1",
        callId: "call_old_gen",
      });

      const reconnectPromise = built.session.reconnect();
      const second = built.transports[1]!;
      second.open();
      await reconnectPromise;
      second.serverEvent({
        event_id: "evt_session_created_2",
        type: "session.created",
        session: { type: "realtime", id: "sess_2" },
      });

      built.session.submitToolResult("call_old_gen", SAMPLE_RESULT);

      expect(
        second
          .sentClientEvents()
          .some((e) => e.type === "conversation.item.create"),
      ).toBe(false);
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "diagnostic",
          code: "stale_response_ignored",
          detail: expect.objectContaining({
            reason: "stale_connection_generation",
            callId: "call_old_gen",
            proposedGeneration: 1,
            currentGeneration: 2,
          }),
        }),
      );
    });

    it("rejects a tool result for a call id this session never proposed", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);

      built.session.submitToolResult("call_never_proposed", SAMPLE_RESULT);

      expect(
        transport
          .sentClientEvents()
          .some((e) => e.type === "conversation.item.create"),
      ).toBe(false);
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "diagnostic",
          code: "stale_response_ignored",
          detail: expect.objectContaining({
            reason: "unknown_call_id",
            callId: "call_never_proposed",
          }),
        }),
      );
    });

    it("still delivers a result for a call id proposed under the current (unchanged) connection generation", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      proposeToolCall(transport, {
        responseId: "resp_1",
        itemId: "item_1",
        callId: "call_live",
      });

      built.session.submitToolResult("call_live", SAMPLE_RESULT);

      const outputs = transport
        .sentClientEvents()
        .filter(
          (e) =>
            e.type === "conversation.item.create" &&
            (e.item as Record<string, unknown>)?.type ===
              "function_call_output",
        );
      expect(outputs).toHaveLength(1);
      expect(outputs[0]).toMatchObject({
        item: { call_id: "call_live", type: "function_call_output" },
      });
    });
  });

  describe("appendApplicationEvent: late-arriving receipts are retained, not dropped", () => {
    it("queues an application event appended before connect() and flushes it once the transport opens", async () => {
      const built = buildSession();

      built.session.appendApplicationEvent({
        event_ref: "evt-receipt-1",
        event_sequence: 1,
        session_ref: "sess-1",
        task_ref: "task-1",
        operation_ref: "op-1",
        occurred_at: "2026-12-08T01:00:20Z",
        event_type: "operation.succeeded",
        public_projection: { bookingRef: "ord-1" },
      });

      const transport = await connectAndReady(built);
      const messages = transport
        .sentClientEvents()
        .filter(
          (e) =>
            e.type === "conversation.item.create" &&
            (e.item as Record<string, unknown>)?.type === "message",
        );
      expect(messages).toHaveLength(1);
      const content = (
        messages[0]!.item as { content: Array<{ text: string }> }
      ).content[0]!.text;
      expect(content).toContain("operation.succeeded");
      expect(content).toContain("ord-1");
    });

    it("queues an application event appended between reconnects and flushes it on the new transport, not the abandoned one", async () => {
      const built = buildSession();
      const first = await connectAndReady(built);

      const reconnectPromise = built.session.reconnect();
      // The old transport is abandoned (undefined `this.transport`) the
      // instant reconnect() begins -- an application event appended in this
      // window must queue rather than throw or land on the old transport.
      built.session.appendApplicationEvent({
        event_ref: "evt-receipt-2",
        event_sequence: 1,
        session_ref: "sess-1",
        task_ref: "task-1",
        operation_ref: "op-2",
        occurred_at: "2026-12-08T01:00:25Z",
        event_type: "operation.succeeded",
        public_projection: { bookingRef: "ord-2" },
      });

      const second = built.transports[1]!;
      second.open();
      await reconnectPromise;

      expect(
        first
          .sentClientEvents()
          .some((e) => e.type === "conversation.item.create"),
      ).toBe(false);
      const messages = second
        .sentClientEvents()
        .filter(
          (e) =>
            e.type === "conversation.item.create" &&
            (e.item as Record<string, unknown>)?.type === "message",
        );
      expect(messages).toHaveLength(1);
    });
  });

  describe("getConnectionGeneration", () => {
    it("reports generation 1 after connect() and 2 after reconnect()", async () => {
      const built = buildSession();
      await connectAndReady(built);
      expect(built.session.getConnectionGeneration()).toBe(1);

      const reconnectPromise = built.session.reconnect();
      built.transports[1]!.open();
      await reconnectPromise;
      expect(built.session.getConnectionGeneration()).toBe(2);
    });
  });

  describe("getLatestUtteranceRefs: causal tracking decoupled from the transcript toggle", () => {
    it("records a completed utterance ref from speech_started/speech_stopped even though input transcription was never configured", async () => {
      const built = buildSession({ callerLegId: "leg-abc" });
      const transport = await connectAndReady(built);
      expect(built.session.supportsInputTranscript).toBe(false);

      transport.serverEvent({
        event_id: "evt_speech_start_1",
        type: "input_audio_buffer.speech_started",
        audio_start_ms: 0,
        item_id: "item_utt_1",
      });
      transport.serverEvent({
        event_id: "evt_speech_stop_1",
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: 500,
        item_id: "item_utt_1",
      });

      const refs = built.session.getLatestUtteranceRefs();
      expect(refs).toHaveLength(1);
      expect(refs[0]).toMatchObject({
        inputItemId: "item_utt_1",
        callerLegId: "leg-abc",
        inputSequence: 1,
      });
      expect(typeof refs[0]!.capturedAt).toBe("string");
    });

    it("assigns increasing inputSequence across multiple utterances in one connection", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);

      for (const itemId of ["item_a", "item_b"]) {
        transport.serverEvent({
          event_id: `evt_start_${itemId}`,
          type: "input_audio_buffer.speech_started",
          audio_start_ms: 0,
          item_id: itemId,
        });
        transport.serverEvent({
          event_id: `evt_stop_${itemId}`,
          type: "input_audio_buffer.speech_stopped",
          audio_end_ms: 100,
          item_id: itemId,
        });
      }

      const refs = built.session.getLatestUtteranceRefs();
      expect(refs.map((r) => r.inputSequence)).toEqual([1, 2]);
      expect(refs.map((r) => r.inputItemId)).toEqual(["item_a", "item_b"]);
    });
  });
});
