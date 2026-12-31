import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import type { PbxAgentDialResult, PbxAnsweredAgentLeg, PbxPreparedAgentBridge } from "../handoff/pbx-agent-leg";

import type { PbxPairedCapture } from "../recording/pbx-paired-pcm";
import type { CompletePbxHandoffCommand, GetSessionResult, PbxCarrierRecoveryProof, PbxHandoffAttempt, PbxHandoffReservation, VoiceApiClient } from "../server/voice-api-client";

import { AriHttpClient } from "./ari-http-client";
import { AriEventStreamClient } from "./ari-event-stream";
import {
  ExternalMediaSocket,
  type PbxPlaybackBoundary,
  type PbxPlaybackFence,
} from "./external-media-socket";
import {
  isMediaXoff,
  isMediaXon,
  parseMediaStartFrame,
  validateMediaStartAgainstCarrierContract,
} from "./external-media-protocol";
import { createPbxAdmissionPortFromEnv } from "./pbx-admission-client";
import {
  createNativePbxWebSocketFactory,
  type PbxWebSocketEvent,
  type PbxWebSocketFactory,
  type PbxWebSocketLike,
} from "./pbx-websocket-transport";
import {
  StasisCallController,
  type PbxAdmissionPort,
  type PbxCarrierDtmfEvent,
  type PbxCarrierEnded,
  type PbxRecordingAttacher,
  type PbxRecordingNoticeTime,
} from "./stasis-call-controller";
import { canRecoverCarrierOnPbxInstance, type AriClient, type AriInstanceIdentity } from "./ari-client";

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
  handoffAgentEndpointName?: string | undefined;
  recoverDetachedCarriers?: boolean;
  ariHttpBaseUrl: string;
  ariWsBaseUrl: string;
  ariUsername: string;
  ariPassword: string;
}

interface StartedCarrierMedia {
  connectionId: string;
  sessionId: string;
  format: string;
  ptimeMs: number;
  optimalFrameSize: number;
}

type PbxHandoffApi = Pick<VoiceApiClient, "verifyPbxHandoffOwner"> &
  Partial<Pick<VoiceApiClient, "reservePbxHandoff" | "completePbxHandoff" | "readRecoverablePbxHandoff" | "preparePbxHandoffCompletion" | "recordPbxDialOrigin" |
    "getSession" | "issueCapability" | "reportPbxDialFailure" | "reportPbxHandoffDrop" | "verifyPbxAgentDrop" | "closePbxHandoffCarrier" | "bindPbxCarrierRecovery" | "listPbxCarrierRecovery">>;

type ReservedHumanHandoffDial = (PbxAgentDialResult & { reservation?: PbxHandoffReservation }) |
  { status: "unassigned" } | { status: "withdrawn" };

/** How long one round waits for an ended agent channel to leave the PBX. */
const AGENT_CHANNEL_RETIRE_MS = 5_000;
/** Usually it has gone by then, and the outcome of a dial is reported at once. */
const AGENT_CHANNEL_GONE_SOON_MS = 300;
/** How often a ringing phone checks that the caller still waits for it. */
const WAITING_CALLER_CHECK_MS = 1_000;

export interface PbxHandoffOwnerBinding {
  handoffId: string;
  agentId: string;
  expectedBridgeAttempt: number;
  capabilityToken: string;
}

interface HandoffRelay {
  leg: PbxAnsweredAgentLeg;
  prepared: PbxPreparedAgentBridge;
  carrierConnectionId: string;
  /** Zero, which forwards nothing, until the relay's greeting is accepted. */
  frameSize: number;
  /** Resolves true once the relay's greeting is accepted, false if it closes first. */
  greeted: Promise<boolean>;
  /** Bounds preparation, from opening the relay media until `ready`. */
  deadline: AbortSignal;
  ready: boolean;
  activating: boolean;
  completing?: boolean;
  completionStarted?: boolean;
  preparationAcknowledged?: boolean;
  completion?: { sessionVersion: number; leaseEpoch: number };
  socket?: ExternalMediaSocket;
  close: (relayLost?: boolean) => void;
}

export interface PbxHandoffCallbackPrompt {
  offerId: string;
  audioSha256: string;
  format: string;
  audio: Uint8Array;
}

export interface PbxHandoffCallbackConsent {
  offerId: string;
  audioSha256: string;
  playback: PbxPlaybackBoundary & PbxRecordingNoticeTime;
  input: PbxCarrierDtmfEvent;
}

function handoffBridgeProof(
  leg: PbxAnsweredAgentLeg,
  prepared: PbxPreparedAgentBridge,
  endpointName: string,
): CompletePbxHandoffCommand["proof"] {
  return {
    carrierChannelId: leg.carrierChannelId, agentChannelId: leg.agentChannelId,
    relayChannelId: prepared.relayChannelId, bridgeId: prepared.bridgeId, endpointName,
  };
}

/** The caller is waiting for a human, with the AI still answering, or a
 * human is being connected. Same rule as `isWaitingOrPendingHandoffSession`
 * in apps/api's `voice-handoff.service.ts`, which checks it again under the
 * session lock before anything is closed. */
function isWaitingOrPendingHandoffSession(
  session: Pick<GetSessionResult["session"], "controlOwner" | "dialogState">,
): boolean {
  return session.dialogState === "handoff_wait"
    ? session.controlOwner === "ai"
    : session.dialogState === "handoff_pending" &&
        (session.controlOwner === "coordinator" || session.controlOwner === "handoff");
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
  private readonly unendedSessionChannels = new Map<string, string>();
  private readonly boundCarrierConnections = new Set<string>();
  private readonly controllerBackedConnections = new Set<string>();
  private readonly startedCarrierMedia = new Map<string, StartedCarrierMedia>();
  private readonly handoffMedia = new Map<string, HandoffRelay>();
  private readonly carrierHandoff = new Map<string, HandoffRelay | null>();
  private readonly reservedAnswers = new WeakMap<PbxAnsweredAgentLeg, PbxHandoffReservation>();
  private readonly callbackEligibleAttempts = new WeakSet<PbxHandoffReservation>();
  private readonly handoffLifetime = new AbortController();
  private readonly pendingRetiredHandoffs = new Set<HandoffRelay>();
  /** Agent channels this gateway has ended and ARI may still list, by session.
   * Until they are gone no other phone is dialled for the call. */
  private readonly retiringAgentChannels = new Map<string, Set<string>>();
  /** The outcome of a dial whose channel has not gone yet, by session. */
  private readonly heldDials = new Map<string, ReservedHumanHandoffDial>();
  private readonly pendingCarrierClosures = new Set<string>();
  private readonly activatingPairedRecordings = new Set<string>();
  private eventSocket: PbxWebSocketLike | undefined;
  private readonly carrierRecoveryTracked = new Set<string>();
  private carrierRecoveryRunning = false;

  constructor(
    private readonly config: PbxGatewayConfig,
    ariClient: AriClient,
    admissionPort: PbxAdmissionPort,
    private readonly mediaSocketFactory: PbxWebSocketFactory,
    eventStreamSocketFactory: PbxWebSocketFactory,
    attachRecording?: PbxRecordingAttacher,
    private readonly handoffApi?: PbxHandoffApi,
  ) {
    super();
    this.controller = new StasisCallController(ariClient, admissionPort, {
      stasisAppName: config.stasisAppName,
      carrierEndpointName: config.carrierEndpointName,
      negotiatedFormat: config.negotiatedFormat,
      pairedRecording: config.pairedRecording ?? false,
      handoffAgentEndpointName: config.handoffAgentEndpointName,
      attachRecording,
    });

    this.controller.on(
      "media.connection_ready",
      (payload: {
        channelId?: string;
        sessionId: string;
        connectionId: string;
      }) => {
        const previousChannelId = this.unendedSessionChannels.get(
          payload.sessionId,
        );
        if (
          this.sessionToConnection.has(payload.sessionId) ||
          previousChannelId !== undefined
        ) {
          this.retireSupersededSessionMedia(
            payload.sessionId,
            previousChannelId ?? payload.channelId ?? "",
          );
          if (this.controller.isStopped) return;
        }
        this.unendedSessionChannels.set(
          payload.sessionId,
          payload.channelId ?? "",
        );
        this.controllerBackedConnections.add(payload.connectionId);
        this.openMediaSocket(payload.sessionId, payload.connectionId);
      },
    );
    for (const name of ["call.ended", "call.rejected"] as const) {
      this.controller.on(
        name,
        (payload: { sessionId?: string; channelId: string; reason: string }) => {
          let detachedMedia = false;
          if (payload.sessionId) {
            this.unendedSessionChannels.delete(payload.sessionId);
            detachedMedia = this.closeMediaSocket(payload.sessionId);
          }
          if (name === "call.rejected" && payload.sessionId && detachedMedia) {
            this.emit("media.closed", {
              sessionId: payload.sessionId,
              reason: "socket_closed",
            });
          }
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
        if (payload.sessionId) {
          const connectionId = this.sessionToConnection.get(payload.sessionId);
          if (connectionId) {
            this.boundCarrierConnections.add(connectionId);
            this.mediaSockets.get(connectionId)?.ensureConnectionCurrent();
          }
        }
        this.emit("call.media_attached", payload);
      },
    );
    this.controller.on("call.handoff_carrier_ended", (evidence: PbxCarrierEnded) => {
      void this.closeEndedPendingHandoff(evidence);
    });
    this.controller.on("call.carrier_dtmf", (evidence: unknown) => {
      this.emit("call.carrier_dtmf", evidence);
    });
    this.controller.on(
      "media.started",
      (payload: StartedCarrierMedia) => {
        this.startedCarrierMedia.set(payload.connectionId, { ...payload });
        this.emit("media.started", payload);
      },
    );
    // A readback can tell this after the event that caused it was handled.
    this.controller.on("media.leg_ended", () =>
      this.reconcileInvalidatedMediaSockets(),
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
      "call.external_media_cleanup_failed",
    ] as const) {
      this.controller.on(name, (payload: unknown) => {
        if (name === "call.recording_call_ended") {
          queueMicrotask(() => this.reconcileInvalidatedMediaSockets());
        }
        this.emit(name, payload);
      });
    }

    this.controller.on(
      "call.external_media_cleanup_failed",
      (failure: { channelId: string; exhausted: boolean; error: string }) => {
        if (!failure.exhausted) return;
        console.warn(
          `[voice-media-worker] ExternalMedia channel ${failure.channelId} could not be hung up: ${failure.error}`,
        );
      },
    );

    this.eventStream = new AriEventStreamClient(
      {
        wsBaseUrl: config.ariWsBaseUrl,
        ariUsername: config.ariUsername,
        ariPassword: config.ariPassword,
        appName: config.stasisAppName,
      },
      (url) => {
        const socket = eventStreamSocketFactory(url);
        this.eventSocket = socket;
        socket.addEventListener("open", () => {
          void this.controller
            .endLostCalls()
            .catch((error: unknown) => this.emit("ari_stream.error", error))
            .finally(() => this.reconcileInvalidatedMediaSockets());
        });
        for (const type of ["error", "close"] as const) {
          socket.addEventListener(type, () => {
            // One that was already replaced can still close.
            if (this.eventSocket === socket) this.controller.noteEventsCutOff();
          });
        }
        return socket;
      },
      (event) => {
        const pending = this.controller.handleEvent(event);
        this.reconcileInvalidatedMediaSockets();
        return pending.finally(() => this.reconcileInvalidatedMediaSockets());
      },
      (error) => this.emit("ari_stream.error", error),
    );
  }

  private retireSupersededSessionMedia(
    sessionId: string,
    channelId: string,
  ): void {
    const previousConnectionId = this.sessionToConnection.get(sessionId);
    const previousSocket = previousConnectionId
      ? this.mediaSockets.get(previousConnectionId)
      : undefined;
    if (previousConnectionId) {
      this.closeHandoffMediaForCarrier(previousConnectionId);
      this.carrierHandoff.delete(previousConnectionId);
      this.startedCarrierMedia.delete(previousConnectionId);
      this.boundCarrierConnections.delete(previousConnectionId);
      this.controllerBackedConnections.delete(previousConnectionId);
      this.carrierRecoveryTracked.delete(previousConnectionId);
      if (this.mediaSockets.get(previousConnectionId) === previousSocket) {
        this.mediaSockets.delete(previousConnectionId);
      }
      if (this.sessionToConnection.get(sessionId) === previousConnectionId) {
        this.sessionToConnection.delete(sessionId);
        this.heldDials.delete(sessionId);
        this.retiringAgentChannels.delete(sessionId);
      }
    }
    this.unendedSessionChannels.delete(sessionId);
    // Close after detaching from mediaSockets/sessionToConnection so onClosed
    // sees ownsConnection === false and never emits media.closed for the
    // superseded leg.
    previousSocket?.close();
    this.emit("call.ended", {
      channelId,
      sessionId,
      reason: "session_superseded",
    });
  }

  private reconcileInvalidatedMediaSockets(): void {
    for (const socket of this.mediaSockets.values()) {
      socket.ensureConnectionCurrent();
    }
  }

  private handleCurrentMediaSocketDetached(
    sessionId: string,
    connectionId: string,
    mediaSocket: ExternalMediaSocket,
    reason: string,
  ): void {
    const ownsConnection =
      this.mediaSockets.get(connectionId) === mediaSocket;
    const ownsSession =
      ownsConnection &&
      this.sessionToConnection.get(sessionId) === connectionId;
    if (ownsConnection) {
      this.closeHandoffMediaForCarrier(connectionId);
      this.carrierHandoff.delete(connectionId);
      this.startedCarrierMedia.delete(connectionId);
      this.boundCarrierConnections.delete(connectionId);
      this.controllerBackedConnections.delete(connectionId);
      this.carrierRecoveryTracked.delete(connectionId);
      this.mediaSockets.delete(connectionId);
    }
    if (ownsSession) {
      this.sessionToConnection.delete(sessionId);
      this.heldDials.delete(sessionId);
      this.retiringAgentChannels.delete(sessionId);
      const pendingFailure =
        this.controller.handleExternalMediaSocketClosed(
          sessionId,
          connectionId,
          reason,
        );
      this.emit("media.closed", { sessionId, reason });
      if (pendingFailure) {
        void pendingFailure();
      }
    }
  }

  private openMediaSocket(sessionId: string, connectionId: string): void {
    const previousConnectionId = this.sessionToConnection.get(sessionId);
    const previousSocket = previousConnectionId
      ? this.mediaSockets.get(previousConnectionId)
      : undefined;
    const url = new URL(`/media/${connectionId}`, this.config.ariWsBaseUrl);
    const socket = this.mediaSocketFactory(url.toString());
    const mediaController: Pick<
      StasisCallController,
      "handleExternalMediaTextFrame"
    > = {
      handleExternalMediaTextFrame: (connId, rawText) => {
        const result = this.controller.handleExternalMediaTextFrame(
          connId,
          rawText,
        );
        if (result.kind === "rejected") {
          queueMicrotask(() => {
            if (
              this.mediaSockets.get(connectionId) === mediaSocket &&
              this.sessionToConnection.get(sessionId) === connectionId
            ) {
              this.handleCurrentMediaSocketDetached(
                sessionId,
                connectionId,
                mediaSocket,
                `media_text_frame_rejected:${result.reason}`,
              );
            }
          });
        }
        return result;
      },
    };
    const mediaSocket = new ExternalMediaSocket(
      connectionId,
      this.withConfirmedHandshake(connectionId, socket),
      mediaController,
      {
        onReady: (readySessionId) => {
          if (
            this.mediaSockets.get(connectionId) !== mediaSocket ||
            this.sessionToConnection.get(readySessionId) !== connectionId
          ) {
            return;
          }
          this.emit("media.ready", { sessionId: readySessionId });
        },
        onInboundAudio: (audioSessionId, chunk) => {
          if (
            this.mediaSockets.get(connectionId) !== mediaSocket ||
            this.sessionToConnection.get(audioSessionId) !== connectionId ||
            this.controller.isMediaHeldBack(connectionId)
          ) {
            return;
          }
          const handoff = this.carrierHandoff.get(connectionId);
          if (handoff === undefined) {
            this.emit("audio.inbound", { sessionId: audioSessionId, chunk });
          } else if (handoff?.socket) {
            this.forwardHandoffAudio(handoff, handoff.socket, chunk);
          }
        },
        onClosed: (reason) => {
          this.handleCurrentMediaSocketDetached(
            sessionId,
            connectionId,
            mediaSocket,
            reason,
          );
        },
        isConnectionCurrent: () => {
          if (
            this.mediaSockets.get(connectionId) !== mediaSocket ||
            this.sessionToConnection.get(sessionId) !== connectionId
          ) {
            return false;
          }
          if (!this.boundCarrierConnections.has(connectionId)) {
            if (this.controller.isMediaConnectionCurrent(sessionId, connectionId)) {
              this.boundCarrierConnections.add(connectionId);
              return true;
            }
            return this.controllerBackedConnections.has(connectionId)
              ? this.controller.isMediaConnectionLive(sessionId, connectionId)
              : true;
          }
          if (!this.startedCarrierMedia.has(connectionId)) {
            return this.controllerBackedConnections.has(connectionId)
              ? this.controller.isMediaConnectionLive(sessionId, connectionId)
              : true;
          }
          return this.controller.isMediaConnectionCurrent(sessionId, connectionId);
        },
      },
    );
    this.mediaSockets.set(connectionId, mediaSocket);
    this.sessionToConnection.set(sessionId, connectionId);
    if (
      previousConnectionId &&
      previousSocket &&
      previousSocket !== mediaSocket
    ) {
      if (previousConnectionId !== connectionId) {
        this.closeHandoffMediaForCarrier(previousConnectionId);
        this.carrierHandoff.delete(previousConnectionId);
        this.startedCarrierMedia.delete(previousConnectionId);
        this.boundCarrierConnections.delete(previousConnectionId);
        this.controllerBackedConnections.delete(previousConnectionId);
        this.carrierRecoveryTracked.delete(previousConnectionId);
        if (this.mediaSockets.get(previousConnectionId) === previousSocket) {
          this.mediaSockets.delete(previousConnectionId);
        }
      }
      previousSocket.close();
    }
  }

  /** MEDIA_START opens the route of a call. While PBX has to confirm the ends
   * of that call it waits, and so does every text frame after it. Audio that
   * arrives meanwhile is dropped: nobody confirmed whose it is. */
  private withConfirmedHandshake(
    connectionId: string,
    socket: PbxWebSocketLike,
  ): PbxWebSocketLike {
    let waiting: PbxWebSocketEvent[] | undefined;
    return {
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
      addEventListener: (type, listener) => {
        if (type !== "message") {
          socket.addEventListener(type, listener);
          return;
        }
        socket.addEventListener(type, (event) => {
          const { data } = event;
          if (!waiting) {
            const confirmed =
              typeof data === "string" && parseMediaStartFrame(data)
                ? this.controller.confirmMediaEnds(connectionId)
                : undefined;
            if (!confirmed) {
              listener(event);
              return;
            }
            const frames: PbxWebSocketEvent[] = [];
            waiting = frames;
            void confirmed.then((isConfirmed) => {
              waiting = undefined;
              if (isConfirmed) frames.forEach(listener);
            });
          }
          if (typeof data === "string") waiting.push(event);
        });
      },
    };
  }

  private closeMediaSocket(sessionId: string): boolean {
    const connectionId = this.sessionToConnection.get(sessionId);
    if (!connectionId) return false;
    const mediaSocket = this.mediaSockets.get(connectionId);
    this.closeHandoffMediaForCarrier(connectionId);
    this.carrierHandoff.delete(connectionId);
    this.startedCarrierMedia.delete(connectionId);
    this.boundCarrierConnections.delete(connectionId);
    this.controllerBackedConnections.delete(connectionId);
    this.carrierRecoveryTracked.delete(connectionId);
    if (this.mediaSockets.get(connectionId) === mediaSocket) {
      this.mediaSockets.delete(connectionId);
    }
    if (this.sessionToConnection.get(sessionId) === connectionId) {
      this.sessionToConnection.delete(sessionId);
      this.heldDials.delete(sessionId);
      this.retiringAgentChannels.delete(sessionId);
    }
    mediaSocket?.close();
    return true;
  }

  private closeHandoffMediaForCarrier(connectionId: string): void {
    for (const relay of this.handoffMedia.values()) {
      if (relay.carrierConnectionId === connectionId) relay.close();
    }
  }

  private forwardHandoffAudio(relay: HandoffRelay, target: ExternalMediaSocket, chunk: Uint8Array): void {
    if (chunk.byteLength === 0 || chunk.byteLength % relay.frameSize !== 0) return;
    try {
      target.sendAudio(chunk);
    } catch {
      relay.close(target === relay.socket);
    }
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
    playbackFence?: PbxPlaybackFence,
  ): void | "queued" {
    const connectionId = this.sessionToConnection.get(sessionId);
    const socket = connectionId
      ? this.mediaSockets.get(connectionId)
      : undefined;
    if (
      !socket ||
      !socket.ensureConnectionCurrent() ||
      (connectionId !== undefined &&
        (this.carrierHandoff.has(connectionId) ||
          this.controller.isMediaHeldBack(connectionId)))
    ) {
      onDiscarded?.();
      return "queued";
    }
    return socket.sendAudio(chunk, onTransmitted, onDiscarded, playbackFence);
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
    if (
      !mediaSocket ||
      !mediaSocket.ensureConnectionCurrent() ||
      (connectionId !== undefined && this.carrierHandoff.has(connectionId))
    ) {
      throw new Error(
        "pbx_media_flush_failed: no ready media socket for this session.",
      );
    }
    mediaSocket.flush();
  }

  private getPlaybackSocket(sessionId: string): ExternalMediaSocket {
    const connectionId = this.sessionToConnection.get(sessionId);
    const socket = connectionId ? this.mediaSockets.get(connectionId) : undefined;
    if (
      !socket ||
      !socket.ensureConnectionCurrent() ||
      (connectionId !== undefined && this.carrierHandoff.has(connectionId))
    ) {
      throw new Error("pbx_playback_boundary_unavailable");
    }
    return socket;
  }

  capturePlaybackFence(sessionId: string): PbxPlaybackFence {
    return this.getPlaybackSocket(sessionId).capturePlaybackFence();
  }

  releasePlaybackFence(sessionId: string, fence: PbxPlaybackFence): void {
    const connectionId = this.sessionToConnection.get(sessionId);
    if (
      !connectionId ||
      connectionId !== fence.connectionId ||
      this.carrierHandoff.has(connectionId)
    ) {
      return;
    }
    this.mediaSockets.get(connectionId)?.releasePlaybackFence(fence);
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
    return (connectionId !== undefined && !this.carrierHandoff.has(connectionId) &&
      socket?.isPlaybackFenceCurrent(fence)) ?? false;
  }

  async activateAuthorizedRecording(
    sessionId: string, token: string, signal?: AbortSignal,
  ): Promise<void> {
    const connectionId = this.sessionToConnection.get(sessionId);
    const socket = connectionId ? this.mediaSockets.get(connectionId) : undefined;
    if (!connectionId || !socket) return;
    const sameSocket = () =>
      this.sessionToConnection.get(sessionId) === connectionId &&
      this.mediaSockets.get(connectionId) === socket;
    const eligible = () =>
      !signal?.aborted && sameSocket() && !this.carrierHandoff.has(connectionId);
    if (!this.config.pairedRecording) {
      return this.controller.activateAuthorizedRecording(sessionId, token, eligible);
    }
    const media = this.startedCarrierMedia.get(connectionId);
    if (!media || media.sessionId !== sessionId || !eligible()) return;
    // A concurrent activation can return immediately while the first is
    // still attaching. Only the owner of this arm may start idle media.
    if (
      this.activatingPairedRecordings.has(sessionId) ||
      this.controller.bookingPlaybackContext(sessionId)
    ) return;
    let failed = false;
    const failure = (event: { sessionId?: string }) => {
      if (event.sessionId === sessionId) failed = true;
    };
    this.controller.on("call.recording_setup_failed", failure);
    this.activatingPairedRecordings.add(sessionId);
    try {
      await this.controller.activateAuthorizedRecording(sessionId, token, eligible);
    } finally {
      this.activatingPairedRecordings.delete(sessionId);
      this.controller.off("call.recording_setup_failed", failure);
    }
    const active = this.controller.bookingPlaybackContext(sessionId);
    if (!active || failed || !eligible()) return;
    // Only a completed arm can clock this carrier. A change of speaker
    // fences the AI, but does not end the original recording attachment.
    socket.startPairedPlayout(media.format, () => {
      if (!sameSocket() || this.startedCarrierMedia.get(connectionId) !== media ||
          !this.controller.isMediaConnectionCurrent(sessionId, connectionId)) return false;
      const live = this.controller.bookingPlaybackContext(sessionId);
      return live?.captureId === active.captureId &&
        live.carrierChannelId === active.carrierChannelId &&
        live.carrierLegId === active.carrierLegId;
    });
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

  dialHumanHandoff(
    sessionId: string,
    signal: AbortSignal,
    timeoutSeconds?: number,
  ): Promise<PbxAgentDialResult> {
    return this.controller.dialHumanHandoff(sessionId, signal, timeoutSeconds);
  }

  /** Fence AI audio while coordinator or human control owns the session. */
  fencePendingHumanHandoff(sessionId: string): boolean {
    const connectionId = this.sessionToConnection.get(sessionId);
    const carrier = connectionId ? this.mediaSockets.get(connectionId) : undefined;
    if (!connectionId || !carrier || carrier.isClearingHandoff || !carrier.ensureConnectionCurrent()) return false;
    if (this.carrierHandoff.has(connectionId)) return true;
    this.carrierHandoff.set(connectionId, null);
    try {
      carrier.flushForHandoff();
      return this.sessionToConnection.get(sessionId) === connectionId &&
        this.mediaSockets.get(connectionId) === carrier && this.carrierHandoff.has(connectionId);
    } catch {
      // A failed transport stays fenced until the carrier is detached.
      return false;
    }
  }

  /** Opens the AI's audio again after the API returned the waiting call to
   * it, which it does only for a phone that has gone. Returns false while a
   * relay of the failed attempt is left. */
  reopenWaitingCallAudio(sessionId: string): boolean {
    const connectionId = this.sessionToConnection.get(sessionId);
    if (connectionId === undefined || !this.carrierHandoff.has(connectionId)) return true;
    if (this.carrierHandoff.get(connectionId) !== null || this.hasLocalHandoffRelay(connectionId)) return false;
    // Discard callbacks can run synchronously inside the physical clear.
    // Never reopen from those callbacks or restore an invalidated socket.
    const socket = this.mediaSockets.get(connectionId);
    if (!socket || socket.isClearingHandoff || !socket.ensureConnectionCurrent()) return false;
    this.carrierHandoff.delete(connectionId);
    return true;
  }

  /** Called when one response's audio ends (`complete`) or is cancelled
   * (`discard`), so a partial trailing frame cannot join the next one. */
  endAudioSegment(sessionId: string, mode: "complete" | "discard"): void {
    const connectionId = this.sessionToConnection.get(sessionId);
    const socket = connectionId ? this.mediaSockets.get(connectionId) : undefined;
    if (
      !connectionId ||
      !socket ||
      !socket.ensureConnectionCurrent() ||
      this.carrierHandoff.has(connectionId)
    )
      return;
    socket.endAudioSegment(mode);
  }

  getOutboundFrameLayout(
    sessionId: string,
  ): { frameSize: number; pendingTailBytes: number } | undefined {
    const connectionId = this.sessionToConnection.get(sessionId);
    const socket = connectionId ? this.mediaSockets.get(connectionId) : undefined;
    if (
      !connectionId ||
      !socket ||
      !socket.ensureConnectionCurrent() ||
      this.carrierHandoff.has(connectionId)
    )
      return undefined;
    return socket.getReframingState();
  }

  private hasLocalHandoffRelay(connectionId: string): boolean {
    return [...this.handoffMedia.values(), ...this.pendingRetiredHandoffs]
      .some((relay) => relay.carrierConnectionId === connectionId);
  }

  private noteRetiringAgentChannel(sessionId: string, channelId: string): Set<string> {
    const channels = this.retiringAgentChannels.get(sessionId) ?? new Set<string>();
    this.retiringAgentChannels.set(sessionId, channels.add(channelId));
    return channels;
  }

  /** Waits, for a limited time, until ARI no longer lists an agent channel
   * that was ended. A channel that stays is remembered for the next round. */
  private async retireAgentChannel(
    sessionId: string, channelId: string, limitMs = AGENT_CHANNEL_RETIRE_MS,
  ): Promise<boolean> {
    const channels = this.noteRetiringAgentChannel(sessionId, channelId);
    const gone = await this.controller.retireHandoffChannel(
      channelId, AbortSignal.any([this.handoffLifetime.signal, AbortSignal.timeout(limitMs)]),
    );
    if (gone) channels.delete(channelId);
    if (channels.size === 0 || !this.sessionToConnection.has(sessionId)) this.retiringAgentChannels.delete(sessionId);
    return gone;
  }

  private async retireAgentChannels(sessionId: string): Promise<boolean> {
    for (const channelId of this.retiringAgentChannels.get(sessionId) ?? []) {
      if (!await this.retireAgentChannel(sessionId, channelId)) return false;
    }
    return true;
  }

  /** Recover the persisted owner of a carrier admitted by this gateway.
   * An unattached carrier or an inconclusive ARI result cannot release it. */
  async recoverDetachedPbxHandoff(
    sessionId: string,
    authority: { capabilityToken: string; leaseEpoch: number; state: "pending" | "connected" },
    signal: AbortSignal,
  ): Promise<"finished" | "wait"> {
    const api = this.handoffApi;
    const connectionId = this.sessionToConnection.get(sessionId);
    const carrierChannelId = this.controller.getHandoffCarrierChannel(sessionId);
    if (!api?.readRecoverablePbxHandoff || !connectionId || !carrierChannelId || signal.aborted) return "finished";
    const { capabilityToken, leaseEpoch, state } = authority;
    if ((state === "connected" && !api.reportPbxHandoffDrop) ||
        (state === "pending" && !api.reportPbxDialFailure)) return "finished";

    // A caller who waits with the AI is not fenced: `undefined` is as good as
    // `null` there. Only a connected relay rules out recovery.
    const current = () => this.sessionToConnection.get(sessionId) === connectionId &&
      (state === "pending" ? !this.carrierHandoff.get(connectionId) : this.carrierHandoff.get(connectionId) === null) &&
      !this.hasLocalHandoffRelay(connectionId);
    if (!current()) return "wait";
    const deadline = AbortSignal.any([signal, this.handoffLifetime.signal, AbortSignal.timeout(6_000)]);
    const { binding } = await api.readRecoverablePbxHandoff(sessionId, capabilityToken, carrierChannelId, deadline);
    if (!binding || !current() || deadline.aborted ||
        binding.voiceSessionId !== sessionId || binding.proof?.carrierChannelId !== carrierChannelId ||
        typeof binding.proof.agentChannelId !== "string" || !binding.proof.agentChannelId ||
        (state === "connected" ? binding.state !== "connected"
          : binding.state !== "prepared" && binding.state !== "originated" && binding.state !== "planned") ||
        binding.leaseEpoch !== leaseEpoch || !binding.handoffId || !binding.agentId ||
        !Number.isSafeInteger(binding.sessionVersion) || binding.sessionVersion < 1 ||
        !Number.isSafeInteger(binding.expectedBridgeAttempt) || binding.expectedBridgeAttempt < 1) {
      return state === "connected" ? "finished" : "wait";
    }

    if (binding.state === "planned") {
      const channel = await this.controller.observeUndialedHandoffChannel(
        binding.proof.agentChannelId, binding.proof.endpointName, deadline,
      );
      if (channel === undefined ||
          !await this.controller.verifyHandoffCarrierConnected(sessionId, carrierChannelId, deadline) ||
          !current() || deadline.aborted) return "wait";
      const receipt = await api.reportPbxDialFailure?.(
        { ...binding, carrierChannelId }, capabilityToken, "agent_ended", deadline,
        { planned: { proof: binding.proof, sessionVersion: binding.sessionVersion } },
      );
      if (receipt?.status === "unanswered" && channel) {
        await this.controller.discardUndialedHandoffChannel(channel, binding.proof.endpointName, deadline);
      }
      return "wait";
    }
    const { agentChannelId } = binding.proof;
    const gone = this.retiringAgentChannels.get(sessionId)?.has(agentChannelId)
      ? await this.retireAgentChannel(sessionId, agentChannelId)
      : await this.controller.verifyHandoffChannelGone(agentChannelId, deadline);
    // The next poll reports a dial with its own outcome, such as `no_answer`.
    if (!gone || this.heldDials.has(sessionId) ||
        !await this.controller.verifyHandoffCarrierConnected(sessionId, carrierChannelId, deadline) ||
        !current() || deadline.aborted) return "wait";
    if (binding.state === "connected") {
      await this.writePbxHandoffDrop(binding, capabilityToken, binding.proof, "agent", leaseEpoch, deadline);
    } else {
      await api.reportPbxDialFailure?.(
        { ...binding, carrierChannelId }, capabilityToken, "agent_ended", deadline,
        binding.state === "originated"
          ? { originated: { proof: binding.proof, sessionVersion: binding.sessionVersion } }
          : { prepared: { proof: binding.proof, sessionVersion: binding.sessionVersion } },
      );
    }
    return "wait";
  }

  async reserveAndDialHumanHandoff(
    sessionId: string,
    authority: { capabilityToken: string; leaseEpoch: number },
    signal: AbortSignal,
    timeoutSeconds?: number,
  ): Promise<ReservedHumanHandoffDial> {
    const api = this.handoffApi;
    const carrierChannelId = this.controller.getHandoffCarrierChannel(sessionId);
    if (!carrierChannelId) return { status: "caller_ended" };
    if (!api?.reservePbxHandoff || signal.aborted || !authority.capabilityToken ||
        // A caller who waits with the AI still has the lease of admission: 0.
        !Number.isSafeInteger(authority.leaseEpoch) || authority.leaseEpoch < 0) return { status: "unavailable" };

    if (!await this.retireAgentChannels(sessionId) || signal.aborted) return { status: "unavailable" };
    const held = this.heldDials.get(sessionId);
    if (held) {
      this.heldDials.delete(sessionId);
      return held;
    }
    const recordOrigin = api.recordPbxDialOrigin;
    const agentChannelId = recordOrigin ? randomUUID() : undefined;
    let reservation: PbxHandoffReservation | null;
    try {
      ({ reservation } = await api.reservePbxHandoff(
        sessionId, authority.capabilityToken, carrierChannelId,
        AbortSignal.any([signal, AbortSignal.timeout(8_000)]), agentChannelId,
      ));
    } catch {
      return { status: "unavailable" };
    }
    if (reservation === null) return { status: "unassigned" };
    if (!reservation || reservation.voiceSessionId !== sessionId || reservation.carrierChannelId !== carrierChannelId ||
        reservation.leaseEpoch !== authority.leaseEpoch || reservation.agentChannelId !== agentChannelId ||
        typeof reservation.handoffId !== "string" || !reservation.handoffId ||
        typeof reservation.agentId !== "string" || !reservation.agentId ||
        typeof reservation.endpointName !== "string" ||
        !Number.isSafeInteger(reservation.expectedBridgeAttempt) || reservation.expectedBridgeAttempt < 1 ||
        !Number.isSafeInteger(reservation.expectedSessionVersion) || reservation.expectedSessionVersion < 1) {
      return { status: "unavailable" };
    }
    const boundReservation = Object.freeze({ ...reservation });
    let originatedChannelId: string | undefined;
    const dialled = new AbortController();
    const withdrawn = new AbortController();
    void this.awaitWithdrawal(boundReservation, authority.capabilityToken, AbortSignal.any([signal, dialled.signal]))
      .then((found) => { if (found) withdrawn.abort(); });
    const dial = await this.controller.dialHumanHandoff(
      sessionId, AbortSignal.any([signal, withdrawn.signal]), timeoutSeconds, boundReservation,
      recordOrigin && agentChannelId ? {
        channelId: agentChannelId,
        async recordOrigin(origin, deadline) {
          originatedChannelId = origin.id;
          const proof = {
            carrierChannelId, agentChannelId: origin.id, endpointName: boundReservation.endpointName,
            channelName: origin.name, channelCreatedAt: origin.creationtime,
          };
          for (let attempt = 0; attempt < 2 && !deadline.aborted; attempt++) {
            const receipt = await recordOrigin.call(api, boundReservation, authority.capabilityToken, proof,
              AbortSignal.any([deadline, AbortSignal.timeout(1_500)]),
            ).catch(() => undefined);
            if (receipt?.recorded === true && !deadline.aborted) return true;
          }
          return false;
        },
      } : undefined,
    );
    dialled.abort();
    if (dial.status === "answered") {
      this.reservedAnswers.set(dial.leg, boundReservation);
      return { ...dial, reservation: boundReservation };
    }
    if (dial.status === "busy" || dial.status === "no_answer") this.callbackEligibleAttempts.add(boundReservation);
    const outcome: ReservedHumanHandoffDial = withdrawn.signal.aborted
      ? { status: "withdrawn" }
      : { ...dial, reservation: boundReservation };
    if (dial.status === "caller_ended" || !originatedChannelId ||
        await this.retireAgentChannel(sessionId, originatedChannelId, AGENT_CHANNEL_GONE_SOON_MS) ||
        outcome.status === "withdrawn") return outcome;
    // Keep the reservation in flight, and its outcome, while the recorded
    // agent remains. A later poll reports it once the channel has gone.
    this.heldDials.set(sessionId, outcome);
    return { status: "unassigned" };
  }

  /** Resolves true once the caller no longer waits for this reserved attempt.
   * The AI keeps the call while a phone rings, so a withdrawal is visible in
   * the API only. A read that fails or has nothing new proves nothing. */
  private async awaitWithdrawal(
    reservation: PbxHandoffReservation, capabilityToken: string, signal: AbortSignal,
  ): Promise<boolean> {
    const api = this.handoffApi;
    const { voiceSessionId, carrierChannelId, handoffId, expectedBridgeAttempt } = reservation;
    let seenVersion = reservation.expectedSessionVersion;
    while (api?.getSession && !signal.aborted) {
      try {
        await delay(WAITING_CALLER_CHECK_MS, undefined, { signal, ref: false });
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
        const { session } = await api.getSession(voiceSessionId, deadline);
        if (session.voiceSessionId !== voiceSessionId || session.sessionVersion === seenVersion) continue;
        if (!isWaitingOrPendingHandoffSession(session) || session.leaseEpoch !== reservation.leaseEpoch) return !signal.aborted;
        // The caller spoke, or withdrew and asked again since the last look.
        if (reservation.agentChannelId && api.readRecoverablePbxHandoff) {
          const { binding } = await api.readRecoverablePbxHandoff(
            voiceSessionId, capabilityToken, carrierChannelId, deadline,
          );
          if (binding?.handoffId !== handoffId || binding.expectedBridgeAttempt !== expectedBridgeAttempt) return !signal.aborted;
        }
        seenVersion = session.sessionVersion;
      } catch {
        // Look again: the phone keeps ringing until its own time is over.
      }
    }
    return false;
  }

  /**
   * Rebinds a reserved answered leg after `beginPbxHandoffTakeover` advances
   * `leaseEpoch`, `sessionVersion`, or `bridgeAttempts`, so completion and
   * recovery verify against the post-takeover attempt/epoch instead of the
   * pre-takeover `handoff_wait` snapshot.
   */
  rebindReservedHumanHandoff(
    leg: PbxAnsweredAgentLeg,
    update: {
      leaseEpoch?: number;
      expectedSessionVersion?: number;
      expectedBridgeAttempt?: number;
    },
  ): PbxHandoffReservation | undefined {
    const current = this.reservedAnswers.get(leg);
    if (!current) return undefined;
    const next: PbxHandoffReservation = Object.freeze({
      ...current,
      ...(typeof update.leaseEpoch === "number" &&
      Number.isSafeInteger(update.leaseEpoch) &&
      update.leaseEpoch > 0
        ? { leaseEpoch: update.leaseEpoch }
        : {}),
      ...(typeof update.expectedSessionVersion === "number" &&
      Number.isSafeInteger(update.expectedSessionVersion) &&
      update.expectedSessionVersion > 0
        ? { expectedSessionVersion: update.expectedSessionVersion }
        : {}),
      ...(typeof update.expectedBridgeAttempt === "number" &&
      Number.isSafeInteger(update.expectedBridgeAttempt) &&
      update.expectedBridgeAttempt > 0
        ? { expectedBridgeAttempt: update.expectedBridgeAttempt }
        : {}),
    });
    this.reservedAnswers.set(leg, next);
    return next;
  }

  async collectHandoffCallbackConsent(
    reservation: PbxHandoffReservation,
    prompt: PbxHandoffCallbackPrompt,
    signal: AbortSignal,
  ): Promise<PbxHandoffCallbackConsent | undefined> {
    const { voiceSessionId: sessionId, carrierChannelId } = reservation;
    const { offerId, audioSha256 } = prompt;
    const carrierLegId = this.controller.getHandoffCarrierLeg(sessionId, carrierChannelId);
    const connectionId = this.sessionToConnection.get(sessionId);
    const carrier = connectionId ? this.startedCarrierMedia.get(connectionId) : undefined;
    const socket = connectionId ? this.mediaSockets.get(connectionId) : undefined;
    if (!carrierLegId || !connectionId || !carrier || !socket || signal.aborted ||
        socket.isClearingHandoff || !socket.ensureConnectionCurrent() ||
        this.carrierHandoff.get(connectionId) !== null || !this.callbackEligibleAttempts.has(reservation) ||
        !offerId || prompt.format !== carrier.format || prompt.audio.byteLength === 0 ||
        prompt.audio.byteLength > 1024 * 1024 || prompt.audio.byteLength % carrier.optimalFrameSize !== 0) return;
    const audio = Uint8Array.from(prompt.audio);
    if (createHash("sha256").update(audio).digest("hex") !== audioSha256) return;
    this.callbackEligibleAttempts.delete(reservation);
    const closed = new AbortController();
    const deadline = AbortSignal.any([signal, closed.signal, AbortSignal.timeout(24_000)]);
    const stillOwnsSocket = () => this.sessionToConnection.get(sessionId) === connectionId &&
      this.mediaSockets.get(connectionId) === socket && this.carrierHandoff.get(connectionId) === null &&
      this.controller.getHandoffCarrierLeg(sessionId, carrierChannelId) === carrierLegId;
    const current = () => !deadline.aborted && stillOwnsSocket();
    const close = (event: { sessionId?: string }) => {
      if (event.sessionId === sessionId) closed.abort();
    };
    const events: PbxCarrierDtmfEvent[] = [];
    let nextInput: (() => void) | undefined;
    const capture = (input: PbxCarrierDtmfEvent) => {
      if (input.sessionId !== sessionId || input.carrierChannelId !== carrierChannelId ||
          input.carrierLegId !== carrierLegId || (input.digit !== "1" && input.digit !== "2")) return;
      if (events.length >= 16) events.shift();
      events.push(input);
      nextInput?.();
    };
    this.on("media.closed", close);
    this.on("call.carrier_dtmf", capture);
    let fence: PbxPlaybackFence | undefined;
    let played = false;
    try {
      socket.flush();
      fence = socket.capturePlaybackFence();
      const playbackDeadline = AbortSignal.any([deadline, AbortSignal.timeout(12_000)]);
      for (let offset = 0; offset < audio.length; offset += carrier.optimalFrameSize) {
        if (!current()) return;
        await this.sendCallbackPromptFrame(socket, audio.subarray(offset, offset + carrier.optimalFrameSize), playbackDeadline, fence);
      }
      const marker = await socket.awaitPlaybackBoundary(fence, playbackDeadline);
      const observation = await this.controller.observeRecordingNoticeTime(sessionId, carrierLegId, playbackDeadline);
      if (!current() || !socket.isPlaybackFenceCurrent(fence) || !observation.asteriskId) return;
      played = true;
      const answerDeadline = AbortSignal.any([deadline, AbortSignal.timeout(12_000)]);
      const afterPrompt = () => events.find((input) => input.asteriskId === observation.asteriskId &&
        Date.parse(input.occurredAt) - input.durationMs > Date.parse(observation.occurredAt));
      const answer = afterPrompt() ?? await new Promise<PbxCarrierDtmfEvent | undefined>((resolve) => {
        if (answerDeadline.aborted) return resolve(undefined);
        const abort = () => resolve(undefined);
        answerDeadline.addEventListener("abort", abort, { once: true });
        nextInput = () => {
          const input = afterPrompt();
          if (!input) return;
          answerDeadline.removeEventListener("abort", abort);
          resolve(input);
        };
      });
      if (answer?.digit === "1" && current() && socket.isPlaybackFenceCurrent(fence) && !answerDeadline.aborted) {
        return { offerId, audioSha256, playback: { ...marker, ...observation }, input: answer };
      }
    } catch {
      // Incomplete playback or an unverified input cannot authorise callback.
    } finally {
      this.off("media.closed", close);
      this.off("call.carrier_dtmf", capture);
      if (!played && fence && stillOwnsSocket() && socket.isPlaybackFenceCurrent(fence)) {
        try { socket.flush(); } catch { /* The transport already closed. */ }
      }
    }
  }

  private async sendCallbackPromptFrame(
    socket: ExternalMediaSocket,
    frame: Uint8Array,
    signal: AbortSignal,
    fence?: PbxPlaybackFence,
  ): Promise<void> {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        signal.removeEventListener("abort", abort);
        if (error) reject(error); else resolve();
      };
      const abort = () => finish(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        socket.sendAudio(frame, () => finish(), () => finish(new Error("pbx_callback_prompt_frame_discarded")), fence);
      } catch (error) {
        finish(error);
      }
    });
  }

  verifyHumanHandoffLeg(leg: PbxAnsweredAgentLeg, signal: AbortSignal): Promise<boolean> {
    return this.controller.verifyHumanHandoffLeg(leg, signal);
  }

  /** Connect the relay's media, then join the agent and the relay in their
   * own bridge. The relay stays unready until `prepareHumanHandoffMedia` has
   * checked its greeting, so neither party is forwarded yet. */
  prepareHumanHandoffBridge(leg: PbxAnsweredAgentLeg, signal: AbortSignal): Promise<PbxPreparedAgentBridge | undefined> {
    return this.controller.prepareHumanHandoffBridge(leg, signal, (relay) => this.openHandoffRelay(leg, relay, signal));
  }

  /** Verify the relay's own media connection before a caller can authorize
   * forwarding. During preparation carrier and agent audio stay isolated. */
  async prepareHumanHandoffMedia(
    leg: PbxAnsweredAgentLeg,
    signal: AbortSignal,
  ): Promise<PbxPreparedAgentBridge | undefined> {
    const carrierConnectionId = this.sessionToConnection.get(leg.sessionId);
    const carrier = carrierConnectionId ? this.startedCarrierMedia.get(carrierConnectionId) : undefined;
    if (signal.aborted || !carrier || !this.mediaSockets.has(carrier.connectionId)) return;
    const prepared = await this.prepareHumanHandoffBridge(leg, signal);
    if (!prepared) return;

    const relay = this.handoffMedia.get(prepared.relayConnectionId);
    const isCurrent = () => relay?.prepared === prepared && !relay.deadline.aborted &&
      this.handoffMedia.get(prepared.relayConnectionId) === relay &&
      this.startedCarrierMedia.get(carrier.connectionId) === carrier &&
      this.sessionToConnection.get(leg.sessionId) === carrier.connectionId;
    if (relay && await relay.greeted && isCurrent() &&
        await this.controller.verifyPreparedHumanHandoffBridge(leg, prepared, relay.deadline) && isCurrent()) {
      relay.ready = true;
      return prepared;
    }
    relay?.close();
    await this.discardHumanHandoffLeg(leg);
    return undefined;
  }

  /** Open the media of a relay that ARI has created but not yet started. The
   * agent leg calls this while it waits for the relay's StasisStart, and the
   * relay closes with that leg if any later step fails. */
  private openHandoffRelay(leg: PbxAnsweredAgentLeg, prepared: PbxPreparedAgentBridge, signal: AbortSignal): boolean {
    const id = prepared.relayConnectionId;
    const carrierConnectionId = this.sessionToConnection.get(leg.sessionId);
    const carrierSocket = carrierConnectionId ? this.mediaSockets.get(carrierConnectionId) : undefined;
    const deadline = AbortSignal.any([signal, prepared.ended, AbortSignal.timeout(8_000)]);
    if (deadline.aborted || !carrierConnectionId || !carrierSocket ||
        this.mediaSockets.has(id) || this.handoffMedia.has(id)) return false;

    let finishHandshake!: (ready: boolean) => void;
    const greeted = new Promise<boolean>((resolve) => { finishHandshake = resolve; });
    let acceptedGreeting = false;
    let closed = false;
    const close = (relayLost = false) => {
      if (closed) return;
      closed = true;
      this.handoffMedia.delete(id);
      const wasActive = this.carrierHandoff.get(carrierConnectionId) === relay;
      const reason: unknown = prepared.ended.reason;
      if (wasActive) {
        this.carrierHandoff.set(carrierConnectionId, null);
        try {
          carrierSocket.flushForHandoff();
        } catch {
          // A lost carrier socket has already discarded the transport.
        }
        if (reason === "agent_ended" || reason === "caller_ended") {
          void this.publishHandoffDrop(relay, reason === "agent_ended" ? "agent" : "caller");
        }
      }
      prepared.ended.removeEventListener("abort", end);
      deadline.removeEventListener("abort", expire);
      finishHandshake(false);
      try {
        relay.socket?.close();
      } catch {
        // ARI cleanup still owns the relay if closing its WebSocket fails.
      } finally {
        const cleanup = this.discardHumanHandoffLeg(leg);
        if (wasActive && relayLost && relay.completion && reason !== "agent_ended" && reason !== "caller_ended") {
          void this.reconcileLostHandoffRelay(relay, cleanup);
        } else if (!wasActive && relay.completionStarted && !this.handoffLifetime.signal.aborted) {
          void this.reconcileRetiredHandoff(relay, cleanup, reason === "caller_ended" ? "caller" : "agent");
        }
      }
    };
    const end = () => close();
    // The deadline covers preparation only. A ready relay lasts until its leg ends.
    const expire = () => { if (!relay.ready) close(); };
    const relay: HandoffRelay = {
      leg, prepared, carrierConnectionId, frameSize: 0, greeted, deadline,
      ready: false, activating: false, close,
    };
    this.handoffMedia.set(id, relay);
    prepared.ended.addEventListener("abort", end, { once: true });
    deadline.addEventListener("abort", expire, { once: true });
    try {
      relay.socket = new ExternalMediaSocket(
        id,
        this.mediaSocketFactory(new URL(`/media/${id}`, this.config.ariWsBaseUrl).toString()),
        {
          handleExternalMediaTextFrame: (_, text) => {
            if (isMediaXoff(text)) return { kind: "xoff" };
            if (isMediaXon(text)) return { kind: "xon" };
            const greeting = parseMediaStartFrame(text);
            const carrier = this.startedCarrierMedia.get(carrierConnectionId);
            if (acceptedGreeting || !greeting || !carrier || greeting.connectionId !== id ||
                greeting.channel !== prepared.relayChannelName || greeting.format !== carrier.format ||
                greeting.ptimeMs !== carrier.ptimeMs || greeting.optimalFrameSize !== carrier.optimalFrameSize ||
                greeting.optimalFrameSize !== greeting.ptimeMs * 8 ||
                validateMediaStartAgainstCarrierContract(greeting).length > 0) {
              close();
              return { kind: "rejected", reason: "handoff_relay_media_mismatch" };
            }
            acceptedGreeting = true;
            relay.frameSize = greeting.optimalFrameSize;
            return { kind: "media_start", sessionId: leg.sessionId, optimalFrameSize: greeting.optimalFrameSize };
          },
        },
        {
          onReady: () => finishHandshake(true),
          onInboundAudio: (_, chunk) => {
            if (this.carrierHandoff.get(carrierConnectionId) === relay) {
              this.forwardHandoffAudio(relay, carrierSocket, chunk);
            }
          },
          onClosed: () => close(true),
        },
      );
      if (closed) relay.socket.close();
    } catch {
      close();
    }
    return !closed;
  }

  /** Recheck the exact ARI bridge and fence AI output before reporting the
   * reserved handoff as connected to the durable owner service. */
  async completeReservedHumanHandoff(
    leg: PbxAnsweredAgentLeg,
    prepared: PbxPreparedAgentBridge,
    coordinatorCapability: string,
    signal: AbortSignal,
  ): Promise<{ sessionVersion: number; leaseEpoch: number } | undefined> {
    const api = this.handoffApi;
    const reservation = this.reservedAnswers.get(leg);
    const relay = this.handoffMedia.get(prepared.relayConnectionId);
    if (!api?.completePbxHandoff || !api.preparePbxHandoffCompletion || !coordinatorCapability || !reservation || !relay?.ready ||
        relay.leg !== leg || relay.prepared !== prepared || relay.completing ||
        signal.aborted || prepared.ended.aborted) return;
    if (relay.completion) return relay.completion;
    const carrierId = relay.carrierConnectionId;
    const carrier = this.mediaSockets.get(carrierId);
    if (!carrier || this.carrierHandoff.get(carrierId)) return;

    const deadline = AbortSignal.any([signal, prepared.ended, AbortSignal.timeout(8_000)]);
    const isCurrent = () => !deadline.aborted &&
      this.handoffMedia.get(prepared.relayConnectionId) === relay && this.mediaSockets.get(carrierId) === carrier &&
      this.sessionToConnection.get(leg.sessionId) === carrierId;
    relay.completing = true;
    try {
      if (!await this.controller.verifyPreparedHumanHandoffBridge(leg, prepared, deadline) || !isCurrent()) return;
      this.carrierHandoff.set(carrierId, null);
      carrier.flushForHandoff();
      const proof = handoffBridgeProof(leg, prepared, reservation.endpointName);
      const command = {
        expectedBridgeAttempt: reservation.expectedBridgeAttempt,
        expectedSessionVersion: reservation.expectedSessionVersion,
        agentId: reservation.agentId,
        proof,
      };
      relay.completionStarted = true;
      for (let attempt = 0; attempt < 2 && isCurrent(); attempt++) {
        const receipt = await api.preparePbxHandoffCompletion(
          leg.sessionId, reservation.handoffId, coordinatorCapability, command,
          AbortSignal.any([deadline, AbortSignal.timeout(1_500)]),
        ).catch(() => undefined);
        if (receipt?.prepared === true) {
          relay.preparationAcknowledged = true;
          break;
        }
      }
      if (!relay.preparationAcknowledged || !isCurrent() ||
          !await this.controller.verifyPreparedHumanHandoffBridge(leg, prepared, deadline) || !isCurrent()) return;
      const writeDeadline = AbortSignal.any([deadline, AbortSignal.timeout(4_000)]);
      const acknowledged = await api.completePbxHandoff(
        leg.sessionId, reservation.handoffId, coordinatorCapability, command, writeDeadline,
      ).catch(() => undefined);
      if (!isCurrent()) return;
      const completion = acknowledged?.sessionVersion === reservation.expectedSessionVersion + 1 &&
        acknowledged.leaseEpoch === reservation.leaseEpoch + 1
        ? acknowledged
        : await this.recoverCommittedPbxHandoff(reservation, proof, deadline);
      if (!completion || !isCurrent()) return;
      relay.completion = Object.freeze({ ...completion });
      return relay.completion;
    } catch {
      return;
    } finally {
      relay.completing = false;
    }
  }

  private async recoverCommittedPbxHandoff(
    reservation: PbxHandoffReservation,
    proof: CompletePbxHandoffCommand["proof"],
    signal: AbortSignal,
    waits: readonly number[] = [0, 125, 250],
  ): Promise<{ sessionVersion: number; leaseEpoch: number } | undefined> {
    // A lost write response can be followed by a stale read or a temporary
    // read failure. Recheck the same proof within the live relay's deadline.
    for (const waitMs of waits) {
      if (waitMs > 0) await delay(waitMs, undefined, { signal, ref: false });
      signal.throwIfAborted();
      const readDeadline = AbortSignal.any([signal, AbortSignal.timeout(1_500)]);
      const completion = await this.readCommittedPbxHandoff(reservation, proof, readDeadline)
        .catch(() => undefined);
      if (completion && !readDeadline.aborted) return completion;
    }
  }

  private async readCommittedPbxHandoff(
    reservation: PbxHandoffReservation,
    proof: CompletePbxHandoffCommand["proof"],
    signal: AbortSignal,
  ): Promise<{ sessionVersion: number; leaseEpoch: number } | undefined> {
    const api = this.handoffApi;
    if (!api?.getSession || !api.issueCapability) return;
    const { session } = await api.getSession(reservation.voiceSessionId, signal);
    if (session.voiceSessionId !== reservation.voiceSessionId || session.controlOwner !== "human" ||
        session.dialogState !== "human_controlled" || session.mediaState !== "active" ||
        session.leaseEpoch !== reservation.leaseEpoch + 1 || signal.aborted) return;
    // The old coordinator capability is fenced as soon as the write commits.
    const capability = await api.issueCapability({
      voiceSessionId: session.voiceSessionId, resourceScopeId: session.resourceScopeId,
      routeProfileVersion: session.routeProfileVersion, leaseEpoch: session.leaseEpoch, scopes: ["session_execute"],
    }, signal);
    signal.throwIfAborted();
    const owner = await api.verifyPbxHandoffOwner(session.voiceSessionId, reservation.handoffId, capability.token, {
      agentId: reservation.agentId, expectedBridgeAttempt: reservation.expectedBridgeAttempt,
      carrierChannelId: proof.carrierChannelId, proof,
    }, signal);
    if (Number.isSafeInteger(owner?.sessionVersion) && owner.sessionVersion >= reservation.expectedSessionVersion + 1) {
      return { sessionVersion: owner.sessionVersion, leaseEpoch: session.leaseEpoch };
    }
  }

  /** Fence provider traffic before asking the API for the committed human
   * owner. Keep the original carrier bridge and recording feed in place. */
  async activateHumanHandoffMedia(
    leg: PbxAnsweredAgentLeg,
    prepared: PbxPreparedAgentBridge,
    binding: PbxHandoffOwnerBinding,
    signal: AbortSignal,
  ): Promise<{ sessionVersion: number } | undefined> {
    const verifier = this.handoffApi;
    const id = prepared.relayConnectionId;
    const relay = this.handoffMedia.get(id);
    if (!verifier || !relay?.ready || relay.prepared !== prepared || relay.leg !== leg ||
        relay.activating || (this.reservedAnswers.has(leg) && !relay.completion) ||
        signal.aborted || prepared.ended.aborted) return;
    const carrierConnectionId = relay.carrierConnectionId;
    const carrier = this.mediaSockets.get(carrierConnectionId);
    if (!carrier || this.carrierHandoff.get(carrierConnectionId)) return;

    const deadline = AbortSignal.any([signal, prepared.ended, AbortSignal.timeout(8_000)]);
    const isCurrent = () => !deadline.aborted && this.handoffMedia.get(id) === relay &&
      this.mediaSockets.get(carrierConnectionId) === carrier &&
      this.sessionToConnection.get(leg.sessionId) === carrierConnectionId;
    relay.activating = true;
    this.carrierHandoff.set(carrierConnectionId, null);
    try {
      carrier.flushForHandoff();
      const reservation = this.reservedAnswers.get(leg);
      const owner = await verifier.verifyPbxHandoffOwner(leg.sessionId, binding.handoffId, binding.capabilityToken, {
        agentId: binding.agentId,
        expectedBridgeAttempt: binding.expectedBridgeAttempt,
        carrierChannelId: leg.carrierChannelId,
        ...(reservation ? { proof: handoffBridgeProof(leg, prepared, reservation.endpointName) } : {}),
      }, deadline);
      if (!isCurrent() || !Number.isSafeInteger(owner?.sessionVersion) || owner.sessionVersion < 1) return;
      if (!await this.controller.claimPreparedHumanHandoffBridge(leg, prepared, deadline) || !isCurrent()) return;
      this.carrierHandoff.set(carrierConnectionId, relay);
      return owner;
    } catch {
      return;
    } finally {
      if (this.carrierHandoff.get(carrierConnectionId) !== relay) relay.close();
    }
  }

  async bindPbxCarrierRecovery(sessionId: string, capabilityToken: string, signal: AbortSignal): Promise<void> {
    const api = this.handoffApi;
    const connectionId = this.sessionToConnection.get(sessionId);
    if (!this.config.recoverDetachedCarriers || !api?.bindPbxCarrierRecovery || !connectionId ||
        this.carrierRecoveryTracked.has(connectionId) || signal.aborted) return;
    const deadline = AbortSignal.any([signal, this.handoffLifetime.signal, AbortSignal.timeout(3_000)]);
    try {
      const proof = await this.controller.readPbxCarrierRecoveryBinding(sessionId, deadline);
      if (!proof || deadline.aborted || this.sessionToConnection.get(sessionId) !== connectionId) return;
      const result = await api.bindPbxCarrierRecovery(sessionId, capabilityToken, proof, deadline);
      if (result.bound && this.sessionToConnection.get(sessionId) === connectionId) this.carrierRecoveryTracked.add(connectionId);
    } catch {
      // The call's live recovery ports can continue during a tracking outage.
    }
  }

  private async sweepDetachedPbxCarriers(signal: AbortSignal): Promise<void> {
    const api = this.handoffApi;
    if (!api?.listPbxCarrierRecovery) return;
    let after: string | null = null;
    let priorInstance: AriInstanceIdentity | undefined;
    try {
      await delay(250, undefined, { signal, ref: false });
      while (!signal.aborted) {
        let nextPollMs = 20_000;
        try {
          const readSignal = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
          const instance = await this.controller.readAsteriskInstance(readSignal);
          if (instance && !readSignal.aborted) {
            if (!priorInstance || priorInstance.entityId !== instance.entityId || priorInstance.startedAt !== instance.startedAt ||
                priorInstance.nodeName !== instance.nodeName) after = null;
            const page = await api.listPbxCarrierRecovery(instance, after, readSignal);
            priorInstance = instance;
            for (const candidate of page.candidates) {
              if (signal.aborted) return;
              await this.recoverUnattachedPbxCarrier(candidate.voiceSessionId, candidate.proof, instance, signal);
            }
            after = page.nextHandoffId;
            if (after) nextPollMs = 250;
          }
        } catch {
          // Retry the same page at the regular polling interval after a read failure.
        }
        await delay(nextPollMs, undefined, { signal, ref: false });
      }
    } catch {
      // A shutdown signal wakes the loop and stops any additional reads.
    }
  }

  private async recoverUnattachedPbxCarrier(
    sessionId: string, proof: PbxCarrierRecoveryProof, instance: AriInstanceIdentity, signal: AbortSignal,
  ): Promise<void> {
    if (!sessionId || !proof?.carrierChannelId || !proof.instance ||
        !canRecoverCarrierOnPbxInstance(proof.instance, instance, proof.channelCreatedAt) ||
        this.sessionToConnection.has(sessionId) || this.pendingCarrierClosures.has(sessionId)) return;
    await this.closeEndedPendingHandoff({
      sessionId, carrierChannelId: proof.carrierChannelId, carrierLegId: proof.carrierLegId,
      occurredAt: new Date().toISOString(),
    }, { proof, observedInstance: instance }, signal);
  }

  private async closeEndedPendingHandoff(
    { sessionId, ...evidence }: PbxCarrierEnded,
    recovery?: { proof: PbxCarrierRecoveryProof; observedInstance: AriInstanceIdentity },
    outerSignal = this.handoffLifetime.signal,
  ): Promise<void> {
    const api = this.handoffApi;
    if (!api?.getSession || !api.issueCapability || !api.closePbxHandoffCarrier ||
        this.handoffLifetime.signal.aborted || this.pendingCarrierClosures.has(sessionId)) return;
    const deadline = AbortSignal.any([this.handoffLifetime.signal, outerSignal, AbortSignal.timeout(8_000)]);
    this.pendingCarrierClosures.add(sessionId);
    try {
      for (const waitMs of [0, 200, 450]) {
        if (waitMs > 0) await delay(waitMs, undefined, { signal: deadline, ref: false });
        const signal = AbortSignal.any([deadline, AbortSignal.timeout(2_000)]);
        try {
          if (recovery && !await this.isCurrentPbxCarrierRecovery(sessionId, recovery.observedInstance, signal)) return;
          if (!await this.controller.verifyHandoffChannelGone(evidence.carrierChannelId, signal)) continue;
          const { session } = await api.getSession(sessionId, signal);
          const pending = isWaitingOrPendingHandoffSession(session);
          const human = recovery && session.dialogState === "human_controlled" && session.controlOwner === "human";
          // No human was asked for yet, but that request may still be on its
          // way. The API saves the hangup and settles the request itself.
          const unqueued = !recovery && session.controlOwner === "ai" && session.conversationMode === "active" &&
            session.dialogState !== "handoff_wait" && session.dialogState !== "closed";
          // Only a call with attached media gets here without `recovery`, so
          // `connecting` is a call that has written nothing since, or one
          // that was already waiting before #4418.
          const attached = session.mediaState === "active" || (!recovery && session.mediaState === "connecting");
          if (session.voiceSessionId !== sessionId || !attached || (!pending && !human && !unqueued)) return;
          const capability = await api.issueCapability({
            voiceSessionId: sessionId, resourceScopeId: session.resourceScopeId,
            routeProfileVersion: session.routeProfileVersion, leaseEpoch: session.leaseEpoch, scopes: ["session_execute"],
          }, signal);
          if (!await this.controller.verifyHandoffChannelGone(evidence.carrierChannelId, signal) || signal.aborted) continue;
          if (recovery && !await this.isCurrentPbxCarrierRecovery(sessionId, recovery.observedInstance, signal)) return;
          const result = await api.closePbxHandoffCarrier(
            sessionId, capability.token, {
              ...evidence,
              ...(recovery ? { recovery: recovery.proof, observedInstance: recovery.observedInstance } : {}),
            }, signal,
          );
          if (result.sessionClosed || unqueued) return;
        } catch {
          // The current lease and exact carrier are checked again after any lost reply.
        }
      }
    } catch {
      // The gateway shutdown signal cancels this bounded reconciliation.
    } finally {
      this.pendingCarrierClosures.delete(sessionId);
    }
  }

  private async isCurrentPbxCarrierRecovery(
    sessionId: string, expectedInstance: AriInstanceIdentity, signal: AbortSignal,
  ): Promise<boolean> {
    const observed = await this.controller.readAsteriskInstance(signal);
    return !signal.aborted && !this.sessionToConnection.has(sessionId) &&
      observed?.entityId === expectedInstance.entityId && observed?.startedAt === expectedInstance.startedAt &&
      observed?.nodeName === expectedInstance.nodeName;
  }

  private async reconcileLostHandoffRelay(relay: HandoffRelay, cleanup: Promise<void>): Promise<void> {
    try {
      await cleanup;
      if (this.sessionToConnection.get(relay.leg.sessionId) !== relay.carrierConnectionId) return;
      await this.publishHandoffDrop(relay, "agent");
    } catch (error) {
      this.emit("handoff.drop_error", error);
    }
  }

  /** A completion can commit after its local relay has already been
   * released. Verify that exact attempt and a fresh ARI loss before
   * returning ownership to the queue or closing an ended caller. */
  private async reconcileRetiredHandoff(
    relay: HandoffRelay, cleanup: Promise<void>, endedLeg: "caller" | "agent",
  ): Promise<void> {
    const reservation = this.reservedAnswers.get(relay.leg);
    if (!reservation) return;
    const deadline = AbortSignal.any([this.handoffLifetime.signal, AbortSignal.timeout(8_000)]);
    const { leg, prepared } = relay;
    let onAbort: (() => void) | undefined;
    this.pendingRetiredHandoffs.add(relay);
    try {
      const aborted = new Promise<void>((resolve) => {
        onAbort = resolve;
        deadline.addEventListener("abort", onAbort, { once: true });
      });
      if (deadline.aborted) return;
      await Promise.race([cleanup, aborted]);
      if (deadline.aborted) return;
      const verifyEnded = async () => endedLeg === "caller"
        ? this.controller.verifyHandoffCarrierGone(leg, deadline)
        : this.sessionToConnection.get(leg.sessionId) === relay.carrierConnectionId &&
          this.controller.verifyHandoffAgentGone(leg, deadline);
      if (!await verifyEnded() || deadline.aborted) return;
      const proof = handoffBridgeProof(leg, prepared, reservation.endpointName);
      const readback = AbortSignal.any([deadline, AbortSignal.timeout(4_000)]);
      let completion = relay.completion ??
        await this.recoverCommittedPbxHandoff(reservation, proof, readback, [0, 250, 500, 1_000])
          .catch(() => undefined);
      if (!completion && endedLeg === "agent") {
        for (let attempt = 0; attempt < 2 && !deadline.aborted; attempt++) {
          if (!await verifyEnded() || deadline.aborted) return;
          // A locked dial failure and bridge completion compete for the same
          // attempt. A missing response from either write calls for readback.
          const retired = await this.retireUncommittedPbxHandoff(
            reservation, relay.preparationAcknowledged ? proof : undefined, deadline,
          ).catch(() => false);
          if (retired) {
            if (await verifyEnded() && !deadline.aborted)
              this.emit("handoff.attempt_retired", { sessionId: leg.sessionId });
            return;
          }
          completion = await this.readCommittedPbxHandoff(
            reservation, proof, AbortSignal.any([deadline, AbortSignal.timeout(1_500)]),
          ).catch(() => undefined);
          if (completion) break;
        }
      }
      if (!completion || deadline.aborted || !await verifyEnded()) return;
      relay.completion = Object.freeze({ ...completion });
      await this.publishHandoffDrop(relay, endedLeg, deadline);
    } catch {
      if (!deadline.aborted) this.emit("handoff.drop_error", new Error("PBX retired handoff reconciliation failed"));
    } finally {
      if (onAbort) deadline.removeEventListener("abort", onAbort);
      this.pendingRetiredHandoffs.delete(relay);
    }
  }

  private async retireUncommittedPbxHandoff(
    reservation: PbxHandoffReservation,
    proof: CompletePbxHandoffCommand["proof"] | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    const api = this.handoffApi;
    if (!api?.getSession || !api.issueCapability || !api.reportPbxDialFailure) return false;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    const { voiceSessionId, carrierChannelId, leaseEpoch } = reservation;
    const { session } = await api.getSession(voiceSessionId, deadline);
    if (session.voiceSessionId !== voiceSessionId ||
        (session.controlOwner !== "coordinator" && session.controlOwner !== "handoff") ||
        session.mediaState !== "active" || session.dialogState !== "handoff_pending" ||
        session.leaseEpoch !== leaseEpoch || session.sessionVersion !== reservation.expectedSessionVersion ||
        deadline.aborted ||
        !await this.controller.verifyHandoffCarrierConnected(voiceSessionId, carrierChannelId, deadline)) return false;
    const capability = await api.issueCapability({
      voiceSessionId, resourceScopeId: session.resourceScopeId,
      routeProfileVersion: session.routeProfileVersion, leaseEpoch, scopes: ["session_execute"],
    }, deadline);
    deadline.throwIfAborted();
    const receipt = await api.reportPbxDialFailure(
      reservation, capability.token, "agent_ended", deadline,
      proof ? { prepared: { proof, sessionVersion: reservation.expectedSessionVersion } } : undefined,
    );
    return !deadline.aborted && receipt.status === "unanswered";
  }

  private async publishHandoffDrop(
    relay: HandoffRelay, endedLeg: "caller" | "agent",
    deadline = AbortSignal.any([this.handoffLifetime.signal, AbortSignal.timeout(8_000)]),
  ): Promise<void> {
    const reservation = this.reservedAnswers.get(relay.leg);
    const api = this.handoffApi;
    if (!reservation || !relay.completion || !api?.reportPbxHandoffDrop || !api.getSession || !api.issueCapability) return;
    const { leg, prepared } = relay;
    if (deadline.aborted) return;
    let redispatched = false;
    try {
      // This report gives the caller back to the AI or to the queue, so the
      // phone must have gone even if only its relay was lost.
      if (endedLeg === "agent" && (!await this.retireHumanHandoffLeg(leg) ||
          !await this.controller.verifyHandoffCarrierConnected(leg.sessionId, leg.carrierChannelId, deadline))) return;
      const { session } = await api.getSession(leg.sessionId, deadline);
      if (session.voiceSessionId !== leg.sessionId || session.controlOwner !== "human" ||
          session.leaseEpoch !== relay.completion.leaseEpoch) return;
      const capability = await api.issueCapability({
        voiceSessionId: leg.sessionId, resourceScopeId: session.resourceScopeId,
        routeProfileVersion: session.routeProfileVersion, leaseEpoch: session.leaseEpoch,
        scopes: ["session_execute"],
      }, deadline);
      deadline.throwIfAborted();
      const proof = handoffBridgeProof(leg, prepared, reservation.endpointName);
      const result = await this.writePbxHandoffDrop(
        reservation, capability.token, proof, endedLeg, session.leaseEpoch, deadline,
      );
      if (result?.redispatched && this.sessionToConnection.get(leg.sessionId) === relay.carrierConnectionId &&
          await this.controller.verifyHandoffCarrierConnected(leg.sessionId, leg.carrierChannelId, deadline)) {
        redispatched = true;
        this.emit("handoff.redispatched", { sessionId: leg.sessionId });
      }
    } catch (error) {
      this.emit("handoff.drop_error", error);
    } finally {
      // Polling stopped when this call connected. Without a report the caller
      // is left with nobody, so the owner has to be read again.
      if (endedLeg === "agent" && !redispatched &&
          this.sessionToConnection.get(leg.sessionId) === relay.carrierConnectionId) {
        this.emit("handoff.recovery_needed", { sessionId: leg.sessionId });
      }
    }
  }

  private async writePbxHandoffDrop(
    reservation: PbxHandoffAttempt,
    token: string,
    proof: CompletePbxHandoffCommand["proof"],
    endedLeg: "caller" | "agent",
    leaseEpoch: number,
    deadline: AbortSignal,
  ) {
    const writeDeadline = endedLeg === "agent"
      ? AbortSignal.any([deadline, AbortSignal.timeout(4_000)])
      : deadline;
    return this.handoffApi?.reportPbxHandoffDrop?.(reservation, token, proof, endedLeg, writeDeadline)
      .catch(async (error: unknown) => {
        if (endedLeg !== "agent" || !await this.readPbxAgentDrop(reservation, proof, leaseEpoch, deadline)) throw error;
        return { redispatched: true, sessionClosed: false };
      });
  }

  private async readPbxAgentDrop(
    reservation: PbxHandoffAttempt,
    proof: CompletePbxHandoffCommand["proof"],
    priorLeaseEpoch: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const api = this.handoffApi;
    if (!api?.getSession || !api.issueCapability || !api.verifyPbxAgentDrop) return false;
    const { session } = await api.getSession(reservation.voiceSessionId, signal);
    if (
      session.voiceSessionId !== reservation.voiceSessionId ||
      !isWaitingOrPendingHandoffSession(session) || session.mediaState !== "active" ||
      session.leaseEpoch !== priorLeaseEpoch + 1 || signal.aborted
    ) return false;
    const capability = await api.issueCapability({
      voiceSessionId: session.voiceSessionId, resourceScopeId: session.resourceScopeId,
      routeProfileVersion: session.routeProfileVersion, leaseEpoch: session.leaseEpoch, scopes: ["session_execute"],
    }, signal);
    const receipt = await api.verifyPbxAgentDrop(reservation, capability.token, proof, priorLeaseEpoch, signal);
    return receipt?.redispatched === true && !signal.aborted;
  }

  discardHumanHandoffLeg(leg: PbxAnsweredAgentLeg): Promise<void> {
    if (this.sessionToConnection.has(leg.sessionId)) this.noteRetiringAgentChannel(leg.sessionId, leg.agentChannelId);
    return this.controller.discardHumanHandoffLeg(leg);
  }

  /** Ends this attempt's phone, relay and bridge. Resolves false if ARI still
   * lists the phone after the time one round may take. */
  async retireHumanHandoffLeg(leg: PbxAnsweredAgentLeg): Promise<boolean> {
    await this.discardHumanHandoffLeg(leg);
    return this.retireAgentChannel(leg.sessionId, leg.agentChannelId);
  }

  get status(): PbxGatewayStatus {
    return {
      ariConnected: this.eventStream.connected,
      activeCarrierCalls: this.controller.activeCarrierCalls,
      draining: this.controller.isDraining,
      pendingCarrierWork:
        this.controller.hasPendingDrainWork ||
        this.pendingRetiredHandoffs.size > 0 ||
        this.pendingCarrierClosures.size > 0,
    };
  }

  start(): void {
    this.eventStream.connect();
    if (this.config.recoverDetachedCarriers && !this.carrierRecoveryRunning) {
      this.carrierRecoveryRunning = true;
      void this.sweepDetachedPbxCarriers(this.handoffLifetime.signal);
    }
  }

  /** Prevent new calls while retaining the ARI stream for admitted carriers. */
  async drain(timeoutMs: number, hasPendingPersistence: () => boolean): Promise<boolean> {
    this.controller.beginDrain();
    const deadline = performance.now() + timeoutMs;
    const cleanupReserveMs =
      timeoutMs > 0 ? Math.min(150, Math.ceil(timeoutMs * 0.65)) : 0;
    const cleanupAt = deadline - cleanupReserveMs;
    let forcedSetupAbort = false;
    let pendingSetupAbort: Promise<void> | undefined;
    while (
      this.controller.hasPendingDrainWork ||
      this.pendingRetiredHandoffs.size > 0 ||
      this.pendingCarrierClosures.size > 0 ||
      hasPendingPersistence()
    ) {
      const now = performance.now();
      const remainingMs = deadline - now;
      if (remainingMs <= 0) return true;
      if (
        !forcedSetupAbort &&
        cleanupReserveMs > 0 &&
        now >= cleanupAt &&
        this.controller.hasUnattachedSetupCalls
      ) {
        forcedSetupAbort = true;
        pendingSetupAbort = this.controller.abortUnattachedCallsForDrain();
        this.reconcileInvalidatedMediaSockets();
      }
      if (pendingSetupAbort) {
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        const settled = await Promise.race([
          pendingSetupAbort.then(() => true),
          new Promise<false>((resolve) => {
            deadlineTimer = setTimeout(() => resolve(false), remainingMs);
          }),
        ]).finally(() => {
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        });
        if (!settled) return true;
        pendingSetupAbort = undefined;
        continue;
      }
      const waitMs =
        !forcedSetupAbort &&
        cleanupReserveMs > 0 &&
        this.controller.hasUnattachedSetupCalls
          ? Math.min(25, Math.max(1, cleanupAt - now))
          : Math.min(25, remainingMs);
      await delay(waitMs);
    }
    return forcedSetupAbort;
  }

  stop(): void {
    this.handoffLifetime.abort();
    this.controller.cancelHumanHandoffs();
    const stoppableController: {
      cancelHumanHandoffs(): void;
      stop?: () => void;
    } = this.controller;
    stoppableController.stop?.();
    for (const relay of this.handoffMedia.values()) relay.close();
    this.eventStream.close();
    for (const socket of this.mediaSockets.values()) socket.close();
    this.mediaSockets.clear();
    this.sessionToConnection.clear();
    this.unendedSessionChannels.clear();
    this.startedCarrierMedia.clear();
    this.controllerBackedConnections.clear();
    this.carrierHandoff.clear();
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
  handoffApi?: PbxHandoffApi,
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
      recoverDetachedCarriers: true,
      handoffAgentEndpointName: env.VOICE_PBX_HANDOFF_AGENT_ENDPOINT_NAME?.trim(),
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
    handoffApi,
  );
}
