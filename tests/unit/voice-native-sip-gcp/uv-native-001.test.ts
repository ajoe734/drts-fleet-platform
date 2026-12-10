import { describe, it, expect } from "vitest";
import {
  OpenAiRealtimeDuplexSession,
  NativeVoiceSessionError,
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
  OpenAiRealtimeGaSessionConfig,
} from "../../../apps/voice-media-worker/src/providers/native-voice/types";
import { VoiceMediaProviderError } from "../../../apps/voice-media-worker/src/media-provider";
import {
  VoiceMediaOutputFence,
  type VoiceMediaOutputSink,
} from "../../../apps/voice-media-worker/src/media/output-fence";
import { VoiceConfirmationController } from "../../../apps/voice-media-worker/src/dialogue/confirmation/confirmation-controller";

/**
 * UV-NATIVE-001: covers the provider-neutral duplex contract
 * (`duplex-transport.ts`) and its OpenAI Realtime GA implementation
 * (`openai-realtime-duplex-session.ts`) with an in-memory, locally agreed
 * transport double -- never a live network connection (no verified OpenAI
 * account/credentials exist anywhere in this repo, gated at
 * UV-EXEC-027/028). Event shapes below are the current (GA) protocol per
 * `OpenAiRealtimeGaServerEvent`/`OpenAiRealtimeGaClientEvent`
 * (`../../../apps/voice-media-worker/src/providers/native-voice/types.ts`),
 * which this task's review (`.local/uv-native-001-verify/review-ccca10ed/
 * review.md`, R1, 2026-11-30) confirmed against
 * `https://developers.openai.com/api/reference/resources/realtime` and
 * `https://developers.openai.com/api/docs/deprecations`. The retired beta
 * event shapes (`response.audio.*`, flat `modalities`/`input_audio_format`)
 * remain covered separately by `tests/unit/uv-exec-026.test.ts` against the
 * unrelated, untouched `OpenAiRealtimeFixtureAdapter` -- this file does not
 * replay that legacy fixture trace against the new GA session (R1's
 * explicit correction boundary: "do not let compatibility with that
 * fixture define the new adapter's protocol").
 */

/** Buffers a fired event until a listener for its type is registered (same
 * idiom as `tests/unit/audit-voice-runtime-20261002/twm-network-client.test.ts`'s
 * `StatefulSocket`), so firing "open"/"message" immediately after triggering
 * an action does not depend on guessing how many microtask hops `connect()`
 * takes internally before it attaches its listeners. */
class FakeNativeVoiceTransport implements NativeVoiceTransportLike {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readyState: number = FakeNativeVoiceTransport.CONNECTING;
  readonly sent: Array<Uint8Array | string> = [];
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  private readonly listeners: Record<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  > = {};
  private readonly buffered: Record<string, NativeVoiceTransportEvent[]> = {};

  constructor(url: string, headers: Readonly<Record<string, string>>) {
    this.url = url;
    this.headers = headers;
  }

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

  /** Test-only helper: transitions to OPEN and fires "open". */
  open(): void {
    this.readyState = FakeNativeVoiceTransport.OPEN;
    this.fire("open", {});
  }

  /** Test-only helper: delivers a server event as a "message". */
  serverEvent(event: OpenAiRealtimeGaServerEvent): void {
    this.fire("message", { data: JSON.stringify(event) });
  }

  /** Test-only helper: fires a transport-level "error" (not a protocol
   * `error` server event). */
  transportError(message: string): void {
    this.fire("error", { data: message });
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

/** Fixture-mode profile (`accountCapabilityVerified: false`) for every test
 * below unless a test overrides it to exercise the production fail-closed
 * guard. */
const FIXTURE_PROFILE: NativeVoiceProfile = {
  ...DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
};

function buildSession(options?: {
  profile?: NativeVoiceProfile;
  token?: string;
  fence?: VoiceMediaOutputFence;
  confirmationController?: VoiceConfirmationController;
}): {
  session: OpenAiRealtimeDuplexSession;
  transports: FakeNativeVoiceTransport[];
  events: NativeVoiceDuplexEvent[];
} {
  const transports: FakeNativeVoiceTransport[] = [];
  const factory: NativeVoiceTransportFactory = (url, headers) => {
    const transport = new FakeNativeVoiceTransport(url, headers);
    transports.push(transport);
    return transport;
  };
  const session = new OpenAiRealtimeDuplexSession(
    factory,
    "wss://api.openai.test/v1/realtime?model=test",
    options?.token ?? "test-token-123",
    options?.profile ?? FIXTURE_PROFILE,
    {
      ...(options?.fence !== undefined ? { fence: options.fence } : {}),
      ...(options?.confirmationController !== undefined
        ? { confirmationController: options.confirmationController }
        : {}),
    },
  );
  const events: NativeVoiceDuplexEvent[] = [];
  session.onEvent((event) => events.push(event));
  return { session, transports, events };
}

/** Connects the session and brings the first fake transport to a ready
 * (session.created already delivered) state. */
async function connectAndReady(
  built: ReturnType<typeof buildSession>,
): Promise<FakeNativeVoiceTransport> {
  const connectPromise = built.session.connect();
  const transport = built.transports[built.transports.length - 1]!;
  transport.open();
  await connectPromise;
  transport.serverEvent({
    event_id: "evt_session_created_1",
    type: "session.created",
    session: { type: "realtime", id: "sess_1" },
  });
  return transport;
}

describe("UV-NATIVE-001: provider-neutral native duplex session contract", () => {
  it("connects, sends session.update, and becomes ready on session.created", async () => {
    const built = buildSession();
    const transport = await connectAndReady(built);

    expect(built.session.isConnected()).toBe(true);
    const sent = transport.sentClientEvents();
    expect(sent[0]).toMatchObject({
      type: "session.update",
      session: {
        // The GA `session.update` payload requires this discriminator and
        // permits only a single output modality -- never both "text" and
        // "audio" together (review-270f948b R1a/R1b,
        // https://developers.openai.com/api/reference/resources/realtime).
        type: "realtime",
        output_modalities: ["audio"],
        audio: {
          input: {
            format: { type: "audio/pcmu" },
            turn_detection: { type: "server_vad" },
          },
          output: { format: { type: "audio/pcmu" } },
        },
      },
    });
    expect(transport.headers.Authorization).toBe("Bearer test-token-123");
    // The retired beta header must never be sent on the GA session (R1).
    expect(transport.headers["OpenAI-Beta"]).toBeUndefined();
    expect(built.events).toContainEqual({
      kind: "session_ready",
      sessionId: "sess_1",
    });
  });

  it("requests only the supported audio output modality on response.create (R1c)", async () => {
    const built = buildSession();
    const transport = await connectAndReady(built);
    built.session.requestResponse();
    const sent = transport.sentClientEvents();
    expect(sent.at(-1)).toMatchObject({
      type: "response.create",
      response: { output_modalities: ["audio"] },
    });
  });

  it("rejects connect() for a pcm16 profile whose declared sample rate does not match the GA-fixed 24000 Hz PCM wire rate (R7)", async () => {
    const built = buildSession({
      profile: {
        ...FIXTURE_PROFILE,
        inputAudioFormat: "pcm16",
        outputAudioFormat: "pcm16",
        sampleRateHz: 16000,
      },
    });
    await expect(built.session.connect()).rejects.toMatchObject({
      code: "NATIVE_VOICE_UNSUPPORTED_PCM_RATE",
    });
    expect(built.transports).toHaveLength(0);
  });

  it("accepts connect() for a pcm16 profile declared at the GA-fixed 24000 Hz PCM wire rate", async () => {
    const built = buildSession({
      profile: {
        ...FIXTURE_PROFILE,
        inputAudioFormat: "pcm16",
        outputAudioFormat: "pcm16",
        sampleRateHz: 24000,
      },
    });
    await connectAndReady(built);
    expect(built.session.isConnected()).toBe(true);
  });

  it("fails closed instead of connecting when the profile claims a verified production account", async () => {
    const built = buildSession({
      profile: { ...FIXTURE_PROFILE, accountCapabilityVerified: true },
    });
    await expect(built.session.connect()).rejects.toBeInstanceOf(
      VoiceMediaProviderError,
    );
    await expect(built.session.connect()).rejects.toMatchObject({
      code: "voice_fixture_forbidden",
    });
    expect(built.transports).toHaveLength(0);
  });

  it("rejects connect() with an empty authorization token", async () => {
    const built = buildSession({ token: "   " });
    await expect(built.session.connect()).rejects.toBeInstanceOf(
      NativeVoiceSessionError,
    );
    expect(built.transports).toHaveLength(0);
  });

  describe("duplex audio output, ordering and completion", () => {
    it("streams audio deltas in receipt order with a monotonic sequence, then audio_output_done", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });

      transport.serverEvent({
        event_id: "evt_audio_1",
        type: "response.output_audio.delta",
        response_id: "resp_1",
        item_id: "item_out_1",
        output_index: 0,
        content_index: 0,
        delta: Buffer.from([1, 2, 3]).toString("base64"),
      });
      transport.serverEvent({
        event_id: "evt_audio_2",
        type: "response.output_audio.delta",
        response_id: "resp_1",
        item_id: "item_out_1",
        output_index: 0,
        content_index: 0,
        delta: Buffer.from([4, 5]).toString("base64"),
      });
      transport.serverEvent({
        event_id: "evt_audio_done",
        type: "response.output_audio.done",
        response_id: "resp_1",
        item_id: "item_out_1",
        output_index: 0,
        content_index: 0,
      });

      const audioEvents = built.events.filter((e) => e.kind === "audio_output");
      expect(audioEvents).toHaveLength(2);
      expect(audioEvents[0]).toEqual({
        kind: "audio_output",
        responseId: "resp_1",
        itemId: "item_out_1",
        outputIndex: 0,
        contentIndex: 0,
        sequence: 1,
        audio: new Uint8Array([1, 2, 3]),
      });
      expect(audioEvents[1]).toEqual({
        kind: "audio_output",
        responseId: "resp_1",
        itemId: "item_out_1",
        outputIndex: 0,
        contentIndex: 0,
        sequence: 2,
        audio: new Uint8Array([4, 5]),
      });
      expect((audioEvents[1] as { sequence: number }).sequence).toBeGreaterThan(
        (audioEvents[0] as { sequence: number }).sequence,
      );
      expect(built.events).toContainEqual({
        kind: "audio_output_done",
        responseId: "resp_1",
        itemId: "item_out_1",
        outputIndex: 0,
        contentIndex: 0,
      });
    });

    it("emits usage and response_terminal from response.done", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      transport.serverEvent({
        event_id: "evt_resp_done",
        type: "response.done",
        response: {
          id: "resp_1",
          status: "completed",
          output: [],
          usage: { total_tokens: 165, input_tokens: 120, output_tokens: 45 },
        },
      });

      expect(built.events).toContainEqual({
        kind: "response_terminal",
        responseId: "resp_1",
        status: "completed",
      });
      expect(built.events).toContainEqual({
        kind: "usage",
        responseId: "resp_1",
        totalTokens: 165,
        inputTokens: 120,
        outputTokens: 45,
      });
    });

    it("replays a full synthetic GA turn (speech VAD, tool call, audio, usage) with one response.created", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_trace_1", status: "in_progress" },
      });
      transport.serverEvent({
        event_id: "evt_speech_started",
        type: "input_audio_buffer.speech_started",
        audio_start_ms: 0,
        item_id: "item_in_trace_1",
      });
      transport.serverEvent({
        event_id: "evt_speech_stopped",
        type: "input_audio_buffer.speech_stopped",
        audio_end_ms: 900,
        item_id: "item_in_trace_1",
      });
      transport.serverEvent({
        event_id: "evt_fn_trace_1",
        type: "response.function_call_arguments.done",
        response_id: "resp_trace_1",
        item_id: "item_fn_trace_1",
        output_index: 0,
        call_id: "call_geo_trace_1",
        name: "resolve_location",
        arguments: JSON.stringify({
          mode: "search",
          field: "pickup",
          description: "台北車站",
        }),
      });
      transport.serverEvent({
        event_id: "evt_audio_trace_1",
        type: "response.output_audio.delta",
        response_id: "resp_trace_1",
        item_id: "item_out_trace_1",
        output_index: 0,
        content_index: 0,
        delta: Buffer.from([7, 8]).toString("base64"),
      });
      transport.serverEvent({
        event_id: "evt_audio_done_trace_1",
        type: "response.output_audio.done",
        response_id: "resp_trace_1",
        item_id: "item_out_trace_1",
        output_index: 0,
        content_index: 0,
      });
      transport.serverEvent({
        event_id: "evt_resp_done_trace_1",
        type: "response.done",
        response: {
          id: "resp_trace_1",
          status: "completed",
          output: [],
          usage: { total_tokens: 165, input_tokens: 120, output_tokens: 45 },
        },
      });

      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "tool_proposal",
          proposal: {
            name: "resolve_location",
            args: { mode: "search", field: "pickup", description: "台北車站" },
          },
        }),
      );
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "usage",
          totalTokens: 165,
          inputTokens: 120,
          outputTokens: 45,
        }),
      );
      expect(
        built.events.filter((e) => e.kind === "audio_output"),
      ).toHaveLength(1);
    });
  });

  describe("optional input transcript capability", () => {
    it("supportsInputTranscript is false by default and transcript events are not surfaced", async () => {
      const built = buildSession();
      expect(built.session.supportsInputTranscript).toBe(false);
      const transport = await connectAndReady(built);
      transport.serverEvent({
        event_id: "evt_transcript_1",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_in_1",
        content_index: 0,
        transcript: "從台北車站到西門町",
      });
      expect(built.events.some((e) => e.kind === "input_transcript")).toBe(
        false,
      );
    });

    it("surfaces input_transcript once input transcription is configured before connect()", async () => {
      const built = buildSession();
      built.session.configureInputTranscription("whisper-1");
      expect(built.session.supportsInputTranscript).toBe(true);
      const transport = await connectAndReady(built);

      const sent = transport.sentClientEvents();
      expect(sent[0]).toMatchObject({
        session: {
          audio: { input: { transcription: { model: "whisper-1" } } },
        },
      });

      transport.serverEvent({
        event_id: "evt_transcript_1",
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_in_1",
        content_index: 0,
        transcript: "從台北車站到西門町",
      });
      expect(built.events).toContainEqual({
        kind: "input_transcript",
        itemId: "item_in_1",
        transcript: "從台北車站到西門町",
      });

      transport.serverEvent({
        event_id: "evt_transcript_fail_1",
        type: "conversation.item.input_audio_transcription.failed",
        item_id: "item_in_2",
        content_index: 0,
        error: { type: "transcription_error", message: "audio too short" },
      });
      expect(built.events).toContainEqual({
        kind: "error",
        code: "voice_input_transcription_failed",
        message: "audio too short",
      });
    });

    it("rejects configuring input transcription after connect() has already been called", async () => {
      const built = buildSession();
      await connectAndReady(built);
      expect(() =>
        built.session.configureInputTranscription("whisper-1"),
      ).toThrow(NativeVoiceSessionError);
    });
  });

  describe("tool proposals bridged to the shared DRTS tool gateway", () => {
    it("maps a function_call_arguments.done event to a validated VoiceToolProposal", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      transport.serverEvent({
        event_id: "evt_fn_1",
        type: "response.function_call_arguments.done",
        response_id: "resp_1",
        item_id: "item_fn_1",
        output_index: 0,
        call_id: "call_geo_001",
        name: "resolve_location",
        arguments: JSON.stringify({
          mode: "search",
          field: "pickup",
          description: "台北車站",
        }),
      });

      expect(built.events).toContainEqual({
        kind: "tool_proposal",
        responseId: "resp_1",
        itemId: "item_fn_1",
        callId: "call_geo_001",
        proposal: {
          name: "resolve_location",
          args: { mode: "search", field: "pickup", description: "台北車站" },
        },
      });
    });

    it("negative fixture: an unrecognized tool name fails closed with an error event, never a thrown exception or forwarded proposal", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });

      expect(() =>
        transport.serverEvent({
          event_id: "evt_fn_bad",
          type: "response.function_call_arguments.done",
          response_id: "resp_1",
          item_id: "item_fn_bad",
          output_index: 0,
          call_id: "call_bad_1",
          name: "create_booking_receipt",
          arguments: "{}",
        }),
      ).not.toThrow();

      expect(built.events.some((e) => e.kind === "tool_proposal")).toBe(false);
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "error",
          code: "voice_tool_proposal_invalid",
        }),
      );
    });

    it("negative fixture: malformed JSON arguments fail closed with an error event", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      transport.serverEvent({
        event_id: "evt_fn_malformed",
        type: "response.function_call_arguments.done",
        response_id: "resp_1",
        item_id: "item_fn_malformed",
        output_index: 0,
        call_id: "call_malformed_1",
        name: "resolve_location",
        arguments: "{not-json",
      });
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "error",
          code: "voice_tool_proposal_invalid",
        }),
      );
    });
  });

  describe("cancel", () => {
    it("sends response.cancel for the active response and reports cancelled on response.done", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });

      built.session.cancelResponse();
      const sent = transport.sentClientEvents();
      expect(sent.at(-1)).toMatchObject({
        type: "response.cancel",
        response_id: "resp_1",
      });

      transport.serverEvent({
        event_id: "evt_resp_done_cancelled",
        type: "response.done",
        response: { id: "resp_1", status: "cancelled", output: [] },
      });
      expect(built.events).toContainEqual({
        kind: "cancelled",
        responseId: "resp_1",
      });
    });

    it("negative fixture: cancelling with no active response throws and sends nothing", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      expect(() => built.session.cancelResponse()).toThrow(
        NativeVoiceSessionError,
      );
      expect(transport.sent).toHaveLength(1); // only the initial session.update
    });

    it("negative fixture: cancelling a stale/non-active response id throws and sends nothing", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_current", status: "in_progress" },
      });
      const sentBefore = transport.sent.length;
      expect(() => built.session.cancelResponse("resp_old_turn")).toThrow(
        NativeVoiceSessionError,
      );
      expect(transport.sent).toHaveLength(sentBefore);
    });
  });

  describe("truncate on caller barge-in", () => {
    function buildFenceAndConfirmation() {
      const clearCalls: string[] = [];
      const sink: VoiceMediaOutputSink = {
        clear: () => clearCalls.push("clear"),
        write: () => {},
      };
      const fence = new VoiceMediaOutputFence({
        sessionId: "sess-1",
        scopeId: "scope-1",
        sink,
        maxBufferedAudioMs: 10_000,
      });
      const invalidateCalls: string[] = [];
      const confirmationController = new VoiceConfirmationController({
        play: async () => {},
        clear: () => {},
        invalidate: async (reason) => {
          invalidateCalls.push(reason);
        },
      });
      return { fence, confirmationController, clearCalls, invalidateCalls };
    }

    it("clears the fence, invalidates the active confirmation, and emits a truncated + conversation.item.truncate", async () => {
      const { fence, confirmationController, clearCalls, invalidateCalls } =
        buildFenceAndConfirmation();
      const built = buildSession({ fence, confirmationController });
      const transport = await connectAndReady(built);

      const record = await built.session.truncate("item_readback_1", 1150);

      expect(record).toMatchObject({
        itemId: "item_readback_1",
        audioEndMs: 1150,
        reason: "caller_barge_in",
      });
      expect(clearCalls).toEqual(["clear"]);
      expect(invalidateCalls).toEqual(["unknown_input"]);
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "truncated",
          itemId: "item_readback_1",
          audioEndMs: 1150,
        }),
      );
      const sent = transport.sentClientEvents();
      expect(sent.at(-1)).toMatchObject({
        type: "conversation.item.truncate",
        item_id: "item_readback_1",
        audio_end_ms: 1150,
      });
    });
  });

  describe("replay and duplicate event handling", () => {
    it("ignores a replayed event_id and emits duplicate_event_ignored instead of double-processing it", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      transport.serverEvent({
        event_id: "evt_resp_done_1",
        type: "response.done",
        response: {
          id: "resp_1",
          status: "completed",
          output: [],
          usage: { total_tokens: 10, input_tokens: 5, output_tokens: 5 },
        },
      });
      // Replay the exact same event_id (e.g. a transport-level retry).
      transport.serverEvent({
        event_id: "evt_resp_done_1",
        type: "response.done",
        response: {
          id: "resp_1",
          status: "completed",
          output: [],
          usage: { total_tokens: 10, input_tokens: 5, output_tokens: 5 },
        },
      });

      const usageEvents = built.events.filter((e) => e.kind === "usage");
      expect(usageEvents).toHaveLength(1);
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "diagnostic",
          code: "duplicate_event_ignored",
          detail: expect.objectContaining({ eventId: "evt_resp_done_1" }),
        }),
      );
    });
  });

  describe("stale response id handling", () => {
    it("ignores an audio delta for a response id that is no longer active", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created_1",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      // A brand-new response supersedes resp_1 before resp_1 ever finished.
      transport.serverEvent({
        event_id: "evt_resp_created_2",
        type: "response.created",
        response: { id: "resp_2", status: "in_progress" },
      });
      // A late/duplicated audio chunk for the now-superseded response.
      transport.serverEvent({
        event_id: "evt_audio_stale",
        type: "response.output_audio.delta",
        response_id: "resp_1",
        item_id: "item_out_1",
        output_index: 0,
        content_index: 0,
        delta: Buffer.from([9, 9]).toString("base64"),
      });

      expect(built.events.some((e) => e.kind === "audio_output")).toBe(false);
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "diagnostic",
          code: "stale_response_ignored",
          detail: expect.objectContaining({
            responseId: "resp_1",
            activeResponseId: "resp_2",
          }),
        }),
      );
    });

    it("ignores a response.done for a response id that is not the active one", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created_1",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      transport.serverEvent({
        event_id: "evt_resp_created_2",
        type: "response.created",
        response: { id: "resp_2", status: "in_progress" },
      });
      transport.serverEvent({
        event_id: "evt_resp_done_stale",
        type: "response.done",
        response: { id: "resp_1", status: "completed", output: [] },
      });

      expect(
        built.events.some(
          (e) => e.kind === "response_terminal" && e.responseId === "resp_1",
        ),
      ).toBe(false);
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "diagnostic",
          code: "stale_response_ignored",
          detail: expect.objectContaining({ responseId: "resp_1" }),
        }),
      );
      // resp_2 is still active and can still be legitimately completed.
      transport.serverEvent({
        event_id: "evt_resp_done_live",
        type: "response.done",
        response: { id: "resp_2", status: "completed", output: [] },
      });
      expect(built.events).toContainEqual({
        kind: "response_terminal",
        responseId: "resp_2",
        status: "completed",
      });
    });

    it("does not adopt a response-scoped event as active without a preceding response.created", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      transport.serverEvent({
        event_id: "evt_fn_out_of_order",
        type: "response.function_call_arguments.done",
        response_id: "resp_never_started",
        item_id: "item_fn_1",
        output_index: 0,
        call_id: "call_1",
        name: "resolve_location",
        arguments: "{}",
      });
      expect(built.events.some((e) => e.kind === "tool_proposal")).toBe(false);
      expect(built.events).toContainEqual(
        expect.objectContaining({
          kind: "diagnostic",
          code: "stale_response_ignored",
          detail: expect.objectContaining({ responseId: "resp_never_started" }),
        }),
      );
    });

    it("ignores a replayed response.created for an already-concluded response id, keeping the current response active", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      transport.serverEvent({
        event_id: "evt_created_old",
        type: "response.created",
        response: { id: "resp_old", status: "in_progress" },
      });
      transport.serverEvent({
        event_id: "evt_done_old",
        type: "response.done",
        response: { id: "resp_old", status: "completed", output: [] },
      });
      transport.serverEvent({
        event_id: "evt_created_current",
        type: "response.created",
        response: { id: "resp_current", status: "in_progress" },
      });
      // A replay of the old response's start, under a brand-new event_id,
      // must not reactivate it over the current response.
      transport.serverEvent({
        event_id: "evt_created_old_replayed",
        type: "response.created",
        response: { id: "resp_old", status: "in_progress" },
      });
      transport.serverEvent({
        event_id: "evt_fn_old_replayed",
        type: "response.function_call_arguments.done",
        response_id: "resp_old",
        item_id: "item_fn_old",
        output_index: 0,
        call_id: "call_old",
        name: "resolve_location",
        arguments: "{}",
      });
      transport.serverEvent({
        event_id: "evt_done_current",
        type: "response.done",
        response: { id: "resp_current", status: "completed", output: [] },
      });

      expect(
        built.events.filter((e) => e.kind === "tool_proposal"),
      ).toHaveLength(0);
      expect(
        built.events.some(
          (e) =>
            e.kind === "response_terminal" && e.responseId === "resp_current",
        ),
      ).toBe(true);
    });
  });

  describe("reconnection", () => {
    it("closes the abandoned transport, opens a fresh one, and fences late events from the old one", async () => {
      const built = buildSession();
      const first = await connectAndReady(built);
      expect(built.transports).toHaveLength(1);

      const reconnectPromise = built.session.reconnect();
      const second = built.transports[1]!;
      second.open();
      await reconnectPromise;

      expect(first.readyState).toBe(FakeNativeVoiceTransport.CLOSED);
      expect(built.events).toContainEqual({ kind: "reconnected", attempt: 2 });

      // The new transport must have been re-configured identically.
      expect(second.sentClientEvents()[0]).toMatchObject({
        type: "session.update",
      });

      // A late message on the abandoned (generation-1) transport must not
      // be processed as if it belonged to the live session.
      const eventsBeforeStaleMessage = built.events.length;
      first.serverEvent({
        event_id: "evt_from_old_transport",
        type: "session.updated",
        session: { type: "realtime" },
      });
      expect(built.events).toHaveLength(eventsBeforeStaleMessage);

      second.serverEvent({
        event_id: "evt_session_created_2",
        type: "session.created",
        session: { type: "realtime", id: "sess_2" },
      });
      expect(built.events).toContainEqual({
        kind: "session_ready",
        sessionId: "sess_2",
      });
    });

    it("preserves the verified-account fail-closed guard on reconnect() and never constructs a transport", async () => {
      const built = buildSession({
        profile: { ...FIXTURE_PROFILE, accountCapabilityVerified: true },
      });
      await expect(built.session.connect()).rejects.toMatchObject({
        code: "voice_fixture_forbidden",
      });
      await expect(built.session.reconnect()).rejects.toMatchObject({
        code: "voice_fixture_forbidden",
      });
      expect(built.transports).toHaveLength(0);
    });

    it("preserves the empty-token fail-closed guard on reconnect() and never constructs a transport", async () => {
      const built = buildSession({ token: "" });
      await expect(built.session.connect()).rejects.toBeInstanceOf(
        NativeVoiceSessionError,
      );
      await expect(built.session.reconnect()).rejects.toBeInstanceOf(
        NativeVoiceSessionError,
      );
      expect(built.transports).toHaveLength(0);
    });
  });

  describe("a full session.updated acknowledgement must not leak into a later connection's own request (R9)", () => {
    for (const entry of ["reconnect", "connect-after-close"] as const) {
      for (const acknowledged of [false, true]) {
        it(
          `${entry} after ${acknowledged ? "a full documented session.updated acknowledgement" : "no acknowledgement (control)"} ` +
            "sends only the client-writable config",
          async () => {
            const built = buildSession();
            const first = await connectAndReady(built);
            const original = first.sentClientEvents()[0]![
              "session"
            ] as OpenAiRealtimeGaSessionConfig;

            if (acknowledged) {
              // A synthetic instance of the documented GA session resource
              // (the response `session` object on `session.created`/
              // `session.updated`): `id`/`object`/`expires_at` describe
              // *this* (existing) server-side session -- never a valid
              // field of a later connection's own `session.update` request
              // (review-41dc21c0/review.md R9).
              first.serverEvent({
                event_id: "evt_session_updated_ack",
                type: "session.updated",
                session: {
                  ...original,
                  id: "sess_synthetic_old",
                  object: "realtime.session",
                  expires_at: 1800000000,
                },
              });
              expect(built.session.isConnected()).toBe(true);
            }

            if (entry === "connect-after-close") first.close();

            const opening =
              entry === "reconnect"
                ? built.session.reconnect()
                : built.session.connect();
            const second = built.transports[built.transports.length - 1]!;
            second.open();
            await opening;

            const request = second.sentClientEvents()[0]!["session"] as Record<
              string,
              unknown
            >;
            built.session.terminate();

            for (const serverOnlyKey of ["id", "object", "expires_at"]) {
              expect(serverOnlyKey in request).toBe(false);
            }
            expect(request).toEqual(original);
          },
        );
      }
    }
  });

  describe("pending connection ownership and cancellation", () => {
    it("terminate() during connect() closes the connecting transport and settles connect with a single ended event", async () => {
      const built = buildSession();
      const connectPromise = built.session.connect();
      const transport = built.transports[0]!;
      built.session.terminate();
      // A late "open" callback racing the terminate() above must not
      // resurrect the already-closed transport's state.
      transport.fire("open", {});
      await connectPromise.catch(() => {});
      expect(transport.readyState).toBe(FakeNativeVoiceTransport.CLOSED);
      expect(built.events.filter((e) => e.kind === "ended")).toHaveLength(1);
    });

    it("rejects the pending connect() promptly when the transport closes before it ever opens", async () => {
      const built = buildSession();
      const connectPromise = built.session.connect();
      built.transports[0]!.close();
      const outcome = await Promise.race([
        connectPromise.then(
          () => "resolved" as const,
          () => "rejected" as const,
        ),
        new Promise<"pending">((resolve) =>
          setTimeout(() => resolve("pending"), 40),
        ),
      ]);
      expect(outcome).toBe("rejected");
    });

    it("terminate() settles the pending connect() even when the transport never fires any event at all (R3e)", async () => {
      const built = buildSession();
      const connectPromise = built.session.connect();
      built.session.terminate();
      const outcome = await Promise.race([
        connectPromise.then(
          () => "resolved" as const,
          () => "rejected" as const,
        ),
        new Promise<"pending">((resolve) =>
          setTimeout(() => resolve("pending"), 40),
        ),
      ]);
      expect(outcome).toBe("rejected");
      expect(built.transports[0]!.readyState).toBe(
        FakeNativeVoiceTransport.CLOSED,
      );
    });

    for (const failure of ["error", "close"] as const) {
      it(`a pre-open transport ${failure} cannot later be promoted by a late "open" (R6)`, async () => {
        const built = buildSession();
        const connectPromise = built.session.connect();
        const transport = built.transports[0]!;
        if (failure === "error")
          transport.transportError("synthetic pre-open failure");
        else transport.close();
        await expect(connectPromise).rejects.toBeInstanceOf(
          NativeVoiceSessionError,
        );
        // The attempt already concluded; a late "open" (and a session.created
        // racing it) must never promote this transport to established.
        transport.fire("open", {});
        transport.serverEvent({
          event_id: "evt_late_session_created",
          type: "session.created",
          session: { type: "realtime", id: "sess_abandoned" },
        });
        expect({
          connected: built.session.isConnected(),
          sent: transport.sentClientEvents().length,
          readyEvents: built.events.filter((e) => e.kind === "session_ready")
            .length,
        }).toEqual({ connected: false, sent: 0, readyEvents: 0 });
      });
    }

    it("concurrent connect() calls share a single in-flight transport", async () => {
      const built = buildSession();
      const p1 = built.session.connect();
      const p2 = built.session.connect();
      for (const transport of built.transports) transport.open();
      await Promise.all([p1, p2]);
      expect(built.transports).toHaveLength(1);
    });

    it("reconnect() while connect() is still pending settles and closes the abandoned connecting transport", async () => {
      const built = buildSession();
      const p1 = built.session.connect();
      const first = built.transports[0]!;
      const p2 = built.session.reconnect();
      const second = built.transports[1]!;
      // reconnect() cancels and settles `first`'s connect() immediately --
      // it must not be left pending forever waiting for an "open" that may
      // never come. A late open callback racing that cancellation must not
      // resurrect it either.
      first.fire("open", {});
      second.open();
      await expect(p1).rejects.toBeInstanceOf(NativeVoiceSessionError);
      await p2;
      expect(first.readyState).toBe(FakeNativeVoiceTransport.CLOSED);
      expect(built.transports).toHaveLength(2);
    });
  });

  describe("established transport failure", () => {
    it("an established transport error is observable and leaves the session disconnected", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      const eventsBefore = built.events.length;
      transport.transportError("synthetic transport failure");
      expect(
        built.events
          .slice(eventsBefore)
          .some((e) => e.kind === "error" || e.kind === "ended"),
      ).toBe(true);
      expect(built.session.isConnected()).toBe(false);
    });

    it("fences a late message delivered after the established transport already closed", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      built.session.requestResponse();
      transport.serverEvent({
        event_id: "evt_resp_created",
        type: "response.created",
        response: { id: "resp_1", status: "in_progress" },
      });
      transport.close();
      transport.serverEvent({
        event_id: "evt_fn_late",
        type: "response.function_call_arguments.done",
        response_id: "resp_1",
        item_id: "item_fn_late",
        output_index: 0,
        call_id: "call_late",
        name: "resolve_location",
        arguments: "{}",
      });
      expect(
        built.events.filter((e) => e.kind === "tool_proposal"),
      ).toHaveLength(0);
    });
  });

  describe("a fresh connect() must not inherit the old active response after an established failure (R10)", () => {
    for (const failure of ["provider close", "established error"] as const) {
      it(`${failure} followed by connect() rejects cancellation of the old response id and ignores its late events`, async () => {
        const built = buildSession();
        const first = await connectAndReady(built);
        built.session.requestResponse();
        first.serverEvent({
          event_id: "evt_resp_created_old",
          type: "response.created",
          response: { id: "resp_old", status: "in_progress" },
        });

        // Fail the established transport without a terminal response.done
        // -- the exact gap this review's minimal reproduction targets.
        if (failure === "provider close") first.close();
        else first.transportError("synthetic established failure");

        // connect() (not reconnect()) builds a brand-new session with no
        // response of its own yet.
        const connectPromise = built.session.connect();
        const second = built.transports[built.transports.length - 1]!;
        expect(second).not.toBe(first);
        second.open();
        await connectPromise;
        second.serverEvent({
          event_id: "evt_session_created_fresh",
          type: "session.created",
          session: { type: "realtime", id: "sess_fresh" },
        });

        const sentBefore = second.sent.length;
        expect(() => built.session.cancelResponse()).toThrow(
          NativeVoiceSessionError,
        );
        expect(() => built.session.cancelResponse("resp_old")).toThrow(
          NativeVoiceSessionError,
        );
        // Neither cancellation attempt may put a `response.cancel` frame
        // for the stale id on the replacement socket.
        expect(second.sent).toHaveLength(sentBefore);
        expect(
          second
            .sentClientEvents()
            .some((frame) => frame["type"] === "response.cancel"),
        ).toBe(false);

        const eventsBeforeStale = built.events.length;
        second.serverEvent({
          event_id: "evt_old_audio_on_fresh_socket",
          type: "response.output_audio.delta",
          response_id: "resp_old",
          item_id: "item_old",
          output_index: 0,
          content_index: 0,
          delta: Buffer.from("stale").toString("base64"),
        });
        second.serverEvent({
          event_id: "evt_old_tool_on_fresh_socket",
          type: "response.function_call_arguments.done",
          response_id: "resp_old",
          item_id: "item_old",
          output_index: 0,
          call_id: "call_old",
          name: "resolve_location",
          arguments: "{}",
        });
        const newEvents = built.events.slice(eventsBeforeStale);
        expect(
          newEvents.some(
            (e) => e.kind === "audio_output" || e.kind === "tool_proposal",
          ),
        ).toBe(false);
        expect(
          newEvents.filter(
            (e) =>
              e.kind === "diagnostic" && e.code === "stale_response_ignored",
          ),
        ).toHaveLength(2);
      });
    }

    it("explicit reconnect() still clears the old active response (control) and the fresh connection accepts its own new response", async () => {
      const built = buildSession();
      const first = await connectAndReady(built);
      built.session.requestResponse();
      first.serverEvent({
        event_id: "evt_resp_created_old",
        type: "response.created",
        response: { id: "resp_old", status: "in_progress" },
      });

      const reconnectPromise = built.session.reconnect();
      const second = built.transports[built.transports.length - 1]!;
      second.open();
      await reconnectPromise;
      second.serverEvent({
        event_id: "evt_session_created_fresh",
        type: "session.created",
        session: { type: "realtime", id: "sess_fresh" },
      });

      expect(() => built.session.cancelResponse()).toThrow(
        NativeVoiceSessionError,
      );

      built.session.requestResponse();
      second.serverEvent({
        event_id: "evt_resp_created_new",
        type: "response.created",
        response: { id: "resp_new", status: "in_progress" },
      });
      built.session.cancelResponse();
      expect(second.sentClientEvents().at(-1)).toMatchObject({
        type: "response.cancel",
        response_id: "resp_new",
      });
    });
  });

  describe("termination", () => {
    it("closes the transport, emits ended, and rejects further mutating calls", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);

      built.session.terminate();
      expect(transport.readyState).toBe(FakeNativeVoiceTransport.CLOSED);
      expect(built.events).toContainEqual({
        kind: "ended",
        reason: "closed_by_caller",
      });
      expect(built.session.isTerminated()).toBe(true);
      expect(built.session.isConnected()).toBe(false);

      expect(() => built.session.sendAudioFrame(new Uint8Array([1]))).toThrow(
        NativeVoiceSessionError,
      );
      expect(() => built.session.requestResponse()).toThrow(
        NativeVoiceSessionError,
      );
      await expect(built.session.connect()).rejects.toThrow(
        NativeVoiceSessionError,
      );
      // terminate() itself stays idempotent and does not re-emit "ended".
      const endedCountBefore = built.events.filter(
        (e) => e.kind === "ended",
      ).length;
      built.session.terminate();
      expect(built.events.filter((e) => e.kind === "ended")).toHaveLength(
        endedCountBefore,
      );
    });

    it("an unsolicited provider-initiated close emits ended with closed_by_provider", async () => {
      const built = buildSession();
      const transport = await connectAndReady(built);
      transport.close();
      expect(built.events).toContainEqual({
        kind: "ended",
        reason: "closed_by_provider",
      });
      expect(built.session.isConnected()).toBe(false);
    });
  });
});
