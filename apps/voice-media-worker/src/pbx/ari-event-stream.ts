import type { AriEvent } from "./ari-events";
import type { PbxWebSocketFactory, PbxWebSocketLike } from "./pbx-websocket-transport";

export interface AriEventStreamConfig {
  /** e.g. `ws://<pbx-host>:8088` -- Asterisk's HTTP/WS server, same host
   * `AriHttpClient`'s `baseUrl` points at. */
  wsBaseUrl: string;
  ariUsername: string;
  ariPassword: string;
  appName: string;
}

const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set([
  "StasisStart",
  "StasisEnd",
  "ChannelHangupRequest",
  "ChannelDtmfReceived",
  "ChannelVarset",
  "RecordingFinished",
  "RecordingFailed",
]);

/** `RecordingFinished`/`RecordingFailed` carry a `recording` object, never a
 * `channel` one (UV-REC-002: `1321-rec-002-asterisk-22-6-ari-reference.md`,
 * "`RecordingFinished` and `RecordingFailed` have separate types and carry
 * a `LiveRecording` object") -- a structurally distinct shape from every
 * other event this stream already models. */
const RECORDING_EVENT_TYPES: ReadonlySet<string> = new Set([
  "RecordingFinished",
  "RecordingFailed",
]);

/** `null`: malformed (missing/wrong-shaped required fields) -- an anomaly
 * worth surfacing. `"unknown"`: a well-formed ARI event of a type this
 * worker does not model (e.g. `ChannelVarset`, `BridgeCreated`) -- not an
 * error, just nothing `StasisCallController` needs to act on.
 * `"other_app"`: a well-formed, modeled event, but tagged for a DIFFERENT
 * Stasis application -- this connection subscribes with `subscribeAll=true`
 * precisely so it never misses a legitimately-early event for ITS OWN app
 * (see `StasisCallController`'s own doc on early `ExternalMedia`
 * correlation), but that means Asterisk also delivers every OTHER app's
 * events over the same connection; forwarding those to a controller scoped
 * to one app and endpoint would let an unrelated Stasis app's channel
 * traffic reach it. */
function parseKnownAriEvent(
  value: unknown,
  appName: string,
): AriEvent | "unknown" | "other_app" | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string") return null;
  if (!KNOWN_EVENT_TYPES.has(record.type)) return "unknown";
  if (typeof record.application !== "string") return null;

  if (RECORDING_EVENT_TYPES.has(record.type)) {
    if (typeof record.recording !== "object" || record.recording === null) {
      return null;
    }
    const recording = record.recording as Record<string, unknown>;
    if (typeof recording.name !== "string") return null;
    if (record.application !== appName) return "other_app";
    return value as AriEvent;
  }

  if (typeof record.channel !== "object" || record.channel === null) {
    return null;
  }
  const channel = record.channel as Record<string, unknown>;
  if (typeof channel.id !== "string" || typeof channel.name !== "string") {
    return null;
  }
  if (record.application !== appName) return "other_app";
  return value as AriEvent;
}

/**
 * Connects to Asterisk's ARI event WebSocket
 * (https://docs.asterisk.org/Asterisk_20_Documentation/API_Documentation/Asterisk_REST_Interface/Events_REST_API/)
 * and forwards every recognized event to `onEvent` (in production,
 * `StasisCallController.handleEvent`). Malformed JSON, a malformed event
 * shape, or a handler rejection are reported via `onError` and otherwise
 * swallowed -- a single bad frame, or one event's handler throwing, must
 * never tear down this long-lived connection or crash the worker process.
 */
export class AriEventStreamClient {
  private socket: PbxWebSocketLike | undefined;
  private closed = false;

  constructor(
    private readonly config: AriEventStreamConfig,
    private readonly wsFactory: PbxWebSocketFactory,
    private readonly onEvent: (event: AriEvent) => void | Promise<void>,
    private readonly onError?: (error: Error) => void,
  ) {}

  connect(): void {
    if (this.socket || this.closed) return;
    const url = new URL("/ari/events", this.config.wsBaseUrl);
    url.searchParams.set("app", this.config.appName);
    url.searchParams.set("subscribeAll", "true");
    url.searchParams.set(
      "api_key",
      `${this.config.ariUsername}:${this.config.ariPassword}`,
    );

    const socket = this.wsFactory(url.toString());
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      if (this.closed || typeof event.data !== "string") return;
      void this.handleMessage(event.data);
    });
    socket.addEventListener("error", () => {
      this.onError?.(new Error("ARI event stream connection error"));
    });
    socket.addEventListener("close", () => {
      this.socket = undefined;
    });
  }

  private async handleMessage(text: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.onError?.(new Error("ARI event stream sent malformed JSON"));
      return;
    }

    const event = parseKnownAriEvent(parsed, this.config.appName);
    if (event === "unknown" || event === "other_app") return;
    if (event === null) {
      this.onError?.(
        new Error("ARI event stream sent an unrecognized event shape"),
      );
      return;
    }

    try {
      await this.onEvent(event);
    } catch (err) {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  close(): void {
    this.closed = true;
    this.socket?.close(1000, "worker_shutdown");
    this.socket = undefined;
  }
}
