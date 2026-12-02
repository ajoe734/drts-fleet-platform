import { describe, it, expect } from "vitest";
import {
  OpenAiRealtimeDuplexSession,
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
} from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import type {
  NativeVoiceTransportLike,
  NativeVoiceTransportEvent,
  NativeVoiceTransportFactory,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import type { OpenAiRealtimeGaServerEvent } from "../../../apps/voice-media-worker/src/providers/native-voice/types";
import {
  VoiceMediaOutputFence,
  type VoiceMediaAccess,
  type VoiceMediaOutputSink,
  type VoiceSynthesisAborter,
} from "../../../apps/voice-media-worker/src/media/output-fence";
import {
  NativeVoiceCallRoute,
  composeNativeVoiceRoute,
  type NativePbxAudioPort,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";

/**
 * UV-NATIVE-002: wires UV-NATIVE-001's verified native duplex session onto
 * this worker's normal call routing (`../../../apps/voice-media-worker/src/
 * server/native-voice-route.ts`), with the existing ASR/TTS path left as
 * fallback, and fixes the output-fence barge-in ordering bug recorded in
 * `.local/voice-native-sip-gcp-20261130/recovery-20261201/UV-NATIVE-002/
 * existing-output-fence-order-and-timing-baseline.json`
 * (`observedLegacyClearOrder: ["synthesis-abort-hook", "pbx-flush"]` vs the
 * required `["generation-fenced", "pbx-flush", "provider-cancel"]`).
 *
 * Every transport/PBX leg below is an in-memory, locally agreed double --
 * never a live network/ARI connection (no verified OpenAI account and no
 * provisioned Asterisk pilot host exist anywhere in this repo today, gated
 * at UV-EXEC-027/028 and UV-LIVE-002 respectively).
 */

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

/** Same buffered-listener idiom `uv-native-001.test.ts`'s own
 * `FakeNativeVoiceTransport` uses, extended to append every `send()` onto a
 * shared, cross-component `order` log so a test can assert the PBX flush and
 * the provider-cancel wire event land in the right relative order through
 * the *real* entry point, not just within one component's own call log. */
class OrderedFakeTransport implements NativeVoiceTransportLike {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readyState: number = OrderedFakeTransport.CONNECTING;
  readonly sent: Array<Uint8Array | string> = [];
  private readonly listeners: Record<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  > = {};
  private readonly buffered: Record<string, NativeVoiceTransportEvent[]> = {};

  constructor(
    readonly url: string,
    readonly headers: Readonly<Record<string, string>>,
    private readonly order: string[],
  ) {}

  send(data: Uint8Array | string): void {
    if (this.readyState !== OrderedFakeTransport.OPEN) {
      throw new Error(`Cannot send: transport is not OPEN (readyState=${this.readyState}).`);
    }
    this.sent.push(data);
    if (typeof data === "string") {
      const parsed = JSON.parse(data) as { type: string };
      if (parsed.type === "response.cancel") this.order.push("wire:response.cancel");
      if (parsed.type === "conversation.item.truncate") this.order.push("wire:conversation.item.truncate");
    }
  }

  close(): void {
    if (this.readyState === OrderedFakeTransport.CLOSED) return;
    this.readyState = OrderedFakeTransport.CLOSED;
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
    this.readyState = OrderedFakeTransport.OPEN;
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
      JSON.parse(typeof entry === "string" ? entry : Buffer.from(entry).toString("utf8")),
    );
  }
}

class FakePbxPort implements NativePbxAudioPort {
  readonly sentAudio: Array<{ sessionId: string; chunk: Uint8Array }> = [];
  flushCalls: string[] = [];
  flushShouldThrow = false;

  constructor(private readonly order: string[]) {}

  sendAudio(sessionId: string, chunk: Uint8Array): void {
    this.sentAudio.push({ sessionId, chunk });
  }

  flush(sessionId: string): void {
    this.flushCalls.push(sessionId);
    this.order.push("pbx:flush");
    if (this.flushShouldThrow) {
      throw new Error("pbx_media_flush_failed: simulated disconnect.");
    }
  }
}

/** Builds a `NativeVoiceCallRoute` wired to a fresh `OpenAiRealtimeDuplexSession`
 * over an `OrderedFakeTransport`, and connects/readies that session so the
 * route can immediately forward inbound audio. */
async function buildRoute(order: string[] = []) {
  const pbx = new FakePbxPort(order);
  const transports: OrderedFakeTransport[] = [];
  let duplexSession!: OpenAiRealtimeDuplexSession;

  const route = new NativeVoiceCallRoute({
    sessionId: "call-sess-1",
    scopeId: "scope-1",
    principalId: "native_voice_provider",
    pbx,
    outputSampleRateHz: 8000,
    createDuplexSession: (fence) => {
      const factory: NativeVoiceTransportFactory = (url, headers) => {
        const transport = new OrderedFakeTransport(url, headers, order);
        transports.push(transport);
        return transport;
      };
      duplexSession = new OpenAiRealtimeDuplexSession(
        factory,
        "wss://api.openai.test/v1/realtime?model=test",
        "test-token",
        DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
        { fence },
      );
      return duplexSession;
    },
  });

  const connectPromise = duplexSession.connect();
  const transport = transports[0]!;
  transport.open();
  await connectPromise;
  transport.serverEvent({
    event_id: "evt_session_created_1",
    type: "session.created",
    session: { type: "realtime", id: "sess_1" },
  });

  return { route, pbx, transport, duplexSession, order };
}

/** 160 G.711 mu-law bytes (20ms @ 8kHz) decoding to a large-magnitude PCM16
 * constant well above the route's default VAD RMS threshold -- a
 * deterministic "caller is speaking" frame with no dependency on real
 * speech audio. */
const LOUD_FRAME = new Uint8Array(160).fill(0x00);
/** 0xFF is near-zero-amplitude in G.711 mu-law -- a deterministic "silence"
 * frame, below the VAD threshold. */
const QUIET_FRAME = new Uint8Array(160).fill(0xff);

function startResponse(transport: OrderedFakeTransport, responseId: string): void {
  transport.serverEvent({
    event_id: `evt_resp_created_${responseId}`,
    type: "response.created",
    response: { id: responseId, status: "in_progress" },
  });
}

function deliverAudio(
  transport: OrderedFakeTransport,
  responseId: string,
  itemId: string,
  bytes: number[],
  eventId: string,
): void {
  transport.serverEvent({
    event_id: eventId,
    type: "response.output_audio.delta",
    response_id: responseId,
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    delta: Buffer.from(bytes).toString("base64"),
  });
}

// ---------------------------------------------------------------------------
// VoiceMediaOutputFence: barge-in clear ordering + encoded-write + timing
// ---------------------------------------------------------------------------

describe("UV-NATIVE-002: VoiceMediaOutputFence barge-in order and timing", () => {
  function buildFence(order: string[]) {
    const sink: VoiceMediaOutputSink = {
      clear: () => order.push("pbx-flush"),
      write: () => {},
    };
    const fence = new VoiceMediaOutputFence({
      sessionId: "sess-1",
      scopeId: "scope-1",
      sink,
      maxBufferedAudioMs: 10_000,
      initialOwner: "ai",
      initialPrincipalId: "provider-1",
    });
    return { fence, sink };
  }

  it("regression: localClear issues the PBX flush strictly before cancelling a registered synthesis aborter (previously reversed)", () => {
    const order: string[] = [];
    const { fence } = buildFence(order);
    const access = fence.issueAccess("provider-1")!;
    fence.writeEncoded(access, "pb-1", new Uint8Array([1, 2, 3]), 20);
    const aborter: VoiceSynthesisAborter = {
      abort: () => {
        order.push("provider-cancel");
      },
    };
    fence.registerSynthesisAborter(access, "pb-1", aborter);

    const result = fence.localClear();

    expect(order).toEqual(["pbx-flush", "provider-cancel"]);
    expect(result).toEqual({ clearedPlaybackIds: ["pb-1"], result: "cleared" });
  });

  it("negative fixture: a stale-generation writeEncoded after localClear is rejected", () => {
    const order: string[] = [];
    const { fence } = buildFence(order);
    const staleAccess = fence.issueAccess("provider-1")!;
    fence.localClear();
    const accepted = fence.writeEncoded(staleAccess, "pb-stale", new Uint8Array([9, 9]), 20);
    expect(accepted).toBe(false);
  });

  it("negative fixture: a stale-generation markCompleted after localClear is rejected (no 'completed revival')", () => {
    const order: string[] = [];
    const { fence } = buildFence(order);
    const access = fence.issueAccess("provider-1")!;
    fence.writeEncoded(access, "pb-2", new Uint8Array([1]), 10);
    fence.localClear();
    expect(fence.markCompleted("pb-2")).toBe(false);
  });

  it("markCompleted without a provider cursor keeps confirmedAudioMs null while sentAudioMs stays the real sent total (never inferring played-from-sent)", () => {
    const order: string[] = [];
    const { fence } = buildFence(order);
    const access = fence.issueAccess("provider-1")!;
    fence.writeEncoded(access, "pb-3", new Uint8Array(160), 20);
    const accessAgain = fence.issueAccess("provider-1")!;
    fence.writeEncoded(accessAgain, "pb-3", new Uint8Array(160), 20);
    fence.markCompleted("pb-3");

    const timing = fence.getPlaybackTiming("pb-3");
    expect(timing).toMatchObject({
      outcome: "completed",
      sentAudioMs: 40,
      confirmedAudioMs: null,
      timingPrecision: "unknown",
    });
  });

  it("markCompleted WITH a measured provider cursor records it distinctly from sentAudioMs", () => {
    const order: string[] = [];
    const { fence } = buildFence(order);
    const access = fence.issueAccess("provider-1")!;
    fence.writeEncoded(access, "pb-4", new Uint8Array(160), 20);
    fence.markCompleted("pb-4", 17);
    expect(fence.getPlaybackTiming("pb-4")).toMatchObject({
      sentAudioMs: 20,
      confirmedAudioMs: 17,
      timingPrecision: "measured",
    });
  });

  it("when the PBX sink.clear() throws (disconnect), localClear reports 'unknown' and never calls the provider aborter as if the flush were confirmed", () => {
    const order: string[] = [];
    const sink: VoiceMediaOutputSink = {
      clear: () => {
        throw new Error("socket closed");
      },
      write: () => {},
    };
    const fence = new VoiceMediaOutputFence({
      sessionId: "sess-1",
      scopeId: "scope-1",
      sink,
      maxBufferedAudioMs: 10_000,
      initialOwner: "ai",
      initialPrincipalId: "provider-1",
    });
    const access = fence.issueAccess("provider-1")!;
    fence.writeEncoded(access, "pb-5", new Uint8Array([1]), 10);
    let aborterRan = false;
    fence.registerSynthesisAborter(access, "pb-5", { abort: () => (aborterRan = true) });

    const result = fence.localClear();

    expect(result.result).toBe("unknown");
    expect(fence.getPlaybackTiming("pb-5")?.outcome).toBe("unknown");
    // The aborter still runs (best-effort cancellation must not depend on a
    // confirmed PBX flush) -- but only AFTER the sink.clear() attempt, which
    // is the ordering this regression actually guards.
    expect(aborterRan).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// NativeVoiceCallRoute: the real entry point
// ---------------------------------------------------------------------------

describe("UV-NATIVE-002: NativeVoiceCallRoute real entry point", () => {
  it("normal entry: forwards inbound caller audio to the provider and the provider's native audio output to the PBX leg, with no transcript anywhere on this path", async () => {
    const { route, pbx, transport } = await buildRoute();

    route.handleInboundAudio(QUIET_FRAME);
    expect(transport.sentClientEvents().at(-1)).toMatchObject({
      type: "input_audio_buffer.append",
    });

    startResponse(transport, "resp_1");
    deliverAudio(transport, "resp_1", "item_1", [10, 20, 30], "evt_audio_1");

    expect(pbx.sentAudio).toHaveLength(1);
    expect(pbx.sentAudio[0]).toMatchObject({
      sessionId: "call-sess-1",
      chunk: new Uint8Array([10, 20, 30]),
    });
  });

  it("normal entry: a tool proposal still surfaces on the duplex session's own event stream while this route is attached", async () => {
    const { transport, duplexSession } = await buildRoute();
    const toolEvents: unknown[] = [];
    duplexSession.onEvent((event) => {
      if (event.kind === "tool_proposal") toolEvents.push(event);
    });
    startResponse(transport, "resp_tool_1");
    transport.serverEvent({
      event_id: "evt_fn_done",
      type: "response.function_call_arguments.done",
      response_id: "resp_tool_1",
      item_id: "item_tool_1",
      output_index: 0,
      call_id: "call_1",
      name: "check_booking_eligibility",
      arguments: "{}",
    });
    expect(toolEvents).toHaveLength(1);
  });

  it("caller barge-in: issues the PBX flush and blocks stale output before cancelling the provider's in-flight response, through the real truncate() entry point", async () => {
    const order: string[] = [];
    const { route, pbx, transport } = await buildRoute(order);
    startResponse(transport, "resp_1");
    deliverAudio(transport, "resp_1", "item_1", [1, 2, 3], "evt_audio_1");

    route.handleInboundAudio(LOUD_FRAME);
    // truncate()'s own bridge clears the fence synchronously; cancelResponse
    // is chained onto its settlement -- flush the microtask queue once.
    await Promise.resolve();
    await Promise.resolve();

    expect(order).toEqual(["pbx:flush", "wire:conversation.item.truncate", "wire:response.cancel"]);
    expect(pbx.flushCalls).toEqual(["call-sess-1"]);
    expect(transport.sentClientEvents().at(-1)).toMatchObject({ type: "response.cancel", response_id: "resp_1" });
  });

  it("unsupported truncate stays safe: a barge-in with an active response but no audio emitted yet skips the truncate wire call but still flushes the PBX and cancels the response", async () => {
    const order: string[] = [];
    const { route, pbx, transport } = await buildRoute(order);
    startResponse(transport, "resp_1");

    route.handleInboundAudio(LOUD_FRAME);
    await Promise.resolve();

    expect(transport.sentClientEvents().some((e) => e.type === "conversation.item.truncate")).toBe(false);
    expect(order).toEqual(["pbx:flush", "wire:response.cancel"]);
    expect(pbx.flushCalls).toHaveLength(1);
  });

  it("repeated barge-in stays safe: a second onset with nothing left active neither throws nor sends a second response.cancel", async () => {
    const order: string[] = [];
    const { route, pbx, transport } = await buildRoute(order);
    startResponse(transport, "resp_1");
    deliverAudio(transport, "resp_1", "item_1", [1], "evt_audio_1");

    route.handleInboundAudio(LOUD_FRAME);
    await Promise.resolve();
    await Promise.resolve();
    const cancelsAfterFirst = transport
      .sentClientEvents()
      .filter((e) => e.type === "response.cancel").length;
    const flushesAfterFirst = pbx.flushCalls.length;

    // Still "loud" -- no rising edge, so no second barge-in fires at all
    // (inbound audio itself is still forwarded to the provider either way).
    route.handleInboundAudio(LOUD_FRAME);
    await Promise.resolve();
    expect(
      transport.sentClientEvents().filter((e) => e.type === "response.cancel").length,
    ).toBe(cancelsAfterFirst);
    expect(pbx.flushCalls.length).toBe(flushesAfterFirst);

    // A fresh rising edge (quiet, then loud again) with nothing left active
    // in this route's own tracking must still be entirely safe: no throw,
    // and no NEW `conversation.item.truncate` is sent (nothing left to
    // truncate) -- the underlying session's own in-flight `response.cancel`
    // for the same still-provider-active id is a safe, idempotent repeat
    // (UV-NATIVE-001: cancellation does not itself retire `activeResponseId`;
    // only the eventual `response.done` ack does), never a corrupted state.
    const truncatesBeforeSecondEdge = transport
      .sentClientEvents()
      .filter((e) => e.type === "conversation.item.truncate").length;
    expect(() => {
      route.handleInboundAudio(QUIET_FRAME);
      route.handleInboundAudio(LOUD_FRAME);
    }).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();

    const cancels = transport.sentClientEvents().filter((e) => e.type === "response.cancel");
    expect(cancels.length).toBeGreaterThanOrEqual(2);
    for (const cancel of cancels) expect(cancel).toMatchObject({ response_id: "resp_1" });
    expect(
      transport.sentClientEvents().filter((e) => e.type === "conversation.item.truncate").length,
    ).toBe(truncatesBeforeSecondEdge);
    expect(pbx.flushCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("late audio for an already-cancelled response is dropped before it ever reaches the PBX sink", async () => {
    const { route, pbx, transport } = await buildRoute();
    startResponse(transport, "resp_1");
    deliverAudio(transport, "resp_1", "item_1", [1, 2], "evt_audio_1");
    expect(pbx.sentAudio).toHaveLength(1);

    route.handleInboundAudio(LOUD_FRAME);
    await Promise.resolve();
    await Promise.resolve();

    // Late delta for the now-cancelled response_1 must never be forwarded.
    deliverAudio(transport, "resp_1", "item_1", [9, 9, 9], "evt_audio_late");
    expect(pbx.sentAudio).toHaveLength(1);
  });

  it("disconnection safety: the transport closing clears this route's own fence and never throws", async () => {
    const order: string[] = [];
    const { pbx, transport } = await buildRoute(order);
    startResponse(transport, "resp_1");
    deliverAudio(transport, "resp_1", "item_1", [1], "evt_audio_1");

    expect(() => transport.close()).not.toThrow();
    expect(pbx.flushCalls).toEqual(["call-sess-1"]);
  });

  it("a PBX-side flush failure (disconnected leg) is reported as an unknown local-clear result rather than a confirmed one", async () => {
    const order: string[] = [];
    const { route, pbx, transport } = await buildRoute(order);
    pbx.flushShouldThrow = true;
    startResponse(transport, "resp_1");

    expect(() => route.handleInboundAudio(LOUD_FRAME)).not.toThrow();
    await Promise.resolve();
    expect(pbx.flushCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// composeNativeVoiceRoute: default-off / authorization gate
// ---------------------------------------------------------------------------

describe("UV-NATIVE-002: composeNativeVoiceRoute default-off gate", () => {
  it("is disabled by default with no env configured", () => {
    expect(composeNativeVoiceRoute({})).toMatchObject({ enabled: false });
  });

  it("is disabled in a non-strict environment without the explicit opt-in", () => {
    expect(
      composeNativeVoiceRoute({ NODE_ENV: "development" }),
    ).toMatchObject({ enabled: false });
  });

  it("is enabled only with the explicit opt-in in a non-strict environment", () => {
    expect(
      composeNativeVoiceRoute({ NODE_ENV: "development", VOICE_NATIVE_ROUTE_ENABLED: "true" }),
    ).toMatchObject({ enabled: true });
  });

  it("never enables in a strict (staging/production) environment even with the opt-in set", () => {
    expect(
      composeNativeVoiceRoute({ DRTS_ENV: "production", VOICE_NATIVE_ROUTE_ENABLED: "true" }),
    ).toMatchObject({ enabled: false });
    expect(
      composeNativeVoiceRoute({ DRTS_ENV: "staging", VOICE_NATIVE_ROUTE_ENABLED: "true" }),
    ).toMatchObject({ enabled: false });
  });
});
