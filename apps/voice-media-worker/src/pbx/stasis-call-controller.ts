import { EventEmitter } from "node:events";

import type { AriClient } from "./ari-client";
import type {
  AriChannelDtmfReceivedEvent,
  AriChannelHangupRequestEvent,
  AriEvent,
  AriStasisEndEvent,
  AriStasisStartEvent,
} from "./ari-events";
import {
  ALLOWED_CARRIER_CODECS,
  isMediaXoff,
  isMediaXon,
  MEDIA_WEBSOCKET_CONNECTION_ID_VAR,
  parseMediaStartFrame,
  validateMediaStartAgainstCarrierContract,
} from "./external-media-protocol";

/** The trusted admission facts this controller derives from Asterisk's own
 * verified channel identity (the matched PJSIP endpoint and the Stasis
 * `EXTEN` dialplan argument) -- structurally identical to apps/api's
 * `TrustedCallAdmission` (voice-line-scope.service.ts), duplicated locally
 * so this package has no compile-time dependency on apps/api. */
export interface PbxTrustedCallAdmission {
  providerAccountId: string;
  dnis: string;
}

export interface PbxCallAdmission {
  sessionId: string;
  callAuthorityToken: string;
}

/** Port to the real admission webhook
 * (`POST /callcenter/voice/pbx/admissions`, apps/api's
 * `VoicePbxAdmissionService.admitCall`). Must reject (throw) for an
 * unknown/cross-tenant/ambiguous trunk+DID pair -- this controller never
 * admits a call on its own authority. */
export interface PbxAdmissionPort {
  admitCall(admission: PbxTrustedCallAdmission): Promise<PbxCallAdmission>;
}

export type ExternalMediaTextFrameResult =
  | { kind: "xoff" }
  | { kind: "xon" }
  | { kind: "media_start"; sessionId: string }
  | { kind: "rejected"; reason: string };

type CallPhase =
  | "admitting"
  | "bridging"
  | "awaiting_media"
  | "media_attached"
  | "ended";

interface CallState {
  channelId: string;
  dnis: string;
  ani: string | undefined;
  phase: CallPhase;
  sessionId?: string;
  callAuthorityToken?: string;
  bridgeId?: string;
  externalMediaChannelId?: string;
  externalMediaConnectionId?: string;
  mediaStartConsumed?: boolean;
}

export interface StasisCallControllerOptions {
  stasisAppName: string;
  /** The exact PJSIP endpoint name this pilot's dialplan routes inbound
   * carrier calls through (infra/gcp/voice-pbx `carrier-trunk`). Asterisk
   * itself names the channel `PJSIP/<endpoint>-<sequence>` only once its
   * own identify/match machinery has resolved the SIP peer -- there is no
   * caller-presented header to spoof here. */
  carrierEndpointName: string;
  /** The codec `createExternalMediaChannel` negotiates for every call
   * (this pilot's single carrier-trunk endpoint allows exactly one codec
   * set at a time, per infra/gcp/voice-pbx/lib/validate.ts). */
  negotiatedFormat: string;
}

/**
 * Owns the Stasis call/bridge lifecycle and per-call ExternalMedia
 * correlation for this pilot's single carrier-trunk PJSIP endpoint
 * (UV-PBX-002). Consumes a stream of ARI events (`handleEvent`) and, on a
 * separate channel, the chan_websocket text-frame stream from each
 * ExternalMedia leg's own WebSocket connection (`handleExternalMediaTextFrame`)
 * -- the two are deliberately independent inputs, mirroring how Asterisk
 * itself delivers them over two unrelated transports (the ARI event
 * stream vs. each leg's own chan_websocket connection).
 *
 * Every admission decision is delegated to `PbxAdmissionPort`
 * (`VoiceLineScopeService`'s fail-closed trunk/DID resolution, reused
 * unmodified via apps/api's webhook); this controller supplies only the
 * facts Asterisk's own channel/dialplan state already verified
 * (`carrierEndpointName`, the Stasis `EXTEN` argument) -- never a
 * caller-presented header, model field, or raw SQL write.
 */
export class StasisCallController extends EventEmitter {
  private readonly calls = new Map<string, CallState>();
  private readonly externalMediaChannelToCall = new Map<string, string>();
  private readonly connectionIdToCall = new Map<string, string>();

  constructor(
    private readonly ariClient: AriClient,
    private readonly admissionPort: PbxAdmissionPort,
    private readonly options: StasisCallControllerOptions,
  ) {
    super();
    if (!ALLOWED_CARRIER_CODECS.has(options.negotiatedFormat)) {
      throw new Error(
        `negotiatedFormat "${options.negotiatedFormat}" is not an allowed carrier codec (allowed: ${[...ALLOWED_CARRIER_CODECS].join(", ")})`,
      );
    }
  }

  async handleEvent(event: AriEvent): Promise<void> {
    switch (event.type) {
      case "StasisStart":
        await this.handleStasisStart(event);
        return;
      case "StasisEnd":
        await this.handleStasisEnd(event);
        return;
      case "ChannelHangupRequest":
        await this.handleHangupRequest(event);
        return;
      case "ChannelDtmfReceived":
        this.handleDtmf(event);
        return;
      default:
        return;
    }
  }

  private isExternalMediaChannelName(name: string): boolean {
    return name.startsWith("WebSocket/");
  }

  private isCarrierTrunkChannelName(name: string): boolean {
    return name.startsWith(`PJSIP/${this.options.carrierEndpointName}-`);
  }

  private async handleStasisStart(event: AriStasisStartEvent): Promise<void> {
    const channelId = event.channel.id;
    const channelName = event.channel.name;

    if (this.isExternalMediaChannelName(channelName)) {
      await this.handleExternalMediaStasisStart(event);
      return;
    }

    if (!this.isCarrierTrunkChannelName(channelName)) {
      // Unknown peer: this leg was never matched to the configured carrier
      // trunk endpoint at all. Fail closed WITHOUT ever calling admission
      // -- there is no trunk/DID fact here worth resolving.
      this.emit("call.rejected", { channelId, reason: "unknown_peer" });
      await this.safeHangup(channelId);
      return;
    }

    if (this.calls.has(channelId)) {
      // Replay: a second StasisStart for a channel id already tracked
      // (including one still mid-admission). Never re-admit or re-create
      // bridges/media for it.
      this.emit("call.replay_ignored", { channelId });
      return;
    }

    const dnis = event.args[0];
    const ani = event.args[1];
    if (!dnis) {
      this.emit("call.rejected", { channelId, reason: "missing_dnis" });
      await this.safeHangup(channelId);
      return;
    }

    // Reserved immediately, before admission resolves, so a racing
    // duplicate StasisStart is caught by the replay check above instead of
    // starting a second concurrent admission for the same channel.
    const call: CallState = { channelId, dnis, ani, phase: "admitting" };
    this.calls.set(channelId, call);

    let admission: PbxCallAdmission;
    try {
      admission = await this.admissionPort.admitCall({
        providerAccountId: this.options.carrierEndpointName,
        dnis,
      });
    } catch (err) {
      this.calls.delete(channelId);
      this.emit("call.rejected", {
        channelId,
        reason: "admission_denied",
        error: err instanceof Error ? err.message : String(err),
      });
      await this.safeHangup(channelId);
      return;
    }

    call.sessionId = admission.sessionId;
    call.callAuthorityToken = admission.callAuthorityToken;
    call.phase = "bridging";

    try {
      await this.ariClient.answerChannel(channelId);
      const bridgeId = `bridge-${admission.sessionId}`;
      await this.ariClient.createBridge(bridgeId);
      await this.ariClient.addChannelToBridge(bridgeId, channelId);
      call.bridgeId = bridgeId;

      const externalMediaChannel =
        await this.ariClient.createExternalMediaChannel({
          app: this.options.stasisAppName,
          format: this.options.negotiatedFormat,
          encapsulation: "none",
          transport: "websocket",
          connectionType: "server",
          data: admission.sessionId,
        });

      const connectionId =
        externalMediaChannel.channelvars?.[MEDIA_WEBSOCKET_CONNECTION_ID_VAR];
      if (!connectionId) {
        throw new Error(
          "ExternalMedia channel response did not include a MEDIA_WEBSOCKET_CONNECTION_ID channel variable",
        );
      }

      call.externalMediaChannelId = externalMediaChannel.id;
      call.externalMediaConnectionId = connectionId;
      call.phase = "awaiting_media";
      this.externalMediaChannelToCall.set(externalMediaChannel.id, channelId);
      this.connectionIdToCall.set(connectionId, channelId);
    } catch (err) {
      this.emit("call.rejected", {
        channelId,
        reason: "media_setup_failed",
        error: err instanceof Error ? err.message : String(err),
      });
      await this.teardownCall(call);
      return;
    }

    this.emit("call.admitted", { channelId, sessionId: admission.sessionId });
  }

  private async handleExternalMediaStasisStart(
    event: AriStasisStartEvent,
  ): Promise<void> {
    const emChannelId = event.channel.id;
    const sessionId = event.args[0];
    const inboundChannelId = this.externalMediaChannelToCall.get(emChannelId);
    const call = inboundChannelId
      ? this.calls.get(inboundChannelId)
      : undefined;

    if (!inboundChannelId || !call) {
      // Unpaired: an ExternalMedia leg's StasisStart for a channel id this
      // controller never created (or whose call has since ended) -- reject
      // without touching any other call's bridge.
      this.emit("call.rejected", {
        channelId: emChannelId,
        reason: "unpaired_external_media",
      });
      await this.safeHangup(emChannelId);
      return;
    }

    if (
      call.phase === "media_attached" &&
      call.externalMediaChannelId === emChannelId
    ) {
      // Idempotent redelivery of an already-consumed pairing.
      this.emit("call.replay_ignored", { channelId: emChannelId });
      return;
    }

    if (
      call.phase !== "awaiting_media" ||
      call.externalMediaChannelId !== emChannelId ||
      call.sessionId !== sessionId
    ) {
      // Stale/cross-tenant correlation: the Stasis `data` correlator must
      // match the sessionId THIS call was actually admitted under, and the
      // pairing must still be in the exact state that created it.
      this.emit("call.rejected", {
        channelId: emChannelId,
        reason: "stale_external_media_correlation",
      });
      await this.safeHangup(emChannelId);
      return;
    }

    await this.safeAddToBridge(call.bridgeId!, emChannelId);
    call.phase = "media_attached";
    this.emit("call.media_attached", {
      channelId: inboundChannelId,
      sessionId: call.sessionId,
    });
  }

  private async handleStasisEnd(event: AriStasisEndEvent): Promise<void> {
    const channelId = event.channel.id;
    if (this.calls.has(channelId)) {
      await this.endCall(channelId, "inbound_stasis_end");
      return;
    }
    const inboundChannelId = this.externalMediaChannelToCall.get(channelId);
    if (inboundChannelId) {
      // The media leg itself left Stasis (e.g. this controller's own
      // teardown already removed it from the bridge and hung it up) --
      // clean up only this leg's bookkeeping, never the whole call just
      // because one leg's own Stasis membership ended.
      this.externalMediaChannelToCall.delete(channelId);
      const call = this.calls.get(inboundChannelId);
      if (call?.externalMediaConnectionId) {
        this.connectionIdToCall.delete(call.externalMediaConnectionId);
      }
      return;
    }
    // Unknown channel id entirely: an out-of-order or unrelated event.
    // Ignored rather than acted on.
  }

  private async handleHangupRequest(
    event: AriChannelHangupRequestEvent,
  ): Promise<void> {
    const channelId = event.channel.id;
    if (this.calls.has(channelId)) {
      await this.endCall(channelId, "hangup_request");
    }
    // Unknown channel: ignored.
  }

  private handleDtmf(event: AriChannelDtmfReceivedEvent): void {
    const call = this.calls.get(event.channel.id);
    if (!call || !call.sessionId) {
      // DTMF for a channel this controller never admitted (or has since
      // ended) -- never forwarded.
      return;
    }
    this.emit("call.dtmf", {
      channelId: event.channel.id,
      sessionId: call.sessionId,
      digit: event.digit,
    });
  }

  private async endCall(channelId: string, reason: string): Promise<void> {
    const call = this.calls.get(channelId);
    if (!call) return;
    const sessionId = call.sessionId;
    await this.teardownCall(call);
    this.emit("call.ended", { channelId, sessionId, reason });
  }

  private async teardownCall(call: CallState): Promise<void> {
    this.calls.delete(call.channelId);
    if (call.externalMediaChannelId) {
      this.externalMediaChannelToCall.delete(call.externalMediaChannelId);
    }
    if (call.externalMediaConnectionId) {
      this.connectionIdToCall.delete(call.externalMediaConnectionId);
    }

    if (call.bridgeId) {
      await this.safeRemoveFromBridge(call.bridgeId, call.channelId);
      if (call.externalMediaChannelId) {
        await this.safeRemoveFromBridge(
          call.bridgeId,
          call.externalMediaChannelId,
        );
      }
      await this.safeDestroyBridge(call.bridgeId);
    }
    if (call.externalMediaChannelId) {
      await this.safeHangup(call.externalMediaChannelId);
    }
    await this.safeHangup(call.channelId);
  }

  private async safeHangup(channelId: string): Promise<void> {
    try {
      await this.ariClient.hangupChannel(channelId);
    } catch {
      // Already gone/unreachable -- cleanup must still proceed.
    }
  }

  private async safeAddToBridge(
    bridgeId: string,
    channelId: string,
  ): Promise<void> {
    try {
      await this.ariClient.addChannelToBridge(bridgeId, channelId);
    } catch (err) {
      this.emit("call.rejected", {
        channelId,
        reason: "bridge_attach_failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async safeRemoveFromBridge(
    bridgeId: string,
    channelId: string,
  ): Promise<void> {
    try {
      await this.ariClient.removeChannelFromBridge(bridgeId, channelId);
    } catch {
      // Already removed/gone -- cleanup must still proceed.
    }
  }

  private async safeDestroyBridge(bridgeId: string): Promise<void> {
    try {
      await this.ariClient.destroyBridge(bridgeId);
    } catch {
      // Already destroyed/gone -- cleanup must still proceed.
    }
  }

  /**
   * Feeds one chan_websocket text frame from an ExternalMedia leg's own
   * WebSocket connection (a transport entirely separate from the ARI event
   * stream `handleEvent` consumes). `connectionId` must be whatever this
   * specific WebSocket connection actually presented at attach time --
   * never trusted purely from the frame's own `connection_id` field, which
   * this method independently cross-checks against it.
   */
  handleExternalMediaTextFrame(
    connectionId: string,
    rawText: string,
  ): ExternalMediaTextFrameResult {
    if (isMediaXoff(rawText)) {
      this.emit("media.xoff", { connectionId });
      return { kind: "xoff" };
    }
    if (isMediaXon(rawText)) {
      this.emit("media.xon", { connectionId });
      return { kind: "xon" };
    }

    const parsed = parseMediaStartFrame(rawText);
    if (!parsed) {
      return { kind: "rejected", reason: "unrecognized_text_frame" };
    }
    if (parsed.connectionId !== connectionId) {
      return { kind: "rejected", reason: "connection_id_mismatch" };
    }
    const contractErrors = validateMediaStartAgainstCarrierContract(parsed);
    if (contractErrors.length > 0) {
      return { kind: "rejected", reason: contractErrors.join("; ") };
    }

    const inboundChannelId = this.connectionIdToCall.get(connectionId);
    const call = inboundChannelId
      ? this.calls.get(inboundChannelId)
      : undefined;
    if (!call || !call.sessionId) {
      return { kind: "rejected", reason: "unknown_connection_id" };
    }
    if (call.mediaStartConsumed) {
      return { kind: "rejected", reason: "replayed_media_start" };
    }

    call.mediaStartConsumed = true;
    this.emit("media.started", {
      connectionId,
      sessionId: call.sessionId,
      format: parsed.format,
      ptimeMs: parsed.ptimeMs,
      optimalFrameSize: parsed.optimalFrameSize,
    });
    return { kind: "media_start", sessionId: call.sessionId };
  }
}
