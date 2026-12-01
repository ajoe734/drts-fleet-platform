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

/**
 * Port to the real ARI HTTP API. No production implementation is wired
 * into this worker today (see `./pbx-call-authority-verifier.ts`'s own doc
 * for the matching call-authority gap) -- `StasisCallController` fails
 * closed rather than guessing when an action fails. Tests inject a fake
 * implementing this exact interface against synthetic ARI/WS fixtures;
 * only the real Asterisk HTTP boundary is ever mocked, never this
 * controller's own correlation/fail-closed logic.
 */
export interface AriClient {
  answerChannel(channelId: string): Promise<void>;
  hangupChannel(channelId: string, reason?: string): Promise<void>;
  createBridge(bridgeId: string): Promise<{ id: string }>;
  addChannelToBridge(bridgeId: string, channelId: string): Promise<void>;
  removeChannelFromBridge(bridgeId: string, channelId: string): Promise<void>;
  destroyBridge(bridgeId: string): Promise<void>;
  createExternalMediaChannel(
    params: CreateExternalMediaChannelParams,
  ): Promise<AriChannel>;
}
