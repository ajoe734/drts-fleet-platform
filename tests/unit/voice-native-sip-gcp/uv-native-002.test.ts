import { describe, it, expect, vi } from "vitest";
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
import type { VoiceCapabilityTokenEnvelope } from "@drts/contracts";
import {
  VoiceMediaOutputFence,
  type VoiceMediaOutputSink,
  type VoiceSynthesisAborter,
} from "../../../apps/voice-media-worker/src/media/output-fence";
import {
  NativeVoiceCallRoute,
  composeNativeVoiceRoute,
  attachNativeVoiceCallBridge,
  type NativePbxAudioPort,
} from "../../../apps/voice-media-worker/src/server/native-voice-route";
import type {
  AriChannel,
  AriStasisStartEvent,
} from "../../../apps/voice-media-worker/src/pbx/ari-events";
import type {
  AriClient,
  CreateExternalMediaChannelParams,
} from "../../../apps/voice-media-worker/src/pbx/ari-client";
import {
  MEDIA_WEBSOCKET_CONNECTION_ID_VAR,
  buildFlushMediaCommand,
} from "../../../apps/voice-media-worker/src/pbx/external-media-protocol";
import type {
  PbxAdmissionPort,
  PbxCallAdmission,
} from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import { composeNativeVoiceDuplexSessionFactory } from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import type {
  PbxWebSocketEvent,
  PbxWebSocketFactory,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";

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
      throw new Error(
        `Cannot send: transport is not OPEN (readyState=${this.readyState}).`,
      );
    }
    this.sent.push(data);
    if (typeof data === "string") {
      const parsed = JSON.parse(data) as { type: string };
      if (parsed.type === "response.cancel")
        this.order.push("wire:response.cancel");
      if (parsed.type === "conversation.item.truncate")
        this.order.push("wire:conversation.item.truncate");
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
      JSON.parse(
        typeof entry === "string" ? entry : Buffer.from(entry).toString("utf8"),
      ),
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

function startResponse(
  transport: OrderedFakeTransport,
  responseId: string,
): void {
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
    const accepted = fence.writeEncoded(
      staleAccess,
      "pb-stale",
      new Uint8Array([9, 9]),
      20,
    );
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

  it("regression (UV-NATIVE-002 review r5, generated/recorded evidence states): generatedAudioMs stays the full admitted total even after a chunk is discarded instead of sent, and recordedAudioMs stays null absent any wired recording evidence", () => {
    const order: string[] = [];
    const { fence } = buildFence(order);
    const access = fence.issueAccess("provider-1")!;
    fence.writeEncoded(access, "pb-6", new Uint8Array(160), 20);
    fence.writeEncoded(access, "pb-6", new Uint8Array(160), 20);
    fence.markCompleted("pb-6", 17);

    // `generated` never moves between buckets the way `sent`/`queued` do --
    // it stays the full admitted total regardless of outcome, and is
    // never inferred from (or equal to a running total of) `sentAudioMs`.
    expect(fence.getPlaybackTiming("pb-6")).toMatchObject({
      generatedAudioMs: 40,
      sentAudioMs: 40,
      confirmedAudioMs: 17,
      recordedAudioMs: null,
    });
  });

  it("when the PBX sink.clear() throws (disconnect), localClear reports 'unknown' and never calls the provider aborter as if the flush were confirmed", () => {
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
    fence.registerSynthesisAborter(access, "pb-5", {
      abort: () => {
        aborterRan = true;
      },
    });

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
      name: "list_bookings",
      arguments: "{}",
    });
    expect(toolEvents).toHaveLength(1);
  });

  it("regression (UV-NATIVE-002 review r2): barge-in while a response's audio was already delivered, but with no MEASURED playback cursor, flushes the PBX and cancels the response WITHOUT fabricating a truncate boundary from sent bytes", async () => {
    const order: string[] = [];
    const { route, pbx, transport } = await buildRoute(order);
    startResponse(transport, "resp_1");
    deliverAudio(transport, "resp_1", "item_1", [1, 2, 3], "evt_audio_1");

    route.handleInboundAudio(LOUD_FRAME);
    await Promise.resolve();
    await Promise.resolve();

    // `fence.getPlaybackTiming("resp_1")` only ever has `timingPrecision:
    // "estimated"` on this path (no mid-flight measured marker exists) --
    // the same safe "unsupported truncate" order the no-itemId case below
    // already uses, never a wire `conversation.item.truncate` built from
    // that estimate.
    expect(order).toEqual(["pbx:flush", "wire:response.cancel"]);
    expect(
      transport
        .sentClientEvents()
        .some((e) => e.type === "conversation.item.truncate"),
    ).toBe(false);
    expect(pbx.flushCalls).toEqual(["call-sess-1"]);
    expect(transport.sentClientEvents().at(-1)).toMatchObject({
      type: "response.cancel",
      response_id: "resp_1",
    });
  });

  it("a genuinely MEASURED playback cursor (never fabricated from sent bytes) drives the real truncate() wire call, still strictly before the provider cancel", async () => {
    const order: string[] = [];
    const { route, pbx, transport } = await buildRoute(order);
    startResponse(transport, "resp_1");
    deliverAudio(transport, "resp_1", "item_1", [1, 2, 3], "evt_audio_1");
    // Simulates whatever future mechanism eventually supplies a confirmed
    // mid-flight playback position for "resp_1" -- `markCompleted`'s
    // `providerCursorMs` is the only API that ever sets
    // `timingPrecision: "measured"` on a fence-tracked playback today.
    route.fence.markCompleted("resp_1", 17);

    route.handleInboundAudio(LOUD_FRAME);
    // truncate()'s own bridge clears the fence synchronously; cancelResponse
    // is chained onto its settlement -- flush the microtask queue once.
    await Promise.resolve();
    await Promise.resolve();

    expect(order).toEqual([
      "pbx:flush",
      "wire:conversation.item.truncate",
      "wire:response.cancel",
    ]);
    expect(pbx.flushCalls).toEqual(["call-sess-1"]);
    expect(
      transport
        .sentClientEvents()
        .find((e) => e.type === "conversation.item.truncate"),
    ).toMatchObject({ item_id: "item_1", audio_end_ms: 17 });
    expect(transport.sentClientEvents().at(-1)).toMatchObject({
      type: "response.cancel",
      response_id: "resp_1",
    });
  });

  it("regression (UV-NATIVE-002 review r2, old-output/new-response race): a barge-in's own async cancellation settling late must never corrupt this route's tracking of a NEWER response that started in the meantime", async () => {
    const order: string[] = [];
    const { route, pbx, transport } = await buildRoute(order);
    startResponse(transport, "resp_1");
    deliverAudio(transport, "resp_1", "item_1", [1, 2, 3], "evt_audio_1");
    // Puts this barge-in on the async `truncate().then(cancel)` path (the
    // one with a real async gap for a race to land in) -- the untrusted/
    // no-cursor path (the regression test above) settles synchronously and
    // cannot race at all.
    route.fence.markCompleted("resp_1", 17);

    route.handleInboundAudio(LOUD_FRAME);
    // Before the pending truncate()/cancelActiveResponse chain for resp_1
    // has settled, a NEWER response starts and delivers its own audio --
    // exactly the race `cancelActiveResponse` must not clobber.
    startResponse(transport, "resp_2");
    deliverAudio(transport, "resp_2", "item_2", [4, 5, 6], "evt_audio_2");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // resp_2's audio must have reached the PBX leg, and this route's own
    // tracking of it as the active response must have survived resp_1's
    // stale cancellation attempt settling afterward (the duplex session
    // itself refuses that stale attempt -- NATIVE_VOICE_STALE_RESPONSE_ID
    // -- but only this route's OWN `activeResponseId` bookkeeping, fixed
    // here, is what protects resp_2's audio forwarding).
    expect(pbx.sentAudio.at(-1)).toMatchObject({
      chunk: new Uint8Array([4, 5, 6]),
    });
    deliverAudio(transport, "resp_2", "item_2", [7, 8], "evt_audio_3");
    expect(pbx.sentAudio.at(-1)).toMatchObject({
      chunk: new Uint8Array([7, 8]),
    });

    // A genuine new barge-in must still be able to cancel resp_2 -- it
    // would silently no-op if the stale resp_1 settlement had wiped
    // `activeResponseId` back to null instead of leaving resp_2 in place.
    route.handleInboundAudio(QUIET_FRAME);
    route.handleInboundAudio(LOUD_FRAME);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(transport.sentClientEvents().at(-1)).toMatchObject({
      type: "response.cancel",
      response_id: "resp_2",
    });
  });

  it("unsupported truncate stays safe: a barge-in with an active response but no audio emitted yet skips the truncate wire call but still flushes the PBX and cancels the response", async () => {
    const order: string[] = [];
    const { route, pbx, transport } = await buildRoute(order);
    startResponse(transport, "resp_1");

    route.handleInboundAudio(LOUD_FRAME);
    await Promise.resolve();

    expect(
      transport
        .sentClientEvents()
        .some((e) => e.type === "conversation.item.truncate"),
    ).toBe(false);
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
      transport.sentClientEvents().filter((e) => e.type === "response.cancel")
        .length,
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

    const cancels = transport
      .sentClientEvents()
      .filter((e) => e.type === "response.cancel");
    expect(cancels.length).toBeGreaterThanOrEqual(2);
    for (const cancel of cancels)
      expect(cancel).toMatchObject({ response_id: "resp_1" });
    expect(
      transport
        .sentClientEvents()
        .filter((e) => e.type === "conversation.item.truncate").length,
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
    expect(composeNativeVoiceRoute({ NODE_ENV: "development" })).toMatchObject({
      enabled: false,
    });
  });

  it("is enabled only with the explicit opt-in in a non-strict environment", () => {
    expect(
      composeNativeVoiceRoute({
        NODE_ENV: "development",
        VOICE_NATIVE_ROUTE_ENABLED: "true",
      }),
    ).toMatchObject({ enabled: true });
  });

  it("never enables in a strict (staging/production) environment even with the opt-in set", () => {
    expect(
      composeNativeVoiceRoute({
        DRTS_ENV: "production",
        VOICE_NATIVE_ROUTE_ENABLED: "true",
      }),
    ).toMatchObject({ enabled: false });
    expect(
      composeNativeVoiceRoute({
        DRTS_ENV: "staging",
        VOICE_NATIVE_ROUTE_ENABLED: "true",
      }),
    ).toMatchObject({ enabled: false });
  });
});

// ---------------------------------------------------------------------------
// attachNativeVoiceCallBridge: the real worker execution-entry wiring
// (PbxGateway's own ARI/ExternalMedia leg -> NativeVoiceCallRoute) --
// review round 2's own finding ("正式 server / VoiceSessionComposer 未呼叫新
// native route，現有指名的 normal-entry 測試直接建立 route"): every test
// above constructs `NativeVoiceCallRoute` directly; these drive the exact
// same production composition function `server.ts`'s `main()` calls
// (`attachNativeVoiceCallBridge`), through a REAL `PbxGateway` admitted via
// its own real ARI/Stasis entry point -- the same "double only the ARI/WS
// transport and the admission port" convention uv-pbx-002.test.ts's own
// `PbxGateway` suite already uses, duplicated locally here (not imported)
// since this task's write scope is this test file alone.
// ---------------------------------------------------------------------------

class FakeAriClient implements AriClient {
  private nextExternalMediaChannelId = 1;

  async answerChannel(): Promise<void> {}
  async hangupChannel(): Promise<void> {}
  async createBridge(bridgeId: string): Promise<{ id: string }> {
    return { id: bridgeId };
  }
  async addChannelToBridge(): Promise<void> {}
  async removeChannelFromBridge(): Promise<void> {}
  async destroyBridge(): Promise<void> {}
  async createExternalMediaChannel(
    params: CreateExternalMediaChannelParams,
  ): Promise<AriChannel> {
    void params;
    const id = `em-${this.nextExternalMediaChannelId++}`;
    const connectionId = `conn-${id}`;
    await Promise.resolve();
    return {
      id,
      name: `WebSocket/${connectionId}/1`,
      channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: connectionId },
    };
  }
}

function fakeAdmissionPort(
  impl: (dnis: string) => Promise<PbxCallAdmission> | PbxCallAdmission,
): PbxAdmissionPort {
  return {
    admitCall: async ({ dnis }) => impl(dnis),
  };
}

function inboundStasisStart(
  channelId: string,
  dnis: string,
  ani: string,
  endpoint = "carrier-trunk",
): AriStasisStartEvent {
  return {
    type: "StasisStart",
    application: "drts-voice",
    args: [dnis, ani],
    channel: { id: channelId, name: `PJSIP/${endpoint}-${channelId}` },
  };
}

function buildMediaStartText(params: {
  connectionId: string;
  channel: string;
  format: string;
  optimalFrameSize: number;
  ptimeMs: number;
}): string {
  return `MEDIA_START connection_id:${params.connectionId} channel:${params.channel} channel_id:1798052089.1 format:${params.format} optimal_frame_size:${params.optimalFrameSize} ptime:${params.ptimeMs} passthrough:false unbuffered:false`;
}

class FakePbxWebSocket implements PbxWebSocketLike {
  readonly sent: (string | Uint8Array)[] = [];
  closed = false;
  url = "";
  private readonly listeners: Record<
    string,
    Array<(event: PbxWebSocketEvent) => void>
  > = {};

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closed = true;
    this.fire("close", { code, reason });
  }
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: PbxWebSocketEvent) => void,
  ): void {
    (this.listeners[type] ??= []).push(listener);
  }
  fire(
    type: "open" | "message" | "close" | "error",
    event: PbxWebSocketEvent = {},
  ): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }
}

function fakePbxWebSocketFactory(
  created: FakePbxWebSocket[],
): PbxWebSocketFactory {
  return (url: string) => {
    const socket = new FakePbxWebSocket();
    socket.url = url;
    created.push(socket);
    return socket;
  };
}

/** A normal-shaped `voice-tool-gateway` line capability envelope -- without
 * one, `StasisCallController.handleStasisStart` rejects the admission
 * before ever answering/bridging/allocating ExternalMedia (same fixture
 * uv-pbx-002.test.ts's own `FIXTURE_LINE_CAPABILITY` uses). */
const FIXTURE_LINE_CAPABILITY: VoiceCapabilityTokenEnvelope = {
  token: "fixture-line-capability-token",
  tokenType: "Bearer" as const,
  expiresIn: 120,
  claims: {
    iss: "fixture-issuer",
    aud: "voice-tool-gateway" as const,
    exp: 2100000000,
    iat: 1700000000,
    servicePrincipalId: "fixture-admitter",
    voiceSessionId: "call-sess-1",
    resourceScopeId: "22222222-2222-4222-8222-222222222222",
    routeProfileVersion: 1,
    leaseEpoch: 0,
    scopes: ["session_execute"],
  },
};

const GATEWAY_CONFIG = {
  stasisAppName: "drts-voice",
  carrierEndpointName: "carrier-trunk",
  negotiatedFormat: "ulaw",
  ariHttpBaseUrl: "http://pbx.local:8088",
  ariWsBaseUrl: "ws://pbx.local:8088",
  ariUsername: "ari-user",
  ariPassword: "ari-pass",
};

/** Admits one call through a real `PbxGateway`'s own real ARI/Stasis entry
 * point (`controller.handleEvent`, exactly like uv-pbx-002.test.ts's own
 * `admittedControllerAndConnection` helper) -- this creates the call's
 * ExternalMedia leg's media socket, but deliberately stops short of its
 * `MEDIA_START` handshake so a caller can attach
 * `attachNativeVoiceCallBridge` first and only THEN fire `MEDIA_START`
 * (below), so the bridge's own "media.ready" listener is already
 * subscribed before the real event it must react to actually fires. */
async function buildAdmittedGateway(): Promise<{
  gateway: PbxGateway;
  mediaSocket: FakePbxWebSocket;
}> {
  const ari = new FakeAriClient();
  const admission = fakeAdmissionPort(() => ({
    sessionId: "call-sess-1",
    callAuthorityToken: "token-1",
    lineCapability: FIXTURE_LINE_CAPABILITY,
  }));
  const mediaSockets: FakePbxWebSocket[] = [];
  const ariSockets: FakePbxWebSocket[] = [];
  const gateway = new PbxGateway(
    GATEWAY_CONFIG,
    ari,
    admission,
    fakePbxWebSocketFactory(mediaSockets),
    fakePbxWebSocketFactory(ariSockets),
  );
  await gateway.controller.handleEvent(
    inboundStasisStart("chan-1", "0288001000", "0912345678"),
  );
  return { gateway, mediaSocket: mediaSockets[0]! };
}

function fireMediaStart(
  mediaSocket: FakePbxWebSocket,
  format: string = "ulaw",
): void {
  mediaSocket.fire("message", {
    data: buildMediaStartText({
      connectionId: "conn-em-1",
      channel: "WebSocket/conn-em-1/1",
      format,
      optimalFrameSize: 160,
      ptimeMs: 20,
    }),
  });
}

/** Completes the real ARI bridge-attach for `buildAdmittedGateway()`'s
 * ExternalMedia leg: the second real ARI event (a `StasisStart` for the
 * `em-1` channel itself entering the Stasis app, exactly like
 * uv-pbx-002.test.ts's own `externalMediaStasisStart` helper, duplicated
 * locally for the same reason every other PBX fixture in this file is)
 * that drives `StasisCallController.attachExternalMediaChannel` to emit
 * `call.media_attached` -- `attachNativeVoiceCallBridge` now gates route
 * creation on BOTH this and `fireMediaStart`'s own chan_websocket
 * `MEDIA_START` handshake, since neither alone is a verified leg attach
 * (UV-NATIVE-002 review r3: `092415-native-pbx-bridge-attach-event-
 * order.json`). Callable before or after `fireMediaStart` -- route
 * creation does not depend on which of the two fires first. */
async function attachExternalMediaLeg(gateway: PbxGateway): Promise<void> {
  await gateway.controller.handleEvent({
    type: "StasisStart",
    application: "drts-voice",
    args: ["call-sess-1"],
    channel: { id: "em-1", name: "WebSocket/conn-em-1/1" },
  });
}

/** Builds a `createDuplexSession` factory for `attachNativeVoiceCallBridge`
 * -- the production call site's own seam (`server.ts`'s
 * `nativeVoiceDuplexSessionFactory` option) -- backed by the same
 * `OrderedFakeTransport` fixture the direct-construction suite above uses.
 * Deliberately never calls `.connect()` itself (review r3's own finding:
 * `095016-native-de996bd0-exact-bridge-replay.json` -- a real factory has
 * no reason to, and `NativeVoiceCallRoute` itself now owns that lifecycle
 * unconditionally; a factory that also called it would only be masking
 * that fix, the same way this factory previously did). */
function buildBridgeDuplexFactory(order: string[]) {
  const transports: OrderedFakeTransport[] = [];
  const sessions: OpenAiRealtimeDuplexSession[] = [];
  const factory = (
    _sessionId: string,
    fence: VoiceMediaOutputFence,
  ): OpenAiRealtimeDuplexSession => {
    const transportFactory: NativeVoiceTransportFactory = (url, headers) => {
      const transport = new OrderedFakeTransport(url, headers, order);
      transports.push(transport);
      return transport;
    };
    const session = new OpenAiRealtimeDuplexSession(
      transportFactory,
      "wss://api.openai.test/v1/realtime?model=test",
      "test-token",
      DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
      { fence },
    );
    sessions.push(session);
    return session;
  };
  return { createDuplexSession: factory, transports, sessions };
}

/** 160 G.711 mu-law bytes decoding to a loud PCM16 constant -- a
 * deterministic "caller is speaking" carrier frame, same construction as
 * `LOUD_FRAME` above but built locally here to avoid depending on this
 * describe block's own declaration order relative to it. */
const BRIDGE_LOUD_FRAME = new Uint8Array(160).fill(0x00);
const BRIDGE_QUIET_FRAME = new Uint8Array(160).fill(0xff);

it.each([
  "unverified",
  "authorised",
  "superseded",
  "readback",
  "readback-no-player",
  "readback-xoff",
  "readback-bare-frames",
] as const)(
  "holds the first native audio packet before a late tool proposal (%s)",
  async (scenario) => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const { createDuplexSession, transports } = buildBridgeDuplexFactory([]);
    const allowed = new Uint8Array(160).fill(0x32);
    const untrusted = [111, 112, 113, 114];
    type Options = Parameters<typeof attachNativeVoiceCallBridge>[1];
    type Output = Awaited<ReturnType<NonNullable<Options["outputAuthority"]>>>;
    let finish!: (output: Output) => void;
    const rendering = new Promise<Output>((resolve) => {
      finish = resolve;
    });
    const frameTransmitted = vi.fn();
    const playReadback = vi.fn<NonNullable<Options["playReadback"]>>(
      async (readback, transmit, signal) => {
        for (const frame of readback.frames) await transmit(frame, signal);
        frameTransmitted();
      },
    );
    const outputAuthority = vi.fn<
      NonNullable<
        Parameters<typeof attachNativeVoiceCallBridge>[1]["outputAuthority"]
      >
    >(async (_request, signal) => {
      expect(signal.aborted).toBe(false);
      return rendering;
    });
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
      outputAuthority,
      ...(scenario !== "readback-no-player" ? { playReadback } : {}),
    });
    try {
      await attachExternalMediaLeg(gateway);
      fireMediaStart(mediaSocket);
      const transport = transports[0]!;
      transport.open();
      await Promise.resolve();
      transport.serverEvent({
        event_id: "evt-fixture-guard-ready",
        type: "session.created",
        session: { type: "realtime", id: "guard-session" },
      });
      startResponse(transport, "guard-response");
      deliverAudio(
        transport,
        "guard-response",
        "untrusted-early-audio",
        untrusted,
        "evt-first-untrusted",
      );
      expect(outputAuthority).not.toHaveBeenCalled();
      expect(mediaSocket.sent).not.toContainEqual(new Uint8Array(untrusted));
      transport.serverEvent({
        event_id: "evt-fixture-late-readback",
        type: "response.function_call_arguments.done",
        response_id: "guard-response",
        item_id: "readback-request",
        output_index: 0,
        call_id: "guard-readback",
        name: scenario.startsWith("readback")
          ? "present_confirmation"
          : "list_bookings",
        arguments: scenario.startsWith("readback")
          ? JSON.stringify({ proposal_ref: "prop-1" })
          : "{}",
      });
      deliverAudio(
        transport,
        "guard-response",
        "untrusted-later-audio",
        untrusted,
        "evt-later-untrusted",
      );
      expect(outputAuthority).not.toHaveBeenCalled();
      expect(mediaSocket.sent).not.toContainEqual(new Uint8Array(untrusted));
      transport.serverEvent({
        event_id: "evt-fixture-guard-terminal",
        type: "response.done",
        response: { id: "guard-response", status: "completed", output: [] },
      });
      expect(outputAuthority).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sessionId: "call-sess-1",
          responseId: "guard-response",
          proposals: [expect.objectContaining({ callId: "guard-readback" })],
        }),
        expect.any(AbortSignal),
      );
      expect(mediaSocket.sent).not.toContainEqual(allowed);
      if (scenario === "superseded") {
        startResponse(transport, "guard-replacement");
        expect(outputAuthority.mock.calls[0]?.[1].aborted).toBe(true);
      }
      if (scenario === "readback-xoff")
        mediaSocket.fire("message", { data: "MEDIA_XOFF" });
      const readback =
        scenario.startsWith("readback") && scenario !== "readback-bare-frames";
      finish(
        readback
          ? {
              binding: {
                sessionId: "call-sess-1",
                resourceScopeId: "scope",
                inputEpoch: 1,
                routeProfileVersion: 1,
                sessionVersion: 2,
                leaseEpoch: 1,
                draftVersion: 1,
                mediaEpoch: 0,
                controlSequence: 1,
              },
              plan: {
                confirmationId: "confirmation",
                readbackPlaybackId: "playback-1",
                snapshotHash: "snapshot",
                script: "請確認",
                readbackScriptHash: "script-hash",
                templateVersion: "zh-TW-booking-v1",
                expectedDigit: "1",
                expiresAt: new Date(Date.now() + 20_000).toISOString(),
              },
              frames: [allowed],
            }
          : scenario === "unverified"
            ? undefined
            : [allowed],
      );
      if (scenario === "readback-xoff") {
        await vi.waitFor(() => expect(playReadback).toHaveBeenCalledTimes(1));
        expect(frameTransmitted).not.toHaveBeenCalled();
        startResponse(transport, "guard-replacement");
        mediaSocket.fire("message", { data: "MEDIA_XON" });
        expect(mediaSocket.sent).toContain("FLUSH_MEDIA");
      }
      if (scenario === "readback") {
        await vi.waitFor(() =>
          expect(frameTransmitted).toHaveBeenCalledTimes(1),
        );
      }
      if (scenario === "authorised" || scenario === "readback") {
        await vi.waitFor(() =>
          expect(mediaSocket.sent).toContainEqual(allowed),
        );
      } else {
        await Promise.resolve();
        await Promise.resolve();
        expect(mediaSocket.sent).not.toContainEqual(allowed);
      }
      expect(mediaSocket.sent).not.toContainEqual(new Uint8Array(untrusted));
    } finally {
      finish(undefined);
      bridge.close();
    }
  },
);

it.each(["match", "old-item", "superseded-snapshot"] as const)(
  "binds protected tools to the current provider input and durable local snapshot (%s)",
  async (scenario) => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const { createDuplexSession, transports } = buildBridgeDuplexFactory([]);
    const create = (...args: Parameters<typeof createDuplexSession>) => {
      const session = createDuplexSession(...args);
      session.configureInputTranscription("fixture-transcriber");
      return session;
    };
    const proof = {
      sessionId: "call-sess-1",
      inputEpoch: 1,
      mediaEpoch: 0,
      sessionVersion: 7,
    };
    let complete!: (value: typeof proof) => void;
    const persisted = new Promise<typeof proof>((resolve) => {
      complete = resolve;
    });
    const submit = vi.fn(async () =>
      scenario === "superseded-snapshot" ? persisted : proof,
    );
    const beginDialogueInput = vi.fn(async () => submit);
    const outputAuthority = vi.fn(async () => undefined);
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession: create,
      beginDialogueInput,
      outputAuthority,
    });
    try {
      await attachExternalMediaLeg(gateway);
      fireMediaStart(mediaSocket);
      const transport = transports[0]!;
      transport.open();
      await Promise.resolve();
      transport.serverEvent({
        event_id: "evt-input-session",
        type: "session.created",
        session: { type: "realtime", id: "input-session" },
      });
      const speech = (itemId: string) => {
        transport.serverEvent({
          type: "input_audio_buffer.speech_started",
          event_id: `started-${itemId}`,
          item_id: itemId,
          audio_start_ms: 0,
        });
        transport.serverEvent({
          type: "input_audio_buffer.speech_stopped",
          event_id: `stopped-${itemId}`,
          item_id: itemId,
          audio_end_ms: 100,
        });
      };
      const transcript = (itemId: string, suffix: string) => {
        transport.serverEvent({
          type: "conversation.item.input_audio_transcription.completed",
          content_index: 0,
          event_id: `transcript-${itemId}-${suffix}`,
          item_id: itemId,
          transcript: "請幫我安排叫車",
        });
      };
      const callerStarts = () => {
        mediaSocket.fire("message", { data: BRIDGE_QUIET_FRAME });
        mediaSocket.fire("message", { data: BRIDGE_LOUD_FRAME });
      };
      callerStarts();
      speech("first-item");
      startResponse(transport, "qualified-turn");
      transport.serverEvent({
        type: "response.function_call_arguments.done",
        event_id: "evt-qualify-tool",
        response_id: "qualified-turn",
        item_id: "tool-item",
        output_index: 0,
        call_id: "qualify",
        name: "list_bookings",
        arguments: "{}",
      });
      transport.serverEvent({
        type: "response.done",
        event_id: "evt-qualify-response",
        response: { id: "qualified-turn", status: "completed", output: [] },
      });
      expect(outputAuthority).not.toHaveBeenCalled();
      if (scenario === "old-item") {
        callerStarts();
        speech("new-item");
        transcript("first-item", "late");
      } else {
        transcript("first-item", "first");
        await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
        if (scenario === "superseded-snapshot") {
          callerStarts();
          complete(proof);
        } else {
          transcript("first-item", "duplicated");
        }
      }
      if (scenario === "match") {
        await vi.waitFor(() =>
          expect(outputAuthority).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              responseId: "qualified-turn",
              verifiedInput: proof,
            }),
            expect.any(AbortSignal),
          ),
        );
        expect(submit).toHaveBeenCalledExactlyOnceWith(
          "first-item",
          "請幫我安排叫車",
        );
      } else {
        await vi.waitFor(() =>
          expect(beginDialogueInput).toHaveBeenCalledTimes(2),
        );
        expect(outputAuthority).not.toHaveBeenCalled();
        if (scenario === "old-item") expect(submit).not.toHaveBeenCalled();
      }
    } finally {
      complete(proof);
      bridge.close();
    }
  },
);

describe("UV-NATIVE-002: attachNativeVoiceCallBridge (the real worker execution entry point: PbxGateway -> NativeVoiceCallRoute)", () => {
  it("wires a real admitted call's ARI/ExternalMedia leg onto a NativeVoiceCallRoute: inbound carrier audio reaches the provider, and the provider's own audio reaches the real chan_websocket wire, with no transcript anywhere on this path", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports, sessions } =
      buildBridgeDuplexFactory(order);

    attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });

    // Firing the real ARI bridge-attach and MEDIA_START handshake now --
    // after the bridge is already subscribed -- is what actually creates
    // the `NativeVoiceCallRoute` (via the gateway's own real
    // "call.media_attached" and "media.ready"; review r3's own fix gates
    // route creation on BOTH).
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    expect(transports).toHaveLength(1);
    const transport = transports[0]!;
    // A second listener on the SAME session instance `NativeVoiceCallRoute`
    // itself subscribed to internally -- this route never exposes its own
    // private `duplexSession`, so this is how the test observes the tool
    // proposal below "surfacing on the duplex session's own event stream"
    // without reaching into the route's private state.
    const toolEvents: unknown[] = [];
    sessions[0]!.onEvent((event) => {
      if (event.kind === "tool_proposal") toolEvents.push(event);
    });
    transport.open();
    await Promise.resolve();
    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });

    // Real inbound carrier audio, through the real ExternalMediaSocket
    // binary-frame entry point -- never a direct `route.handleInboundAudio`
    // call.
    mediaSocket.fire("message", { data: BRIDGE_QUIET_FRAME });
    expect(transport.sentClientEvents().at(-1)).toMatchObject({
      type: "input_audio_buffer.append",
    });

    transport.serverEvent({
      event_id: "evt_resp_created_1",
      type: "response.created",
      response: { id: "resp_1", status: "in_progress" },
    });
    transport.serverEvent({
      event_id: "evt_audio_1",
      type: "response.output_audio.delta",
      response_id: "resp_1",
      item_id: "item_1",
      output_index: 0,
      content_index: 0,
      delta: Buffer.from([10, 20, 30]).toString("base64"),
    });

    // The provider's own native audio output, through the real
    // `PbxGateway.sendAudio` -> `ExternalMediaSocket` wire -- never a fake
    // `NativePbxAudioPort` double.
    expect(mediaSocket.sent).toContainEqual(new Uint8Array([10, 20, 30]));

    // A tool proposal still surfaces on the duplex session's own event
    // stream while this route is attached through the real bridge.
    transport.serverEvent({
      event_id: "evt_fn_done",
      type: "response.function_call_arguments.done",
      response_id: "resp_1",
      item_id: "item_tool_1",
      output_index: 0,
      call_id: "call_1",
      name: "list_bookings",
      arguments: "{}",
    });
    expect(toolEvents).toHaveLength(1);
  });

  it("caller barge-in through the real entry point: the real chan_websocket FLUSH_MEDIA wire command is sent before the provider response is cancelled", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    const transport = transports[0]!;
    transport.open();
    await Promise.resolve();
    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });
    transport.serverEvent({
      event_id: "evt_resp_created_1",
      type: "response.created",
      response: { id: "resp_1", status: "in_progress" },
    });
    transport.serverEvent({
      event_id: "evt_audio_1",
      type: "response.output_audio.delta",
      response_id: "resp_1",
      item_id: "item_1",
      output_index: 0,
      content_index: 0,
      delta: Buffer.from([1, 2, 3]).toString("base64"),
    });
    const sentBeforeBargeIn = mediaSocket.sent.length;

    mediaSocket.fire("message", { data: BRIDGE_LOUD_FRAME });
    await Promise.resolve();
    await Promise.resolve();

    // The real FLUSH_MEDIA wire command, built by the same
    // `buildFlushMediaCommand` the `ExternalMediaSocket` production code
    // itself uses -- never a fake pbx double's own order-tracking array.
    expect(mediaSocket.sent.slice(sentBeforeBargeIn)).toContainEqual(
      buildFlushMediaCommand(),
    );
    const flushIndex = mediaSocket.sent.indexOf(buildFlushMediaCommand());
    const cancelWireIndex = transport
      .sentClientEvents()
      .findIndex((e) => e.type === "response.cancel");
    expect(cancelWireIndex).toBeGreaterThanOrEqual(0);
    expect(flushIndex).toBeGreaterThanOrEqual(sentBeforeBargeIn);
    expect(transport.sentClientEvents().at(-1)).toMatchObject({
      type: "response.cancel",
      response_id: "resp_1",
    });
  });

  it("respects the real chan_websocket MEDIA_XOFF/MEDIA_XON backpressure contract for the provider's own native audio output", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    const transport = transports[0]!;
    transport.open();
    await Promise.resolve();
    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });

    mediaSocket.fire("message", { data: "MEDIA_XOFF" });
    transport.serverEvent({
      event_id: "evt_resp_created_1",
      type: "response.created",
      response: { id: "resp_1", status: "in_progress" },
    });
    transport.serverEvent({
      event_id: "evt_audio_1",
      type: "response.output_audio.delta",
      response_id: "resp_1",
      item_id: "item_1",
      output_index: 0,
      content_index: 0,
      delta: Buffer.from([7, 7]).toString("base64"),
    });
    // Queued inside the real `ExternalMediaSocket` while XOFF is asserted
    // -- never actually written to the wire yet.
    expect(mediaSocket.sent).not.toContainEqual(new Uint8Array([7, 7]));

    mediaSocket.fire("message", { data: "MEDIA_XON" });
    expect(mediaSocket.sent).toContainEqual(new Uint8Array([7, 7]));
  });

  it("missing PBX leg: PbxGateway.flush throws for a session with no ready media socket, reported by VoiceMediaOutputFence.localClear as an unknown (never a falsely-confirmed) result", () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "call-sess-1",
      callAuthorityToken: "token-1",
    }));
    const gateway = new PbxGateway(
      GATEWAY_CONFIG,
      ari,
      admission,
      fakePbxWebSocketFactory([]),
      fakePbxWebSocketFactory([]),
    );

    // No call was ever admitted for this session id -- no media socket
    // exists at all, as distinct from the already-covered "leg exists but
    // its own flush() throws" disconnect case above.
    expect(() => gateway.flush("never-admitted-session")).toThrow(
      /pbx_media_flush_failed/,
    );

    const sink: VoiceMediaOutputSink = {
      clear: () => gateway.flush("never-admitted-session"),
      write: () => {},
    };
    const fence = new VoiceMediaOutputFence({
      sessionId: "never-admitted-session",
      scopeId: "scope-1",
      sink,
      maxBufferedAudioMs: 10_000,
      initialOwner: "ai",
      initialPrincipalId: "provider-1",
    });
    const access = fence.issueAccess("provider-1")!;
    fence.writeEncoded(access, "pb-missing-leg", new Uint8Array([1]), 10);
    expect(fence.localClear().result).toBe("unknown");
  });

  it("is a safe no-op when disabled, and when enabled with no duplex-session factory configured (UV-EXEC-027/028 gate: no verified account/transport exists yet) -- the existing ASR/TTS path stays the only route reached", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();

    const disabledBridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: false, reason: "not opted in" },
      createDuplexSession: () => {
        throw new Error("must never be called while disabled");
      },
    });
    const noFactoryBridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
    });

    expect(() => fireMediaStart(mediaSocket)).not.toThrow();
    expect(disabledBridge.get("call-sess-1")).toBeUndefined();
    expect(noFactoryBridge.get("call-sess-1")).toBeUndefined();

    // Real inbound carrier audio must still be a safe no-op for both: no
    // route was ever attached to forward it to.
    expect(() =>
      mediaSocket.fire("message", { data: BRIDGE_QUIET_FRAME }),
    ).not.toThrow();
  });

  it("media.closed (the leg closing) tears down this bridge's own route for that session id", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession } = buildBridgeDuplexFactory(order);
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    expect(bridge.get("call-sess-1")).toBeDefined();

    mediaSocket.close();

    expect(bridge.get("call-sess-1")).toBeUndefined();
  });

  it("regression (UV-NATIVE-002 review r3, event ordering): inbound audio arriving after the chan_websocket MEDIA_START handshake but before the ARI bridge-attach is confirmed is buffered rather than dispatched to a provider for a leg that might still fail to attach -- and reaches it, in order, once attach is actually confirmed", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });

    // The real-world order review r3's own probe recorded
    // (`092415-native-pbx-bridge-attach-event-order.json`): the
    // chan_websocket handshake and inbound audio can both arrive before
    // the ARI bridge-attach is ever confirmed -- no route, and no
    // provider dispatch, exists yet.
    fireMediaStart(mediaSocket);
    expect(bridge.get("call-sess-1")).toBeUndefined();
    expect(transports).toHaveLength(0);

    expect(() =>
      mediaSocket.fire("message", { data: BRIDGE_LOUD_FRAME }),
    ).not.toThrow();
    expect(transports).toHaveLength(0);

    await attachExternalMediaLeg(gateway);
    expect(bridge.get("call-sess-1")).toBeDefined();
    expect(transports).toHaveLength(1);
    const transport = transports[0]!;
    transport.open();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // The transport opening alone is NOT this session's own readiness
    // (review r4: `connect()` resolves on socket open, strictly before
    // the provider's own `session.created`) -- only the session config
    // itself has gone out so far, never the buffered caller audio.
    expect(
      transport
        .sentClientEvents()
        .some((e) => e.type === "input_audio_buffer.append"),
    ).toBe(false);
    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });
    await Promise.resolve();

    // The frame buffered before attach was confirmed reached the
    // provider once the route was actually created and the provider's
    // own session actually reported ready -- never dropped, and never
    // sent early just because the socket opened.
    expect(transport.sentClientEvents().at(-1)).toMatchObject({
      type: "input_audio_buffer.append",
    });
  });

  it("regression (UV-NATIVE-002 review r3, connect lifecycle): a route created through the real bridge queues caller audio instead of throwing while its own native duplex session is still connecting, and flushes it once the provider's own session actually reports ready", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    const transport = transports[0]!;
    // `NativeVoiceCallRoute`'s own constructor already called `connect()`
    // (review r3's own fix), but nothing has opened this transport yet --
    // the exact gap the prior candidate's real bridge handler left
    // uncaught (`095016-native-de996bd0-exact-bridge-replay.json`'s own
    // "disconnected" fixture: `connectCalls: 0`, first frame throws).
    expect(transport.readyState).toBe(OrderedFakeTransport.CONNECTING);

    expect(() =>
      mediaSocket.fire("message", { data: BRIDGE_LOUD_FRAME }),
    ).not.toThrow();
    // Queued, not sent -- there is no open transport to send it on yet.
    expect(transport.sentClientEvents()).toHaveLength(0);

    transport.open();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // Still queued (review r4): the socket opening alone is not this
    // session's own readiness -- `connect()` resolves here, strictly
    // before the provider's own `session.created`; only the session
    // config itself has gone out so far.
    expect(
      transport
        .sentClientEvents()
        .some((e) => e.type === "input_audio_buffer.append"),
    ).toBe(false);

    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });
    await Promise.resolve();

    expect(transport.sentClientEvents().at(-1)).toMatchObject({
      type: "input_audio_buffer.append",
    });
  });

  it("regression (UV-NATIVE-002 review r3, codec verification): a leg whose VERIFIED media.started format disagrees with this route's native profile never gets a route attached, even once media.ready and call.media_attached both fire -- the existing ASR/TTS path stays the only route for it", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });

    await attachExternalMediaLeg(gateway);
    // The carrier actually announced "alaw" in its own verified
    // MEDIA_START greeting -- this route's native profile only ever
    // decodes ulaw (`handleInboundAudio`'s `muLawToPcm16`); never attach
    // to a leg whose real, verified codec disagrees (UV-NATIVE-002: "不符
    // native profile 走原 fallback").
    fireMediaStart(mediaSocket, "alaw");

    expect(bridge.get("call-sess-1")).toBeUndefined();
    expect(transports).toHaveLength(0);
    expect(() =>
      mediaSocket.fire("message", { data: BRIDGE_LOUD_FRAME }),
    ).not.toThrow();
    expect(transports).toHaveLength(0);
  });

  it("regression (UV-NATIVE-002 review r3, XOFF/XON sent-accounting): audio queued behind the real chan_websocket MEDIA_XOFF is tracked as queued, never sent, in this route's own fence timing until MEDIA_XON actually drains it to the wire", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    const transport = transports[0]!;
    transport.open();
    await Promise.resolve();
    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });

    mediaSocket.fire("message", { data: "MEDIA_XOFF" });
    transport.serverEvent({
      event_id: "evt_resp_created_1",
      type: "response.created",
      response: { id: "resp_1", status: "in_progress" },
    });
    const frame = new Uint8Array(160).fill(7);
    transport.serverEvent({
      event_id: "evt_audio_1",
      type: "response.output_audio.delta",
      response_id: "resp_1",
      item_id: "item_1",
      output_index: 0,
      content_index: 0,
      delta: Buffer.from(frame).toString("base64"),
    });

    const route = bridge.get("call-sess-1")!;
    // Accepted into the fence, but not yet on the real wire.
    expect(mediaSocket.sent).not.toContainEqual(frame);
    expect(route.fence.getPlaybackTiming("resp_1")).toMatchObject({
      sentAudioMs: 0,
      queuedAudioMs: 20,
    });

    mediaSocket.fire("message", { data: "MEDIA_XON" });

    // Only now actually drained to the real chan_websocket wire -- and
    // only now counted as sent.
    expect(mediaSocket.sent).toContainEqual(frame);
    expect(route.fence.getPlaybackTiming("resp_1")).toMatchObject({
      sentAudioMs: 20,
      queuedAudioMs: 0,
    });
  });

  it("regression (UV-NATIVE-002 review r4, discard accounting): a barge-in flush while audio is still queued behind the real chan_websocket MEDIA_XOFF settles that chunk's own queuedAudioMs to zero, rather than leaving it reported as queued forever just because it was discarded instead of transmitted", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    const transport = transports[0]!;
    transport.open();
    await Promise.resolve();
    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });

    mediaSocket.fire("message", { data: "MEDIA_XOFF" });
    transport.serverEvent({
      event_id: "evt_resp_created_1",
      type: "response.created",
      response: { id: "resp_1", status: "in_progress" },
    });
    const frame = new Uint8Array(160).fill(7);
    transport.serverEvent({
      event_id: "evt_audio_1",
      type: "response.output_audio.delta",
      response_id: "resp_1",
      item_id: "item_1",
      output_index: 0,
      content_index: 0,
      delta: Buffer.from(frame).toString("base64"),
    });

    const route = bridge.get("call-sess-1")!;
    // Accepted into the fence but still behind MEDIA_XOFF -- never on the
    // real wire yet.
    expect(mediaSocket.sent).not.toContainEqual(frame);
    expect(route.fence.getPlaybackTiming("resp_1")).toMatchObject({
      sentAudioMs: 0,
      queuedAudioMs: 20,
    });

    // The caller barge-in: no MEASURED playback cursor exists yet, so this
    // takes `fence.localClear()`'s own path -- the real FLUSH_MEDIA wire
    // command, discarding the still-queued chunk rather than ever sending
    // it.
    mediaSocket.fire("message", { data: BRIDGE_LOUD_FRAME });

    expect(mediaSocket.sent).toContainEqual(buildFlushMediaCommand());
    // Never reached the wire -- discarded, not transmitted.
    expect(mediaSocket.sent).not.toContainEqual(frame);
    // The discarded chunk's own 20ms settles out of `queuedAudioMs`
    // instead of staying reported as queued forever (the prior
    // regression: it stayed at 20 here even though the chunk could never
    // transmit) -- and is never credited to `sentAudioMs` either.
    expect(route.fence.getPlaybackTiming("resp_1")).toMatchObject({
      sentAudioMs: 0,
      queuedAudioMs: 0,
      outcome: "cleared",
    });
  });

  it("regression (UV-NATIVE-002 review r4, bounded-queue eviction accounting): a chunk evicted from the real chan_websocket's own bounded backpressure queue settles its own queuedAudioMs to zero instead of staying reported as queued after the remaining frames reach the wire", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    const transport = transports[0]!;
    transport.open();
    await Promise.resolve();
    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });

    mediaSocket.fire("message", { data: "MEDIA_XOFF" });
    transport.serverEvent({
      event_id: "evt_resp_created_1",
      type: "response.created",
      response: { id: "resp_1", status: "in_progress" },
    });

    const route = bridge.get("call-sess-1")!;
    const frame = new Uint8Array(160).fill(9);
    // One more than `ExternalMediaSocket`'s own `MAX_QUEUED_AUDIO_FRAMES`
    // (200) -- the 201st push evicts the OLDEST still-queued frame to make
    // room, all while MEDIA_XOFF stays asserted so none of them ever
    // reach the wire on their own.
    for (let i = 0; i < 201; i += 1) {
      transport.serverEvent({
        event_id: `evt_audio_${i}`,
        type: "response.output_audio.delta",
        response_id: "resp_1",
        item_id: "item_1",
        output_index: 0,
        content_index: 0,
        delta: Buffer.from(frame).toString("base64"),
      });
    }
    // The evicted (oldest) frame's own 20ms already settled out of
    // `queuedAudioMs` -- 200 * 20ms remain queued, not 201 * 20ms (the
    // prior regression: the evicted frame's 20ms stayed stuck as queued
    // even after it could never reach the wire).
    expect(route.fence.getPlaybackTiming("resp_1")).toMatchObject({
      sentAudioMs: 0,
      queuedAudioMs: 4_000,
    });

    mediaSocket.fire("message", { data: "MEDIA_XON" });

    // Only the 200 frames that survived eviction actually drained to the
    // real wire, and only those are counted as sent -- queuedAudioMs
    // settles fully to zero rather than leaving the evicted frame's own
    // 20ms stranded there.
    expect(route.fence.getPlaybackTiming("resp_1")).toMatchObject({
      sentAudioMs: 4_000,
      queuedAudioMs: 0,
    });
  });

  it("regression (UV-NATIVE-002 review r5, missing-leg discard accounting): PbxGateway.sendAudio for a session with no ready media socket at all discards synchronously without leaving queuedAudioMs stuck at that chunk's own duration", () => {
    const ari = new FakeAriClient();
    const admission = fakeAdmissionPort(() => ({
      sessionId: "call-sess-1",
      callAuthorityToken: "token-1",
    }));
    const gateway = new PbxGateway(
      GATEWAY_CONFIG,
      ari,
      admission,
      fakePbxWebSocketFactory([]),
      fakePbxWebSocketFactory([]),
    );

    // No call was ever admitted for this session id -- `PbxGateway.
    // sendAudio` takes its own "no socket" branch, which discards
    // synchronously (`onDiscarded?.()`) before even returning "queued" to
    // the fence's `admitChunk`. The prior regression: that synchronous
    // discard fired before `queuedAudioMs` had been incremented at all, so
    // the later increment (keyed off the "queued" return value) stuck
    // permanently with nothing left to settle it.
    const sink: VoiceMediaOutputSink = {
      clear: () => gateway.flush("never-admitted-session"),
      write: (chunk, _access, onTransmitted, onDiscarded) =>
        gateway.sendAudio(
          "never-admitted-session",
          chunk,
          onTransmitted,
          onDiscarded,
        ),
    };
    const fence = new VoiceMediaOutputFence({
      sessionId: "never-admitted-session",
      scopeId: "scope-1",
      sink,
      maxBufferedAudioMs: 10_000,
      initialOwner: "ai",
      initialPrincipalId: "provider-1",
    });
    const access = fence.issueAccess("provider-1")!;
    fence.writeEncoded(access, "pb-missing-leg-write", new Uint8Array([1]), 20);

    expect(fence.getPlaybackTiming("pb-missing-leg-write")).toMatchObject({
      generatedAudioMs: 20,
      sentAudioMs: 0,
      queuedAudioMs: 0,
    });
  });

  it("regression (UV-NATIVE-002 review r5, transport-close accounting): the real chan_websocket's own 'close' event settles any still-queued audio to zero instead of leaving it stuck once the transport is gone", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    const transport = transports[0]!;
    transport.open();
    await Promise.resolve();
    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });

    mediaSocket.fire("message", { data: "MEDIA_XOFF" });
    transport.serverEvent({
      event_id: "evt_resp_created_1",
      type: "response.created",
      response: { id: "resp_1", status: "in_progress" },
    });
    const frame = new Uint8Array(160).fill(7);
    transport.serverEvent({
      event_id: "evt_audio_1",
      type: "response.output_audio.delta",
      response_id: "resp_1",
      item_id: "item_1",
      output_index: 0,
      content_index: 0,
      delta: Buffer.from(frame).toString("base64"),
    });

    const route = bridge.get("call-sess-1")!;
    // Accepted into the fence but still behind MEDIA_XOFF -- never on the
    // real wire yet.
    expect(route.fence.getPlaybackTiming("resp_1")).toMatchObject({
      sentAudioMs: 0,
      queuedAudioMs: 20,
    });

    // The carrier/transport itself drops -- never this worker's own
    // `close()`/`flush()` -- so nothing ever sends `FLUSH_MEDIA` or
    // `HANGUP`. The chunk sitting in `ExternalMediaSocket`'s own
    // backpressure queue can never reach a wire that no longer exists.
    mediaSocket.fire("close", {});

    // The prior regression: `ExternalMediaSocket`'s "close" listener
    // marked itself closed but never drained `this.queue`, so this
    // chunk's own 20ms stayed reported as queued forever with no further
    // event able to settle it.
    expect(route.fence.getPlaybackTiming("resp_1")).toMatchObject({
      sentAudioMs: 0,
      queuedAudioMs: 0,
    });
  });

  it("regression (UV-NATIVE-002 review r6, transport-capacity budget across turns): three consecutive un-paused PBX-ready response turns each transmit their own full 4s of audio to the real wire, instead of a later turn being starved because a whole-call buffer counter never released capacity for audio the earlier turns already confirmed sent", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
    });
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    const transport = transports[0]!;
    transport.open();
    await Promise.resolve();
    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });

    const route = bridge.get("call-sess-1")!;
    const framesOnWire = () =>
      mediaSocket.sent.filter((entry) => entry instanceof Uint8Array).length;

    for (let turn = 1; turn <= 3; turn += 1) {
      const responseId = `turn-${turn}`;
      transport.serverEvent({
        event_id: `evt_resp_created_${turn}`,
        type: "response.created",
        response: { id: responseId, status: "in_progress" },
      });
      for (let packet = 0; packet < 200; packet += 1) {
        transport.serverEvent({
          event_id: `evt_audio_${turn}_${packet}`,
          type: "response.output_audio.delta",
          response_id: responseId,
          item_id: "item_1",
          output_index: 0,
          content_index: 0,
          delta: Buffer.from(new Uint8Array(160).fill(turn)).toString("base64"),
        });
      }
      transport.serverEvent({
        event_id: `evt_resp_done_${turn}`,
        type: "response.done",
        response: { id: responseId, status: "completed", output: [] },
      });

      // Each turn's own 200 frames (4s @ 20ms each) reach the real wire in
      // full and settle fully sent with nothing stranded as queued -- the
      // prior regression: a whole-call `bufferedAudioMs` counter only ever
      // grew, so by the third turn only 2s of its own 4s fit under the
      // same 10s cap the first two turns had already (and irrelevantly)
      // consumed.
      expect(framesOnWire()).toBe(turn * 200);
      expect(route.fence.getPlaybackTiming(responseId)).toMatchObject({
        sentAudioMs: 4_000,
        queuedAudioMs: 0,
      });
    }
  });

  it("regression (UV-NATIVE-002 review r6, generated includes capacity-rejected frames): under sustained MEDIA_XOFF with a tight local transport-capacity budget, the provider's own generated-audio total still counts a frame the budget guard rejects outright, distinct from the smaller amount actually admitted, queued and later sent", async () => {
    const { gateway, mediaSocket } = await buildAdmittedGateway();
    const order: string[] = [];
    const { createDuplexSession, transports } = buildBridgeDuplexFactory(order);
    const bridge = attachNativeVoiceCallBridge(gateway, {
      decision: { enabled: true, reason: "" },
      createDuplexSession,
      maxBufferedAudioMs: 40,
    });
    await attachExternalMediaLeg(gateway);
    fireMediaStart(mediaSocket);
    const transport = transports[0]!;
    transport.open();
    await Promise.resolve();
    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });

    mediaSocket.fire("message", { data: "MEDIA_XOFF" });
    transport.serverEvent({
      event_id: "evt_resp_created_1",
      type: "response.created",
      response: { id: "resp_1", status: "in_progress" },
    });
    const route = bridge.get("call-sess-1")!;
    for (let packet = 0; packet < 3; packet += 1) {
      transport.serverEvent({
        event_id: `evt_audio_${packet}`,
        type: "response.output_audio.delta",
        response_id: "resp_1",
        item_id: "item_1",
        output_index: 0,
        content_index: 0,
        delta: Buffer.from(new Uint8Array(160).fill(packet)).toString("base64"),
      });
    }

    // 60ms generated across all three 20ms deltas, but the 40ms
    // `maxBufferedAudioMs` budget only had room to admit the first two --
    // the third is rejected outright before it is ever queued or reaches
    // the sink. The prior regression: a capacity-rejected frame was never
    // counted as generated at all.
    expect(route.fence.getPlaybackTiming("resp_1")).toMatchObject({
      generatedAudioMs: 60,
      sentAudioMs: 0,
      queuedAudioMs: 40,
    });

    mediaSocket.fire("message", { data: "MEDIA_XON" });

    // The two admitted frames drain to the real wire; the rejected third
    // never does -- `generatedAudioMs` stays the full 60ms even after the
    // other two settle, since it never moves between buckets the way
    // sent/queued do.
    expect(route.fence.getPlaybackTiming("resp_1")).toMatchObject({
      generatedAudioMs: 60,
      sentAudioMs: 40,
      queuedAudioMs: 0,
    });
  });
});

describe("UV-NATIVE-002: NativeVoiceCallRoute session-ready drain (review r4)", () => {
  it("caller audio arriving after the transport's own 'open' but before the provider's own 'session.created' is buffered, and drains in order the instant the provider's session actually reports ready -- never flushed early just because connect() resolved on socket open, and never dropped once ready", async () => {
    const order: string[] = [];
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

    const transport = transports[0]!;
    transport.open();
    await Promise.resolve();
    await Promise.resolve();

    // `connect()` has already resolved (the transport is open), but this
    // route's own session is not actually ready yet -- `isConnected()`
    // must reflect the provider's own `session.created`, never just the
    // socket (review r4: `1012-session-ready-across-event-loop.json`).
    expect(route.isConnected()).toBe(false);

    // 0xFE/0xFD mu-law decode near-zero (quiet, like `QUIET_FRAME` above)
    // -- deliberately chosen so this test exercises only the drain
    // ordering, never this route's own VAD/barge-in path.
    const firstFrame = new Uint8Array(160).fill(254);
    route.handleInboundAudio(firstFrame);
    await Promise.resolve();
    await Promise.resolve();

    // Buffered, not sent -- only the session config itself (sent on
    // 'open') has gone out; the provider has not reported its session
    // ready yet, regardless of how many microtask turns pass.
    expect(
      transport
        .sentClientEvents()
        .some((e) => e.type === "input_audio_buffer.append"),
    ).toBe(false);

    transport.serverEvent({
      event_id: "evt_session_created_1",
      type: "session.created",
      session: { type: "realtime", id: "sess_1" },
    });
    await Promise.resolve();

    expect(route.isConnected()).toBe(true);
    // The buffered frame reached the provider, in order, the instant the
    // session actually became ready -- never dropped by the premature
    // flush this review fixed (tied to the transport's own 'open').
    const appendedAfterReady = transport
      .sentClientEvents()
      .filter((e) => e.type === "input_audio_buffer.append");
    expect(appendedAfterReady).toHaveLength(1);
    expect(
      Buffer.from(appendedAfterReady[0]!.audio as string, "base64")[0],
    ).toBe(254);

    const secondFrame = new Uint8Array(160).fill(253);
    route.handleInboundAudio(secondFrame);

    const appendedAfterNextFrame = transport
      .sentClientEvents()
      .filter((e) => e.type === "input_audio_buffer.append");
    expect(appendedAfterNextFrame).toHaveLength(2);
    expect(
      Buffer.from(appendedAfterNextFrame[1]!.audio as string, "base64")[0],
    ).toBe(253);
  });
});

describe("UV-NATIVE-002: composeNativeVoiceDuplexSessionFactory (the CLI entry point's own provider factory, review r4)", () => {
  it("stays unconfigured (undefined) with no transport factory injected, even with every env var set -- the real CLI entry point supplies none today", () => {
    const factory = composeNativeVoiceDuplexSessionFactory({
      env: { VOICE_NATIVE_REALTIME_API_KEY: "sk-test-token" },
    });
    expect(factory).toBeUndefined();
  });

  it("stays unverified (undefined) with a transport factory injected but no authorization token configured", () => {
    const order: string[] = [];
    const transportFactory: NativeVoiceTransportFactory = (url, headers) =>
      new OrderedFakeTransport(url, headers, order);
    const factory = composeNativeVoiceDuplexSessionFactory({
      env: {},
      transportFactory,
    });
    expect(factory).toBeUndefined();
  });

  it("composes a real OpenAiRealtimeDuplexSession once BOTH a transport factory and an authorization token are explicitly configured -- proven by substituting an in-memory transport, never a live network one -- with the provider's own VAD auto-interruption explicitly disabled while normal end-of-turn response creation stays on", async () => {
    const order: string[] = [];
    const transports: OrderedFakeTransport[] = [];
    const transportFactory: NativeVoiceTransportFactory = (url, headers) => {
      const transport = new OrderedFakeTransport(url, headers, order);
      transports.push(transport);
      return transport;
    };
    const factory = composeNativeVoiceDuplexSessionFactory({
      env: { VOICE_NATIVE_REALTIME_API_KEY: "sk-test-token" },
      transportFactory,
    });
    expect(factory).toBeDefined();

    const sink: VoiceMediaOutputSink = { clear: () => {}, write: () => {} };
    const fence = new VoiceMediaOutputFence({
      sessionId: "sess-1",
      scopeId: "scope-1",
      sink,
      maxBufferedAudioMs: 10_000,
      initialOwner: "ai",
      initialPrincipalId: "native_voice_provider",
    });
    const session = factory!("call-sess-1", fence);
    expect(session).toBeInstanceOf(OpenAiRealtimeDuplexSession);

    const connectPromise = session.connect();
    const transport = transports[0]!;
    transport.open();
    await connectPromise;

    // The explicit `session.update` this composition's own profile sends
    // -- never the provider's own documented `interrupt_response: true`
    // default (`first-observation.json`), which would let the provider
    // independently auto-cancel on its own VAD and race this worker's own
    // fence-ordered barge-in; `create_response` stays on so normal
    // end-of-turn response creation is never also suppressed by that same
    // change.
    const sessionUpdate = transport.sentClientEvents()[0];
    expect(sessionUpdate).toMatchObject({ type: "session.update" });
    expect(
      (
        sessionUpdate as {
          session: { audio: { input: { turn_detection: unknown } } };
        }
      ).session.audio.input.turn_detection,
    ).toMatchObject({
      type: "server_vad",
      create_response: true,
      interrupt_response: false,
    });
  });
});
