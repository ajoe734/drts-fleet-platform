import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import type { PbxPairedCapture } from "../recording/pbx-paired-pcm";

import { AriHttpClient } from "./ari-http-client";
import { AriEventStreamClient } from "./ari-event-stream";
import {
  ExternalMediaSocket,
  type PbxPlaybackBoundary,
  type PbxPlaybackFence,
} from "./external-media-socket";
import { createPbxAdmissionPortFromEnv } from "./pbx-admission-client";
import {
  createNativePbxWebSocketFactory,
  type PbxWebSocketFactory,
} from "./pbx-websocket-transport";
import {
  StasisCallController,
  type PbxAdmissionPort,
  type PbxRecordingAttacher,
  type PbxRecordingNoticeTime,
} from "./stasis-call-controller";
import type { AriClient } from "./ari-client";

export interface PbxGatewayStatus {
  ariConnected: boolean;
  activeCarrierCalls: number;
  draining: boolean;
  pendingCarrierWork: boolean;
}

export interface PbxGatewayConfig {
  stasisAppName: string;
  carrierEndpointName: string;
  negotiatedFormat: string;
  pairedRecording?: boolean;
  ariHttpBaseUrl: string;
  ariWsBaseUrl: string;
  ariUsername: string;
  ariPassword: string;
}

/**
 * Composition root wiring the real ARI/ExternalMedia entry points
 * together: Asterisk's ARI event WebSocket feeds `StasisCallController`,
 * which in turn drives ARI REST actions (`AriHttpClient`) and, once a
 * call's media correlation is confirmed ready
 * (`media.connection_ready`/`media.started`), this dials out the per-call
 * `ExternalMediaSocket` that carries the actual bidirectional audio and
 * `MEDIA_XOFF`/`MEDIA_XON` backpressure. Every inbound audio frame is
 * re-emitted as `audio.inbound` -- this gateway does not itself bridge
 * audio to any dialogue/ASR pipeline (that integration is UV-NATIVE-002's
 * own scope); it proves the admission/correlation/bidirectional-transport
 * mechanism end to end through its real entry points, with a seam a
 * future caller can subscribe `sendAudio`/`audio.inbound` through.
 */
export class PbxGateway extends EventEmitter {
  readonly controller: StasisCallController;
  private readonly eventStream: AriEventStreamClient;
  private readonly mediaSockets = new Map<string, ExternalMediaSocket>();
  private readonly sessionToConnection = new Map<string, string>();

  constructor(
    private readonly config: PbxGatewayConfig,
    ariClient: AriClient,
    admissionPort: PbxAdmissionPort,
    private readonly mediaSocketFactory: PbxWebSocketFactory,
    eventStreamSocketFactory: PbxWebSocketFactory,
    attachRecording?: PbxRecordingAttacher,
  ) {
    super();
    this.controller = new StasisCallController(ariClient, admissionPort, {
      stasisAppName: config.stasisAppName,
      carrierEndpointName: config.carrierEndpointName,
      negotiatedFormat: config.negotiatedFormat,
      pairedRecording: config.pairedRecording ?? false,
      attachRecording,
    });

    this.controller.on(
      "media.connection_ready",
      (payload: { sessionId: string; connectionId: string }) => {
        this.openMediaSocket(payload.sessionId, payload.connectionId);
      },
    );
    for (const name of ["call.ended", "call.rejected"] as const) {
      this.controller.on(
        name,
        (payload: { sessionId?: string; channelId: string; reason: string }) => {
          if (payload.sessionId) this.closeMediaSocket(payload.sessionId);
          // UV-REC-002: re-emitted verbatim (same convention
          // `call.media_attached`/`media.started` below already use) so a
          // real `RecordingContinuationSource`
          // (`../recording/pbx-recording-source.ts`) can observe this
          // call's own ARI-confirmed lifecycle end -- still never treated
          // as a trusted recording-closure credential by that source: see
          // its own doc for why `call.ended`/`call.rejected` (and
          // `media.closed` below) are deliberately never sufficient for
          // that on their own.
          this.emit(name, payload);
        },
      );
    }
    // UV-REC-002: same re-emission convention, for the same real
    // `RecordingContinuationSource` consumer -- lets it track exactly which
    // sessions this gateway has ever genuinely admitted, without inferring
    // that from any transport-level signal of its own.
    this.controller.on(
      "call.admitted",
      (payload: { channelId: string; sessionId: string }) => {
        this.emit("call.admitted", payload);
      },
    );
    // UV-NATIVE-002: re-emitted verbatim so a caller (the native audio
    // route's own `attachNativeVoiceCallBridge`,
    // `../server/native-voice-route.ts`) can learn the VERIFIED leg state
    // this gateway's own ARI/chan_websocket entry points establish --
    // never assume a chan_websocket `media.ready` alone means the leg is
    // actually attached to the call's bridge (`092415-native-pbx-bridge-
    // attach-event-order.json`: `media.ready` can precede, and even
    // outlive a failed, `call.media_attached`), and never assume the
    // format this gateway itself REQUESTED (`config.negotiatedFormat`) is
    // the format the carrier actually announced in its own `MEDIA_START`
    // greeting (`094752-pbx-media-start-codec-config-mismatch.json`:
    // Asterisk can accept a request for one codec and announce another).
    // Forwarded here (rather than requiring a caller to reach into
    // `this.controller` directly) only because every other cross-leg
    // event this native route seam consumes (`media.ready`/
    // `audio.inbound`/`media.closed`) is already a `PbxGateway`-level
    // event, not a `StasisCallController`-level one.
    this.controller.on(
      "call.media_attached",
      (payload: { channelId: string; sessionId?: string; carrierLegId?: string }) => {
        this.emit("call.media_attached", payload);
      },
    );
    this.controller.on("call.carrier_dtmf", (evidence: unknown) => {
      this.emit("call.carrier_dtmf", evidence);
    });
    this.controller.on(
      "media.started",
      (payload: {
        connectionId: string;
        sessionId: string;
        format: string;
        ptimeMs: number;
        optimalFrameSize: number;
      }) => {
        this.emit("media.started", payload);
      },
    );
    // UV-REC-002: re-emitted verbatim, same convention as every other
    // `StasisCallController` lifecycle event above, for
    // `../recording/pbx-recording-source.ts`'s own real
    // `RecordingContinuationSource` -- the only consumer of this call's
    // directional-recording completion facts.
    for (const name of [
      "call.recording_armed",
      "call.recording_not_eligible",
      "call.recording_setup_failed",
      "call.recording_segment_ready",
      "call.recording_segment_failed",
      "call.recording_call_ended",
    ] as const) {
      this.controller.on(name, (payload: unknown) => {
        this.emit(name, payload);
      });
    }

    this.eventStream = new AriEventStreamClient(
      {
        wsBaseUrl: config.ariWsBaseUrl,
        ariUsername: config.ariUsername,
        ariPassword: config.ariPassword,
        appName: config.stasisAppName,
      },
      eventStreamSocketFactory,
      (event) => this.controller.handleEvent(event),
      (error) => this.emit("ari_stream.error", error),
    );
  }

  private openMediaSocket(sessionId: string, connectionId: string): void {
    const url = new URL(`/media/${connectionId}`, this.config.ariWsBaseUrl);
    const socket = this.mediaSocketFactory(url.toString());
    const mediaSocket = new ExternalMediaSocket(
      connectionId,
      socket,
      this.controller,
      {
        onReady: (readySessionId) => {
          this.emit("media.ready", { sessionId: readySessionId });
        },
        onInboundAudio: (audioSessionId, chunk) => {
          this.emit("audio.inbound", { sessionId: audioSessionId, chunk });
        },
        onClosed: (reason) => {
          this.mediaSockets.delete(connectionId);
          this.sessionToConnection.delete(sessionId);
          this.emit("media.closed", { sessionId, reason });
        },
      },
    );
    this.mediaSockets.set(connectionId, mediaSocket);
    this.sessionToConnection.set(sessionId, connectionId);
  }

  private closeMediaSocket(sessionId: string): void {
    const connectionId = this.sessionToConnection.get(sessionId);
    if (!connectionId) return;
    this.mediaSockets.get(connectionId)?.close();
    this.mediaSockets.delete(connectionId);
    this.sessionToConnection.delete(sessionId);
  }

  readActivePairedRecording(
    sessionId: string,
    carrierLegId: string,
    signal: AbortSignal,
  ): Promise<PbxPairedCapture> {
    return this.controller.readActivePairedRecording(sessionId, carrierLegId, signal);
  }

  /** Sends one outbound (worker -> carrier) audio frame for an attached
   * session, subject to this leg's own `MEDIA_XOFF`/`MEDIA_XON`
   * backpressure. A no-op for a session with no ready media socket.
   *
   * Returns `"queued"` whenever this exact frame has NOT yet reached the
   * wire (held in `ExternalMediaSocket`'s own backpressure queue, or
   * dropped outright because no ready media socket exists for this
   * session) -- `undefined` means it was handed to the socket
   * immediately. `onTransmitted`, if given, fires exactly once, later,
   * only for the `"queued"` case, when this exact frame actually reaches
   * the wire (UV-NATIVE-002: "XOFF 尚未出 socket 的音訊應保留為
   * queued，等實際傳送後才計 sent" -- a caller (`VoiceMediaOutputFence.
   * writeEncoded`'s own sink) must never count a merely-queued frame as
   * sent). `onDiscarded`, if given, fires exactly once instead whenever
   * this exact frame is dropped without ever reaching the wire -- never
   * both, and never neither, for a `"queued"` return. */
  sendAudio(
    sessionId: string,
    chunk: Uint8Array,
    onTransmitted?: () => void,
    onDiscarded?: () => void,
  ): void | "queued" {
    const connectionId = this.sessionToConnection.get(sessionId);
    const socket = connectionId
      ? this.mediaSockets.get(connectionId)
      : undefined;
    if (!socket) {
      onDiscarded?.();
      return "queued";
    }
    return socket.sendAudio(chunk, onTransmitted, onDiscarded);
  }

  /** UV-NATIVE-002 barge-in: discards this session's locally queued
   * outbound audio and asks Asterisk to discard its own already-buffered
   * audio for this leg (`ExternalMediaSocket.flush`) -- the PBX side of a
   * caller barge-in, which must run before any provider-side response
   * cancellation (see `../media/output-fence.ts` `localClear`).
   *
   * Deliberately NOT the same no-op-when-missing posture `sendAudio` uses:
   * `NativePbxAudioPort.flush` (`../server/native-voice-route.ts`)
   * documents this call as throwing whenever the leg cannot currently
   * confirm the flush, exactly mirroring `VoiceMediaOutputSink.clear()`'s
   * own contract -- `VoiceMediaOutputFence.localClear()` only reports its
   * physical result as "cleared" when `sink.clear()` returns without
   * throwing, and "unknown" otherwise. A missing media socket (this leg
   * was never attached, or already closed and reaped) can never confirm
   * anything was actually discarded; silently succeeding here would let
   * that fence report a confirmed "cleared" for a leg that was never
   * touched. */
  flush(sessionId: string): void {
    const connectionId = this.sessionToConnection.get(sessionId);
    const mediaSocket = connectionId
      ? this.mediaSockets.get(connectionId)
      : undefined;
    if (!mediaSocket) {
      throw new Error(
        "pbx_media_flush_failed: no ready media socket for this session.",
      );
    }
    mediaSocket.flush();
  }

  private getPlaybackSocket(sessionId: string): ExternalMediaSocket {
    const connectionId = this.sessionToConnection.get(sessionId);
    const socket = connectionId ? this.mediaSockets.get(connectionId) : undefined;
    if (!socket) throw new Error("pbx_playback_boundary_unavailable");
    return socket;
  }

  capturePlaybackFence(sessionId: string): PbxPlaybackFence {
    return this.getPlaybackSocket(sessionId).capturePlaybackFence();
  }

  async awaitPlaybackBoundary(
    sessionId: string,
    fence: PbxPlaybackFence,
    signal: AbortSignal,
  ): Promise<PbxPlaybackBoundary> {
    return this.getPlaybackSocket(sessionId).awaitPlaybackBoundary(fence, signal);
  }

  isRecordingNoticeCurrent(sessionId: string, fence: PbxPlaybackFence): boolean {
    const connectionId = this.sessionToConnection.get(sessionId);
    const socket = connectionId ? this.mediaSockets.get(connectionId) : undefined;
    return socket?.isPlaybackFenceCurrent(fence) ?? false;
  }

  async activateAuthorizedRecording(
    sessionId: string, token: string, signal?: AbortSignal,
  ): Promise<void> {
    const connectionId = this.sessionToConnection.get(sessionId);
    const socket = connectionId ? this.mediaSockets.get(connectionId) : undefined;
    if (!connectionId || !socket) return;
    await this.controller.activateAuthorizedRecording(sessionId, token, () =>
      !signal?.aborted && this.sessionToConnection.get(sessionId) === connectionId &&
      this.mediaSockets.get(connectionId) === socket,
    );
  }

  /** Correlates an intact PBX playback tail with a timestamp from this same
   * call's ARI clock before a disclosure can be persisted for DTMF consent. */
  async awaitRecordingNoticeBoundary(
    sessionId: string,
    carrierLegId: string,
    fence: PbxPlaybackFence,
    signal: AbortSignal,
  ): Promise<PbxPlaybackBoundary & PbxRecordingNoticeTime> {
    const socket = this.getPlaybackSocket(sessionId);
    const playback = await socket.awaitPlaybackBoundary(fence, signal);
    const observation = await this.controller.observeRecordingNoticeTime(
      sessionId, carrierLegId, signal,
    );
    if (this.getPlaybackSocket(sessionId) !== socket || !socket.isPlaybackFenceCurrent(fence)) {
      throw new Error("pbx_notice_clock_playback_stale");
    }
    return { ...playback, ...observation };
  }

  get status(): PbxGatewayStatus {
    return {
      ariConnected: this.eventStream.connected,
      activeCarrierCalls: this.controller.activeCarrierCalls,
      draining: this.controller.isDraining,
      pendingCarrierWork: this.controller.hasPendingDrainWork,
    };
  }

  start(): void {
    this.eventStream.connect();
  }

  /** Prevent new calls while retaining the ARI stream for admitted carriers. */
  async drain(timeoutMs: number, hasPendingPersistence: () => boolean): Promise<boolean> {
    this.controller.beginDrain();
    const deadline = performance.now() + timeoutMs;
    while (this.controller.hasPendingDrainWork || hasPendingPersistence()) {
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) return true;
      await delay(Math.min(25, remainingMs));
    }
    return false;
  }

  stop(): void {
    this.eventStream.close();
    for (const socket of this.mediaSockets.values()) socket.close();
    this.mediaSockets.clear();
    this.sessionToConnection.clear();
  }
}

/**
 * Fail-closed-unless-configured composition for `main()`
 * (apps/voice-media-worker/src/server.ts) -- `undefined` whenever the ARI
 * host/credentials or the admission API client are not configured, the
 * same posture every other provider seam in this worker already uses.
 */
export function createPbxGatewayFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  attachRecording?: PbxRecordingAttacher,
): PbxGateway | undefined {
  const ariHttpBaseUrl = env.VOICE_PBX_ARI_HTTP_BASE_URL?.trim();
  const ariWsBaseUrl = env.VOICE_PBX_ARI_WS_BASE_URL?.trim();
  const ariUsername = env.VOICE_PBX_ARI_USERNAME?.trim();
  const ariPassword = env.VOICE_PBX_ARI_PASSWORD?.trim();
  const stasisAppName = env.VOICE_PBX_STASIS_APP_NAME?.trim();
  const carrierEndpointName = env.VOICE_PBX_CARRIER_ENDPOINT_NAME?.trim();
  const negotiatedFormat = env.VOICE_PBX_NEGOTIATED_FORMAT?.trim();
  if (
    !ariHttpBaseUrl ||
    !ariWsBaseUrl ||
    !ariUsername ||
    !ariPassword ||
    !stasisAppName ||
    !carrierEndpointName ||
    !negotiatedFormat
  ) {
    return undefined;
  }

  const admissionPort = createPbxAdmissionPortFromEnv(env);
  if (!admissionPort) return undefined;

  const ariClient = new AriHttpClient({
    baseUrl: ariHttpBaseUrl,
    ariUsername,
    ariPassword,
  });
  const wsFactory = createNativePbxWebSocketFactory();

  return new PbxGateway(
    {
      stasisAppName,
      carrierEndpointName,
      negotiatedFormat,
      pairedRecording: env.VOICE_PBX_PAIRED_RECORDING === "true",
      ariHttpBaseUrl,
      ariWsBaseUrl,
      ariUsername,
      ariPassword,
    },
    ariClient,
    admissionPort,
    wsFactory,
    wsFactory,
    attachRecording,
  );
}
