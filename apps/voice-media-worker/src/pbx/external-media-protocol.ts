/**
 * The chan_websocket wire protocol this worker speaks as the "remote app"
 * on an ARI ExternalMedia leg (Asterisk 22.12.0, pinned by
 * infra/gcp/voice-pbx/lib/constants.ts `ASTERISK_PINNED_VERSION`). Every
 * constant/shape below is read directly from `channels/chan_websocket.c`
 * in that release's archive, whose checksum is pinned by
 * infra/gcp/voice-pbx/asterisk-modules/asterisk-22.12.0-media.sha256
 * (also at https://github.com/asterisk/asterisk/blob/22.12.0/channels/chan_websocket.c;
 * the file has no public "protocol reference" doc of its own) -- not
 * reverse-engineered or guessed.
 *
 * Text frames are plain ASCII, never JSON: this worker does not ask for
 * the driver's JSON control-message format. `_create_event_MEDIA_START`
 * (chan_websocket.c L229-L267) prints the greeting with one format string
 * (L253-L263): `MEDIA_START`, then these eight `key:value` fields, always all
 * of them, in this order, each after exactly one space, and nothing after the
 * last one:
 *
 * 1. `connection_id` (L255): the UUID `websocket_new` generated (L1461)
 * 2. `channel` (L256): the channel name, `WebSocket/INCOMING/<pointer>` (L1810)
 * 3. `channel_id` (L257): the channel's unique id, the `id` ARI reports
 * 4. `format` (L258): the native format name
 * 5. `optimal_frame_size` (L259): `%d` bytes; 0 for a codec the driver cannot
 *    re-frame (L1512-L1519)
 * 6. `ptime` (L260): `%d` milliseconds, the codec's `default_ms`
 * 7. `passthrough` (L261): `true` or `false`
 * 8. `unbuffered` (L262): `true` or `false`
 *
 * `MEDIA_XON`/`MEDIA_XOFF` carry no fields at all
 * (`_create_event_nodata`, L201) -- they are the bare literal strings, sent
 * by Asterisk to tell THIS worker to pause/resume sending its own binary (outbound TTS) frames when
 * Asterisk's own internal frame queue (bound by `QUEUE_LENGTH_XOFF_LEVEL`/
 * `QUEUE_LENGTH_XON_LEVEL`) fills/drains.
 */

export const MEDIA_START = "MEDIA_START";
export const MEDIA_XON = "MEDIA_XON";
export const MEDIA_XOFF = "MEDIA_XOFF";

export const ANSWER_CHANNEL = "ANSWER";
export const HANGUP_CHANNEL = "HANGUP";
export const START_MEDIA_BUFFERING = "START_MEDIA_BUFFERING";
export const STOP_MEDIA_BUFFERING = "STOP_MEDIA_BUFFERING";
export const FLUSH_MEDIA = "FLUSH_MEDIA";
export const GET_DRIVER_STATUS = "GET_STATUS";
export const REPORT_QUEUE_DRAINED = "REPORT_QUEUE_DRAINED";
export const PAUSE_MEDIA = "PAUSE_MEDIA";
export const CONTINUE_MEDIA = "CONTINUE_MEDIA";

/** The ARI channel variable Asterisk populates with the server-generated
 * connection id for a `connection_type: "server"` ExternalMedia channel
 * (chan_websocket.c `MEDIA_WEBSOCKET_CONNECTION_ID`). Read from the
 * `channelvars` the ARI `createExternalMediaChannel` response carries --
 * never supplied by this worker, and never trusted from any later event
 * the leg itself sends. */
export const MEDIA_WEBSOCKET_CONNECTION_ID_VAR =
  "MEDIA_WEBSOCKET_CONNECTION_ID";

/**
 * Carrier media contract this pilot's PJSIP endpoint is pinned to
 * (infra/gcp/voice-pbx/lib/constants.ts `ALLOWED_CODECS`/
 * `ALLOWED_PTIME_MS`; UV-PBX-001 `c6dab40acae0`). Duplicated here rather
 * than imported: `infra/gcp/voice-pbx` is deploy-time IaC tooling, not a
 * published workspace package, so importing across that boundary would be
 * a fragile build-graph dependency this app does not otherwise have. Any
 * future change to the pinned carrier contract must update both.
 */
export const ALLOWED_CARRIER_CODECS: ReadonlySet<string> = new Set([
  "ulaw",
  "alaw",
]);
export const ALLOWED_CARRIER_PTIME_MS: ReadonlySet<number> = new Set([
  10, 20, 30,
]);

export interface ParsedMediaStart {
  connectionId: string;
  channel: string;
  format: string;
  optimalFrameSize: number;
  ptimeMs: number;
}

/** The format string of `_create_event_MEDIA_START`, field by field (see the
 * list at the top of this file). */
const MEDIA_START_GREETING =
  /^MEDIA_START connection_id:(\S+) channel:(\S+) channel_id:\S+ format:(\S+) optimal_frame_size:(0|[1-9]\d*) ptime:(0|[1-9]\d*) passthrough:(?:true|false) unbuffered:(?:true|false)$/;

/**
 * Parses the `MEDIA_START` greeting chan_websocket sends once per leg,
 * right after the WebSocket handshake completes. Accepts only what the
 * pinned release prints: a missing, repeated, unknown or reordered field, a
 * value of another form, or any other text before or after returns `null`.
 * This worker must never guess a partial/malformed greeting's meaning, and a
 * greeting of another shape means the PBX is not the pinned release.
 */
export function parseMediaStartFrame(text: string): ParsedMediaStart | null {
  const [, connectionId, channel, format, frameSize, ptime] =
    MEDIA_START_GREETING.exec(text) ?? [];
  if (!connectionId || !channel || !format) return null;
  const optimalFrameSize = Number(frameSize);
  const ptimeMs = Number(ptime);
  if (!Number.isSafeInteger(optimalFrameSize) || !Number.isSafeInteger(ptimeMs))
    return null;
  return { connectionId, channel, format, optimalFrameSize, ptimeMs };
}

/** chan_websocket sends this advisory on the bridged leg. Keep only
 * the channel for correlation. The digit is never carrier evidence. */
export function dtmfEndChannelId(text: string): string | undefined {
  return /^DTMF_END digit:[0-9A-D*#] channel_id:([!-~]+)$/.exec(text)?.[1];
}

export function isMediaXon(text: string): boolean {
  return text.trim() === MEDIA_XON;
}

export function isMediaXoff(text: string): boolean {
  return text.trim() === MEDIA_XOFF;
}

/**
 * Validates a parsed `MEDIA_START` against this pilot's pinned carrier
 * contract. Deliberately checks `format` and `ptimeMs` only -- `ptimeMs`
 * here is Asterisk's own NATIVE frame interval (`native_codec->default_ms`),
 * which governs how Asterisk times outbound (Asterisk -> worker) frames and
 * how it expects to re-chunk inbound (worker -> Asterisk) ones; it is NOT a
 * promise that any single binary WebSocket message this leg carries is
 * exactly one `ptimeMs` frame. A non-passthrough codec (ulaw/alaw both
 * are) lets Asterisk re-frame/re-time arbitrarily-sized inbound chunks via
 * its own `leftover_data` buffering, though only between
 * `START_MEDIA_BUFFERING` and `STOP_MEDIA_BUFFERING` (chan_websocket.c
 * `process_binary_message`, L1043-L1137), so this worker must never assume a
 * received binary frame's byte length lines up with `ptimeMs` -- only the
 * codec's own sample format (8-bit G.711) and `optimalFrameSize` give that.
 */
export function validateMediaStartAgainstCarrierContract(
  parsed: ParsedMediaStart,
): string[] {
  const errors: string[] = [];
  if (!ALLOWED_CARRIER_CODECS.has(parsed.format)) {
    errors.push(
      `MEDIA_START format "${parsed.format}" is not an allowed carrier codec (allowed: ${[...ALLOWED_CARRIER_CODECS].join(", ")})`,
    );
  }
  if (!ALLOWED_CARRIER_PTIME_MS.has(parsed.ptimeMs)) {
    errors.push(
      `MEDIA_START ptime ${parsed.ptimeMs}ms is not an allowed carrier ptime (allowed: ${[...ALLOWED_CARRIER_PTIME_MS].join(", ")}ms)`,
    );
  }
  if (parsed.optimalFrameSize <= 0) {
    errors.push(
      `MEDIA_START optimal_frame_size ${parsed.optimalFrameSize} must be positive`,
    );
  }
  return errors;
}

export function buildAnswerCommand(): string {
  return ANSWER_CHANNEL;
}

export function buildHangupCommand(): string {
  return HANGUP_CHANNEL;
}

export function buildStartMediaBufferingCommand(): string {
  return START_MEDIA_BUFFERING;
}

/** `id` echoes back on the `MEDIA_BUFFERING_COMPLETED` option frame Asterisk
 * replies with -- this worker correlates its own bulk-playback requests by
 * generating a fresh, unique id per buffered send rather than reusing one. */
export function buildStopMediaBufferingCommand(id: string): string {
  return `${STOP_MEDIA_BUFFERING} ${id}`;
}

/** Parse the echoed ID from the option frame dequeued by Asterisk.
 * Locally generated marker IDs are canonical lowercase UUIDs.
 */
export function parseMediaBufferingCompleted(text: string): string | null {
  const match = /^MEDIA_BUFFERING_COMPLETED ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(text);
  return match?.[1] ?? null;
}

export function buildFlushMediaCommand(): string {
  return FLUSH_MEDIA;
}

export function buildGetStatusCommand(): string {
  return GET_DRIVER_STATUS;
}

export function buildPauseMediaCommand(): string {
  return PAUSE_MEDIA;
}

export function buildContinueMediaCommand(): string {
  return CONTINUE_MEDIA;
}

export function buildReportQueueDrainedCommand(): string {
  return REPORT_QUEUE_DRAINED;
}
