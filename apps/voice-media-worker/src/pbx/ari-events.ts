/**
 * Minimal ARI (Asterisk REST Interface) event shapes this controller
 * actually consumes -- not a full ARI model. Field names/shapes mirror
 * Asterisk's real Stasis event JSON
 * (https://docs.asterisk.org/Asterisk_20_Documentation/API_Documentation/Asterisk_REST_Interface/Events_REST_API/):
 * `StasisStart.args` is the ordered array of dialplan `Stasis()` arguments
 * (here: `[EXTEN, CALLERID(num)]` per
 * infra/gcp/voice-pbx/templates/extensions.conf.template's
 * `Stasis({{STASIS_APP_NAME}},${EXTEN},${CALLERID(num)})`), and
 * `channel.name` is the real, server-assigned channel name (e.g.
 * `PJSIP/carrier-trunk-00000001` for an inbound carrier leg, or
 * `WebSocket/<connection-id>/<n>` for an ExternalMedia leg) -- never a
 * caller-presented header.
 */

export interface AriChannelCaller {
  name?: string;
  number?: string;
}

export interface AriChannel {
  id: string;
  name: string;
  state?: string;
  caller?: AriChannelCaller;
  dialplan?: {
    context?: string;
    exten?: string;
    priority?: number;
    app_name?: string;
    app_data?: string;
  };
  /** Only present on a channel this controller itself just created via
   * `AriClient.createExternalMediaChannel` -- carries the server-generated
   * `MEDIA_WEBSOCKET_CONNECTION_ID` the chan_websocket driver will use for
   * this leg's own outbound connection back to this worker. */
  channelvars?: Record<string, string>;
}

export interface AriStasisStartEvent {
  type: "StasisStart";
  application: string;
  args: string[];
  channel: AriChannel;
}

export interface AriStasisEndEvent {
  type: "StasisEnd";
  application: string;
  channel: AriChannel;
}

export interface AriChannelHangupRequestEvent {
  type: "ChannelHangupRequest";
  application: string;
  channel: AriChannel;
  cause?: number;
  soft?: boolean;
}

export interface AriChannelDtmfReceivedEvent {
  type: "ChannelDtmfReceived";
  application: string;
  channel: AriChannel;
  digit: string;
  duration_ms?: number;
}

export type AriEvent =
  | AriStasisStartEvent
  | AriStasisEndEvent
  | AriChannelHangupRequestEvent
  | AriChannelDtmfReceivedEvent;
