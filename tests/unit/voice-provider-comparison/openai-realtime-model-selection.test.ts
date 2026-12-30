import { describe, expect, it } from "vitest";
import {
  composeNativeVoiceDuplexSessionFactoryForProvider,
  createRuntimeHostedNativeVoiceAccess,
  DEFAULT_OPENAI_REALTIME_MODEL_ID,
  resolveConfiguredNativeVoiceProvider,
  resolveOpenAiRealtimeConfig,
  resolveOpenAiRealtimeModelId,
} from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import type {
  NativeVoiceDuplexEvent,
  NativeVoiceTransportEvent,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import {
  createOpenAiRealtimeDuplexProfile,
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
  OpenAiRealtimeDuplexSession,
} from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import {
  OPENAI_REALTIME_2_1_MODEL_ID,
  OPENAI_REALTIME_GA_MODEL_ID,
  type NativeVoiceProfile,
  type OpenAiRealtimeGaServerEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/types";

class FakeTransport implements NativeVoiceTransportLike {
  readyState = 0;
  readonly sent: Array<string | Uint8Array> = [];
  private readonly listeners = new Map<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  >();

  send(data: string | Uint8Array): void {
    if (this.readyState !== 1) throw new Error("not open");
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.fire("close", {});
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: NativeVoiceTransportEvent) => void,
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  open(): void {
    this.readyState = 1;
    this.fire("open", {});
  }

  serverEvent(event: OpenAiRealtimeGaServerEvent): void {
    this.fire("message", { data: JSON.stringify(event) });
  }

  fire(type: string, event: NativeVoiceTransportEvent): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  sentJson(): Array<Record<string, unknown>> {
    return this.sent.map((entry) =>
      JSON.parse(
        typeof entry === "string" ? entry : Buffer.from(entry).toString("utf8"),
      ),
    );
  }
}

function makeFence(): VoiceMediaOutputFence {
  return new VoiceMediaOutputFence({
    sessionId: "sess-test",
    scopeId: "scope-test",
    maxBufferedAudioMs: 1000,
    sink: { write() {}, clear() {} },
  });
}

describe("OpenAI Realtime model selection and gpt-realtime-2.1 offline parity", () => {
  it("preserves default gpt-realtime behavior when VOICE_NATIVE_OPENAI_MODEL_ID is unset", () => {
    const env = { OPENAI_API_KEY: "sk-offline-fixture" } as NodeJS.ProcessEnv;
    expect(DEFAULT_OPENAI_REALTIME_MODEL_ID).toBe(OPENAI_REALTIME_GA_MODEL_ID);
    expect(DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.modelId).toBe(
      OPENAI_REALTIME_GA_MODEL_ID,
    );
    expect(resolveOpenAiRealtimeModelId(env)).toBe(OPENAI_REALTIME_GA_MODEL_ID);
    expect(resolveOpenAiRealtimeConfig(env).modelId).toBe(
      OPENAI_REALTIME_GA_MODEL_ID,
    );
    expect(resolveConfiguredNativeVoiceProvider(env)).toBe("openai_realtime");

    const seenUrls: string[] = [];
    const factory = composeNativeVoiceDuplexSessionFactoryForProvider(
      "openai_realtime",
      {
        env,
        transportFactory: (url) => {
          seenUrls.push(url);
          return new FakeTransport();
        },
      },
    );
    expect(factory).toBeDefined();
    const session = factory!("sess-default", makeFence());
    expect((session as OpenAiRealtimeDuplexSession).profile.modelId).toBe(
      "gpt-realtime",
    );
    session.terminate();
    expect(seenUrls).toHaveLength(0);
  });

  it("pins hosted access and dialed URL to gpt-realtime-2.1 when explicitly selected via env", async () => {
    const env = {
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
      VOICE_NATIVE_PROVIDER: "openai_realtime",
      VOICE_NATIVE_OPENAI_MODEL_ID: OPENAI_REALTIME_2_1_MODEL_ID,
      VOICE_NATIVE_REALTIME_API_KEY: "sk-offline-fixture",
    } as NodeJS.ProcessEnv;

    const access = createRuntimeHostedNativeVoiceAccess(
      env,
      new AbortController().signal,
    );
    expect(access).toBeDefined();
    if (!access) throw new Error("expected access");
    expect(
      access.allowsTarget({
        provider: "openai",
        modelId: OPENAI_REALTIME_2_1_MODEL_ID,
      }),
    ).toBe(true);
    expect(
      access.allowsTarget({
        provider: "openai",
        modelId: OPENAI_REALTIME_GA_MODEL_ID,
      }),
    ).toBe(false);

    const calls: Array<{
      url: string;
      headers: Readonly<Record<string, string>>;
    }> = [];
    const transports: FakeTransport[] = [];
    const factory = composeNativeVoiceDuplexSessionFactoryForProvider(
      "openai_realtime",
      {
        env,
        hostedAccess: access,
        transportFactory: (url, headers) => {
          calls.push({ url, headers });
          const t = new FakeTransport();
          transports.push(t);
          return t;
        },
      },
    );
    expect(factory).toBeDefined();
    const session = factory!("sess-21", makeFence());
    const connectPromise = session.connect();
    transports[0]!.open();
    await connectPromise;

    expect(calls[0]?.url).toBe(
      "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
    );
    expect(calls[0]?.headers).toEqual({
      Authorization: "Bearer sk-offline-fixture",
    });
    expect(calls[0]?.headers).not.toHaveProperty("OpenAI-Beta");

    const sessionUpdate = transports[0]!
      .sentJson()
      .find((ev) => ev.type === "session.update");
    expect(sessionUpdate).toBeDefined();
    const sessionBody = sessionUpdate!.session as Record<string, unknown>;
    expect(sessionBody.type).toBe("realtime");
    expect(sessionBody).not.toHaveProperty("model");
    session.terminate();
  });

  it("supports programmatic openAiModelId override without mutating global env", async () => {
    const env = { OPENAI_API_KEY: "sk-offline-fixture" } as NodeJS.ProcessEnv;
    const seenUrls: string[] = [];
    const transports: FakeTransport[] = [];
    const factory = composeNativeVoiceDuplexSessionFactoryForProvider(
      "openai_realtime",
      {
        env,
        openAiModelId: OPENAI_REALTIME_2_1_MODEL_ID,
        transportFactory: (url) => {
          seenUrls.push(url);
          const t = new FakeTransport();
          transports.push(t);
          return t;
        },
      },
    );
    expect(factory).toBeDefined();
    const session = factory!("sess-override", makeFence());
    const p = session.connect();
    transports[0]!.open();
    await p;
    expect(seenUrls[0]).toBe(
      "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
    );
    session.terminate();
  });

  it("fails closed on unsupported, retired, or malformed model ids", async () => {
    const badEnv = {
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
      VOICE_NATIVE_PROVIDER: "openai_realtime",
      VOICE_NATIVE_OPENAI_MODEL_ID: "gpt-4o-realtime-preview-2024-12-17",
      OPENAI_API_KEY: "sk-offline-fixture",
    } as NodeJS.ProcessEnv;

    expect(resolveOpenAiRealtimeModelId(badEnv)).toBeUndefined();
    expect(resolveConfiguredNativeVoiceProvider(badEnv)).toBeUndefined();
    expect(
      createRuntimeHostedNativeVoiceAccess(
        badEnv,
        new AbortController().signal,
      ),
    ).toBeUndefined();
    expect(
      composeNativeVoiceDuplexSessionFactoryForProvider("openai_realtime", {
        env: badEnv,
        transportFactory: () => new FakeTransport(),
      }),
    ).toBeUndefined();

    expect(() =>
      createOpenAiRealtimeDuplexProfile(
        "gpt-realtime-unknown" as typeof OPENAI_REALTIME_2_1_MODEL_ID,
      ),
    ).toThrow(/NATIVE_VOICE_UNSUPPORTED_MODEL|Unsupported OpenAI Realtime/);

    const badProfile: NativeVoiceProfile = {
      ...DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
      modelId: "gpt-4o-realtime-preview-2024-12-17",
      protocolVersion: "v1",
    };
    const badSession = new OpenAiRealtimeDuplexSession(
      () => new FakeTransport(),
      "wss://api.openai.test/v1/realtime",
      "sk-offline-fixture",
      badProfile,
    );
    await expect(badSession.connect()).rejects.toThrow(
      /Unsupported OpenAI Realtime/,
    );
  });

  it("handles gpt-realtime-2.1 session.updated metadata stripping on reconnect, tool calls with preamble audio, and cached_tokens_details usage", async () => {
    const transports: FakeTransport[] = [];
    const factory: NativeVoiceTransportFactory = () => {
      const t = new FakeTransport();
      transports.push(t);
      return t;
    };
    const session = new OpenAiRealtimeDuplexSession(
      factory,
      "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
      "sk-offline-fixture",
      createOpenAiRealtimeDuplexProfile(OPENAI_REALTIME_2_1_MODEL_ID),
    );
    const events: NativeVoiceDuplexEvent[] = [];
    session.onEvent((e) => events.push(e));

    const connectPromise = session.connect();
    transports[0]!.open();
    await connectPromise;
    transports[0]!.serverEvent({
      event_id: "evt_sc_1",
      type: "session.created",
      session: {
        type: "realtime",
        id: "sess_21_1",
        object: "realtime.session",
        model: "gpt-realtime-2.1",
        expires_at: 1_900_000_000,
      },
    });
    transports[0]!.serverEvent({
      event_id: "evt_su_1",
      type: "session.updated",
      session: {
        type: "realtime",
        id: "sess_21_1",
        object: "realtime.session",
        model: "gpt-realtime-2.1",
        expires_at: 1_900_000_000,
        reasoning: { effort: "low" },
        output_modalities: ["audio"],
      },
    });

    // Spoken preamble audio + function call + usage with cached_tokens_details
    transports[0]!.serverEvent({
      event_id: "evt_rc_1",
      type: "response.created",
      response: { id: "resp_21_1", status: "in_progress" },
    });
    transports[0]!.serverEvent({
      event_id: "evt_ad_1",
      type: "response.output_audio.delta",
      response_id: "resp_21_1",
      item_id: "item_audio_1",
      output_index: 0,
      content_index: 0,
      delta: Buffer.alloc(160, 0x7f).toString("base64"),
    });
    transports[0]!.serverEvent({
      event_id: "evt_fc_1",
      type: "response.function_call_arguments.done",
      response_id: "resp_21_1",
      item_id: "item_fc_1",
      output_index: 1,
      call_id: "call_21_1",
      name: "resolve_location",
      arguments: JSON.stringify({
        mode: "search",
        field: "pickup",
        description: "台北車站",
      }),
    });
    session.submitToolResult("call_21_1", {
      tool: "resolve_location",
      outcome: "ok",
      data: {},
      correlation_ref: "corr_21_1",
    });
    // Duplicate submission must be ignored (delivered once).
    session.submitToolResult("call_21_1", {
      tool: "resolve_location",
      outcome: "ok",
      data: {},
      correlation_ref: "corr_21_1_dup",
    });

    transports[0]!.serverEvent({
      event_id: "evt_rd_1",
      type: "response.done",
      response: {
        id: "resp_21_1",
        status: "completed",
        output: [
          { id: "item_reason_1", type: "reasoning" },
          {
            id: "item_fc_1",
            type: "function_call",
            name: "resolve_location",
            call_id: "call_21_1",
          },
        ],
        usage: {
          total_tokens: 1500,
          input_tokens: 1200,
          output_tokens: 300,
          input_token_details: {
            cached_tokens: 800,
            text_tokens: 700,
            audio_tokens: 500,
            cached_tokens_details: {
              text_tokens: 600,
              audio_tokens: 200,
            },
          },
          output_token_details: {
            text_tokens: 50,
            audio_tokens: 250,
          },
        },
      },
    });

    expect(events.some((e) => e.kind === "audio_output")).toBe(true);
    expect(events.some((e) => e.kind === "tool_proposal")).toBe(true);
    expect(events.find((e) => e.kind === "usage")).toMatchObject({
      kind: "usage",
      responseId: "resp_21_1",
      totalTokens: 1500,
      inputTokens: 1200,
      outputTokens: 300,
    });
    const sentOutputs = transports[0]!
      .sentJson()
      .filter(
        (ev) =>
          ev.type === "conversation.item.create" &&
          (ev.item as Record<string, unknown>)?.type === "function_call_output",
      );
    expect(sentOutputs).toHaveLength(1);

    // Queue a durable event while disconnected and verify reconnect strips response-only metadata.
    transports[0]!.close();
    session.appendApplicationEvent({
      event_id: "de_1",
      event_type: "booking.confirmed",
      occurred_at: "2026-12-26T12:00:00Z",
      public_projection: { status: "confirmed" },
    } as never);

    const reconnectPromise = session.reconnect();
    transports[1]!.open();
    await reconnectPromise;

    const reconnectUpdate = transports[1]!
      .sentJson()
      .find((ev) => ev.type === "session.update");
    const reconnectSession = reconnectUpdate!.session as Record<
      string,
      unknown
    >;
    expect(reconnectSession).not.toHaveProperty("id");
    expect(reconnectSession).not.toHaveProperty("object");
    expect(reconnectSession).not.toHaveProperty("expires_at");
    expect(reconnectSession).not.toHaveProperty("model");
    expect(reconnectSession).not.toHaveProperty("reasoning");

    // Stale generation tool call result must be ignored after reconnect.
    session.submitToolResult("call_21_1", {
      tool: "resolve_location",
      outcome: "ok",
      data: {},
      correlation_ref: "corr_stale",
    });
    const staleOutputs = transports[1]!
      .sentJson()
      .filter(
        (ev) =>
          ev.type === "conversation.item.create" &&
          (ev.item as Record<string, unknown>)?.type === "function_call_output",
      );
    expect(staleOutputs).toHaveLength(0);

    // Queued durable application event must have been flushed on reconnect.
    const flushedAppEvents = transports[1]!
      .sentJson()
      .filter(
        (ev) =>
          ev.type === "conversation.item.create" &&
          JSON.stringify(ev).includes("[APPLICATION_EVENT:booking.confirmed]"),
      );
    expect(flushedAppEvents).toHaveLength(1);
    session.terminate();
  });

  it("allows a leading reasoning item during isolated confirmation while still rejecting message items or duplicate function calls", async () => {
    const transports: FakeTransport[] = [];
    const seenUrls: string[] = [];
    const session = new OpenAiRealtimeDuplexSession(
      (url) => {
        seenUrls.push(url);
        const t = new FakeTransport();
        transports.push(t);
        return t;
      },
      "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
      "sk-offline-fixture",
      createOpenAiRealtimeDuplexProfile(OPENAI_REALTIME_2_1_MODEL_ID),
    );
    const events: NativeVoiceDuplexEvent[] = [];
    session.onEvent((e) => events.push(e));

    const connectPromise = session.connect();
    transports[0]!.open();
    await connectPromise;
    transports[0]!.serverEvent({
      event_id: "evt_c_sc",
      type: "session.created",
      session: { type: "realtime", id: "sess_conf_1" },
    });

    // Case 1: reasoning + single function_call -> accepted
    const ac1 = new AbortController();
    let unresolved1 = 0;
    session.requestConfirmationDecision(
      {
        requestId: "req_1",
        audio: Buffer.alloc(320, 0x7f),
        instructions: "judge confirm",
      },
      ac1.signal,
      () => {
        unresolved1 += 1;
      },
    );
    const confArgs = JSON.stringify({
      proposal_ref: "prop_ref_1",
      decision: "confirm",
    });
    transports[0]!.serverEvent({
      event_id: "evt_c_rc1",
      type: "response.created",
      response: {
        id: "resp_c1",
        status: "in_progress",
        metadata: { confirmation_request_id: "req_1" },
      },
    });
    transports[0]!.serverEvent({
      event_id: "evt_c_fc1",
      type: "response.function_call_arguments.done",
      response_id: "resp_c1",
      item_id: "item_c1",
      output_index: 1,
      call_id: "call_c1",
      name: "respond_to_confirmation",
      arguments: confArgs,
    });
    transports[0]!.serverEvent({
      event_id: "evt_c_rd1",
      type: "response.done",
      response: {
        id: "resp_c1",
        status: "completed",
        metadata: { confirmation_request_id: "req_1" },
        output: [
          { id: "item_reason_c1", type: "reasoning" },
          {
            id: "item_c1",
            type: "function_call",
            name: "respond_to_confirmation",
            call_id: "call_c1",
            arguments: confArgs,
          },
        ],
      },
    });

    expect(unresolved1).toBe(0);
    expect(
      events.some(
        (e) =>
          e.kind === "tool_proposal" &&
          e.callId === "call_c1" &&
          e.confirmationRequestId === "req_1",
      ),
    ).toBe(true);
    // Transcription helper connection must also use gpt-realtime-2.1 URL.
    expect(seenUrls).toEqual([
      "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
      "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1",
    ]);

    // Case 2: reasoning + message + function_call -> rejected (unresolved)
    const ac2 = new AbortController();
    let unresolved2 = 0;
    session.requestConfirmationDecision(
      {
        requestId: "req_2",
        audio: Buffer.alloc(320, 0x7f),
        instructions: "judge confirm",
      },
      ac2.signal,
      () => {
        unresolved2 += 1;
      },
    );
    transports[0]!.serverEvent({
      event_id: "evt_c_rc2",
      type: "response.created",
      response: {
        id: "resp_c2",
        status: "in_progress",
        metadata: { confirmation_request_id: "req_2" },
      },
    });
    transports[0]!.serverEvent({
      event_id: "evt_c_fc2",
      type: "response.function_call_arguments.done",
      response_id: "resp_c2",
      item_id: "item_c2",
      output_index: 2,
      call_id: "call_c2",
      name: "respond_to_confirmation",
      arguments: confArgs,
    });
    transports[0]!.serverEvent({
      event_id: "evt_c_rd2",
      type: "response.done",
      response: {
        id: "resp_c2",
        status: "completed",
        metadata: { confirmation_request_id: "req_2" },
        output: [
          { id: "item_reason_c2", type: "reasoning" },
          { id: "item_msg_c2", type: "message", role: "assistant" },
          {
            id: "item_c2",
            type: "function_call",
            name: "respond_to_confirmation",
            call_id: "call_c2",
            arguments: confArgs,
          },
        ],
      },
    });
    expect(unresolved2).toBe(1);
    expect(
      events.some((e) => e.kind === "tool_proposal" && e.callId === "call_c2"),
    ).toBe(false);

    ac1.abort();
    ac2.abort();
    session.terminate();
  });
});
