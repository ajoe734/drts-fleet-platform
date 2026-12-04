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
  /** Asterisk's creation timestamp distinguishes a recycled channel ID. */
  creationtime?: string;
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
  asterisk_id?: string;
  args: string[];
  channel: AriChannel;
}

export interface AriStasisEndEvent {
  type: "StasisEnd";
  application: string;
  channel: AriChannel;
  /** Asterisk's own event-envelope timestamp (ISO 8601, present on every
   * real ARI event) -- the trusted, independent wall-clock moment this
   * call actually left Stasis, used to detect a directional recording
   * that stopped (for any reason) well before the call really ended.
   * Optional only so other fixtures unrelated to that check are not
   * forced to fabricate one. */
  timestamp?: string;
}

export interface AriChannelStateChangeEvent {
  type: "ChannelStateChange";
  application: string;
  channel: AriChannel;
}

export interface AriChannelDestroyedEvent {
  type: "ChannelDestroyed";
  application: string;
  channel: AriChannel;
  cause: number;
}

export interface AriChannelHangupRequestEvent {
  type: "ChannelHangupRequest";
  application: string;
  channel: AriChannel;
  cause?: number;
  soft?: boolean;
  /** Same real ARI envelope timestamp as `AriStasisEndEvent.timestamp`,
   * for the hangup request itself. Recording closure uses StasisEnd. */
  timestamp?: string;
}

export interface AriChannelVarsetEvent {
  type: "ChannelVarset";
  application: string;
  channel: AriChannel;
  variable: string;
  value: string;
  timestamp?: string;
  asterisk_id?: string;
}

export interface AriChannelDtmfReceivedEvent {
  type: "ChannelDtmfReceived";
  application: string;
  asterisk_id?: string;
  channel: AriChannel;
  digit: string;
  duration_ms?: number;
  timestamp?: string;
}

/** ARI's `LiveRecording` object (https://docs.asterisk.org/Asterisk_22_Documentation/API_Documentation/Asterisk_REST_Interface/,
 * `recordings.json`) -- only the fields this controller actually reads.
 * In the pinned Asterisk 22.6.0 build, `duration` is measured after the
 * recorder exits its frame loop, then rounded to whole seconds. Active
 * recording metadata omits it. `target_uri` identifies the exact channel/bridge that was
 * recorded (`channel:<id>` or `bridge:<id>`) and must be cross-checked
 * against the specific snoop channel this controller itself created before
 * a completion is ever trusted -- a recording `name` alone is not evidence
 * of which channel actually produced it. */
export interface AriLiveRecording {
  name: string;
  format: string;
  target_uri?: string;
  state?: string;
  duration?: number;
  cause?: string;
}

/** Fired once a `POST /channels/{id}/record` recording is stopped and its
 * stored file is durably written -- the trusted completion signal
 * `../recording/pbx-recording-source.ts` uses to fetch that file's real
 * bytes via `AriClient.getStoredRecordingFile`. */
export interface AriRecordingFinishedEvent {
  type: "RecordingFinished";
  application: string;
  recording: AriLiveRecording;
}

/** Fired when a recording could not be stored (e.g. the channel hung up
 * before any audio reached disk) -- never treated as a completion; no
 * stored file is fetched. */
export interface AriRecordingFailedEvent {
  type: "RecordingFailed";
  application: string;
  recording: AriLiveRecording;
}

export type AriEvent =
  | AriStasisStartEvent
  | AriStasisEndEvent
  | AriChannelHangupRequestEvent
  | AriChannelDestroyedEvent
  | AriChannelStateChangeEvent
  | AriChannelDtmfReceivedEvent
  | AriChannelVarsetEvent
  | AriRecordingFinishedEvent
  | AriRecordingFailedEvent;
