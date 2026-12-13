import type { PbxPairedCapture, PbxTerminalPairedCapture } from "../recording/pbx-paired-pcm";
import type { AriChannel } from "./ari-events";

/** ARI `POST /channels/externalMedia`
 * (https://github.com/asterisk/asterisk/blob/22.6.0/res/ari/resource_channels.c
 * `ast_ari_channels_external_media`, the pinned version's actual
 * encapsulation/transport/connection_type validation). This controller only
 * ever requests the websocket encapsulation this pilot's chan_websocket
 * configuration depends on: `encapsulation: "none"`, `transport:
 * "websocket"`, `connectionType: "server"` -- that combination is the one
 * documented case where Asterisk itself generates and returns the
 * `MEDIA_WEBSOCKET_CONNECTION_ID` channel variable (via `channelvars` on
 * the response) rather than requiring a pre-registered `websocket_client.conf`
 * entry, which is what lets this worker correlate the new leg to a specific
 * call without trusting anything the leg itself later claims about its own
 * identity. */
export interface CreateExternalMediaChannelParams {
  app: string;
  format: string;
  encapsulation: "none";
  transport: "websocket";
  connectionType: "server";
  /** The Stasis `args[0]` correlator the new leg's own `StasisStart` will
   * carry -- this controller sets it to the already-admitted call's
   * `sessionId`. */
  data: string;
  channelId?: string | undefined;
}

/** ARI `POST /channels/{channelId}/snoop`
 * (https://github.com/asterisk/asterisk/blob/22.6.0/rest-api/api-docs/channels.json#L1718-L1804,
 * UV-REC-002 `1321-rec-002-asterisk-22-6-ari-reference.md`): creates a new
 * channel that taps one direction of the audio already flowing through
 * `sourceChannelId` -- `spy: "in"` maps to that channel's own read hook
 * (what it hears, i.e. the caller's own voice for the admitted carrier-trunk
 * channel), `spy: "out"` to its write hook (what is played to it, i.e. this
 * worker's own TTS/ExternalMedia audio). `snoopId`, like
 * `CreateExternalMediaChannelParams.channelId`, lets this controller choose
 * the new channel's id up front rather than correlating it from a
 * `StasisStart` race. */
export interface CreateSnoopChannelParams {
  sourceChannelId: string;
  app: string;
  spy: "in" | "out";
  snoopId: string;
}

/** ARI `POST /channels/{channelId}/record`
 * (https://github.com/asterisk/asterisk/blob/22.6.0/rest-api/api-docs/channels.json#L1395-L1436):
 * starts recording a channel (here, always one of the directional snoop
 * channels above) to a named stored recording. */
export interface RecordChannelParams {
  name: string;
  format: string;
  ifExists?: "fail" | "overwrite" | "append";
}

/**
 * Port to the real ARI HTTP API. No production implementation is wired
 * into this worker today (see `./pbx-call-authority-verifier.ts`'s own doc
 * for the matching call-authority gap) -- `StasisCallController` fails
 * closed rather than guessing when an action fails. Tests inject a fake
 * implementing this exact interface against synthetic ARI/WS fixtures;
 * only the real Asterisk HTTP boundary is ever mocked, never this
 * controller's own correlation/fail-closed logic.
 */
export interface AriOriginateHandoffParams {
  channelId: string;
  endpoint: string;
  app: string;
  appArgs: readonly string[];
  originator: string;
  timeoutSeconds: number;
}

export interface AriInstanceIdentity {
  entityId: string;
  startedAt: string;
  nodeName?: string;
}

export function canRecoverCarrierOnPbxInstance(
  original: AriInstanceIdentity, observed: AriInstanceIdentity, channelCreatedAt: string,
): boolean {
  if (original.entityId !== observed.entityId || (original.nodeName && original.nodeName !== observed.nodeName)) return false;
  if (original.startedAt === observed.startedAt) return true;
  return Boolean(original.nodeName && original.nodeName === observed.nodeName &&
    Date.parse(observed.startedAt) > Date.parse(channelCreatedAt));
}

export interface AriClient {
  getInstanceIdentity?(signal: AbortSignal): Promise<AriInstanceIdentity>;
  originateHandoffChannel?(params: AriOriginateHandoffParams, signal: AbortSignal): Promise<AriChannel>;
  createHandoffChannel?(params: Omit<AriOriginateHandoffParams, "timeoutSeconds">, signal: AbortSignal): Promise<AriChannel>;
  dialHandoffChannel?(channelId: string, callerChannelId: string, timeoutSeconds: number, signal: AbortSignal): Promise<void>;
  getChannel?(channelId: string, signal: AbortSignal): Promise<AriChannel>;
  answerChannel(channelId: string): Promise<void>;
  hangupChannel(channelId: string, reason?: string): Promise<void>;
  setChannelVariable?(
    channelId: string,
    variable: string,
    value: string,
    signal: AbortSignal,
  ): Promise<void>;
  createBridge(bridgeId: string, type?: "mixing" | "drts_paired"): Promise<{ id: string }>;
  verifyPairedRecordingBridge?(
    bridgeId: string,
    carrierChannelId: string,
    mediaChannelId: string,
    signal: AbortSignal,
  ): Promise<void>;
  verifyHandoffBridge?(
    bridgeId: string,
    agentChannelId: string,
    relayChannelId: string,
    signal: AbortSignal,
  ): Promise<void>;
  addChannelToBridge(bridgeId: string, channelId: string): Promise<void>;
  removeChannelFromBridge(bridgeId: string, channelId: string): Promise<void>;
  destroyBridge(bridgeId: string): Promise<void>;
  createExternalMediaChannel(
    params: CreateExternalMediaChannelParams,
  ): Promise<AriChannel>;
  /** All four recording methods below are OPTIONAL (UV-REC-002): every
   * existing `AriClient` test double in this repository (including the
   * ones in `uv-native-002.test.ts`/`uv-pbx-002.test.ts`, outside this
   * task's own `write_scopes`) was written before directional recording
   * existed and implements only the methods above. Making any of these
   * four required would break every one of those doubles' structural
   * conformance to this interface. `StasisCallController` itself already
   * degrades gracefully (never attempts directional recording at all) when
   * a configured `AriClient` does not implement them -- the same
   * fail-closed-unless-configured posture every other optional provider
   * seam in this worker already uses, not a new one invented for this. */
  createSnoopChannel?(params: CreateSnoopChannelParams): Promise<AriChannel>;
  recordChannel?(
    channelId: string,
    params: RecordChannelParams,
  ): Promise<{ name: string }>;
  /** ARI `POST /recordings/live/{name}/stop`. */
  stopRecording?(name: string): Promise<void>;
  /** ARI `GET /recordings/stored/{name}/file` -- the real recorded bytes,
   * never a value this worker itself derives or fabricates. */
  getStoredRecordingFile?(name: string): Promise<Uint8Array>;
  /** Read samples from the named spool file while this exact snoop is
   * recording. The result is positioned within that track's own file. */
  readActiveRecordingPcm?(
    name: string,
    snoopChannelId: string,
    sampleCount: number,
    signal: AbortSignal,
  ): Promise<Uint8Array>;
  /** Uses the provider's paired recorder function on the exact carrier leg. */
  armPairedRecording?(channelId: string, captureId: string, signal: AbortSignal): Promise<void>;
  readPairedRecording?(channelId: string, captureId: string, signal: AbortSignal): Promise<PbxPairedCapture>;
  /** Read the provider's terminal sidecar and audio after the leg is gone.
   * `endedAt` must come from the correlated carrier's authenticated StasisEnd. */
  readFinalPairedRecording?(
    channelId: string,
    captureId: string,
    endedAt: string,
    signal: AbortSignal,
  ): Promise<PbxTerminalPairedCapture>;
}
