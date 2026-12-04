import type { AriEvent } from "./ari-events";
import type { PbxWebSocketFactory, PbxWebSocketLike } from "./pbx-websocket-transport";

export interface AriEventStreamReconnectConfig {
  /** Enable bounded automatic reconnect after unexpected socket error/close. Defaults to `true`. */
  enabled?: boolean | undefined;
  /** Initial backoff delay in milliseconds before the first reconnect attempt. Defaults to `250`. */
  initialDelayMs?: number | undefined;
  /** Upper cap on reconnect backoff delay in milliseconds. Defaults to `5_000`. */
  maxDelayMs?: number | undefined;
  /** Backoff multiplier applied per consecutive failed attempt. Defaults to `2`. */
  backoffFactor?: number | undefined;
  /** Optional cap on consecutive reconnect attempts before pausing automatic retries until a successful `open` or manual `connect()`. Undefined keeps retrying at `maxDelayMs` until `close()`. */
  maxAttempts?: number | undefined;
}

export interface AriEventStreamConfig {
  /** e.g. `ws://<pbx-host>:8088` -- Asterisk's HTTP/WS server, same host
   * `AriHttpClient`'s `baseUrl` points at. */
  wsBaseUrl: string;
  ariUsername: string;
  ariPassword: string;
  appName: string;
  reconnect?: AriEventStreamReconnectConfig | undefined;
}

interface ResolvedReconnectPolicy {
  enabled: boolean;
  initialDelayMs: number;
  maxDelayMs: number;
  backoffFactor: number;
  maxAttempts: number | undefined;
}

const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 250;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 5_000;
const DEFAULT_RECONNECT_BACKOFF_FACTOR = 2;

function resolveReconnectPolicy(
  config?: AriEventStreamReconnectConfig,
): ResolvedReconnectPolicy {
  const initialDelayMs =
    typeof config?.initialDelayMs === "number" &&
    Number.isFinite(config.initialDelayMs) &&
    config.initialDelayMs >= 1
      ? Math.floor(config.initialDelayMs)
      : DEFAULT_RECONNECT_INITIAL_DELAY_MS;
  const maxDelayCandidate =
    typeof config?.maxDelayMs === "number" &&
    Number.isFinite(config.maxDelayMs) &&
    config.maxDelayMs >= 1
      ? Math.floor(config.maxDelayMs)
      : DEFAULT_RECONNECT_MAX_DELAY_MS;
  const maxDelayMs = Math.max(initialDelayMs, maxDelayCandidate);
  const backoffFactor =
    typeof config?.backoffFactor === "number" &&
    Number.isFinite(config.backoffFactor) &&
    config.backoffFactor >= 1
      ? config.backoffFactor
      : DEFAULT_RECONNECT_BACKOFF_FACTOR;
  const maxAttempts =
    typeof config?.maxAttempts === "number" &&
    Number.isFinite(config.maxAttempts)
      ? Math.max(0, Math.floor(config.maxAttempts))
      : undefined;
  return {
    enabled: config?.enabled !== false,
    initialDelayMs,
    maxDelayMs,
    backoffFactor,
    maxAttempts,
  };
}

const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set([
  "StasisStart",
  "StasisEnd",
  "ChannelHangupRequest",
  "ChannelDestroyed",
  "ChannelStateChange",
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
  // Staged handoffs subscribe to answer transitions. Other ARI channel
  // state updates have no consumer in this Worker.
  if (record.type === "ChannelStateChange" && channel.state !== "Up") return "unknown";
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
  private readonly reconnectPolicy: ResolvedReconnectPolicy;
  private socket: PbxWebSocketLike | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempts = 0;
  private closed = false;
  private open = false;

  constructor(
    private readonly config: AriEventStreamConfig,
    private readonly wsFactory: PbxWebSocketFactory,
    private readonly onEvent: (event: AriEvent) => void | Promise<void>,
    private readonly onError?: (error: Error) => void,
  ) {
    this.reconnectPolicy = resolveReconnectPolicy(config.reconnect);
  }

  get connected(): boolean {
    return this.open;
  }

  connect(): void {
    if (this.socket || this.closed) return;
    this.clearReconnectTimer();
    const url = new URL("/ari/events", this.config.wsBaseUrl);
    url.searchParams.set("app", this.config.appName);
    url.searchParams.set("subscribeAll", "true");
    url.searchParams.set(
      "api_key",
      `${this.config.ariUsername}:${this.config.ariPassword}`,
    );

    let socket: PbxWebSocketLike;
    try {
      socket = this.wsFactory(url.toString());
    } catch {
      this.reportErrorAndReconnect(new Error("ARI event stream connection error"));
      return;
    }

    this.socket = socket;
    socket.addEventListener("open", () => {
      if (this.socket !== socket || this.closed) return;
      this.open = true;
      this.reconnectAttempts = 0;
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket || !this.open || typeof event.data !== "string")
        return;
      void this.handleMessage(event.data);
    });
    socket.addEventListener("error", () => {
      if (this.socket !== socket) return;
      this.open = false;
      this.socket = undefined;
      try {
        socket.close(1000, "transport_error");
      } catch {
        // The failed transport is already detached.
      }
      this.reportErrorAndReconnect(new Error("ARI event stream connection error"));
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.open = false;
      this.socket = undefined;
      this.scheduleReconnect();
    });
  }

  private reportErrorAndReconnect(error: Error): void {
    try {
      this.onError?.(error);
    } finally {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (
      this.closed ||
      this.socket ||
      this.reconnectTimer ||
      !this.reconnectPolicy.enabled
    ) {
      return;
    }
    const { initialDelayMs, maxDelayMs, backoffFactor, maxAttempts } =
      this.reconnectPolicy;
    if (maxAttempts !== undefined && this.reconnectAttempts >= maxAttempts) {
      return;
    }
    const exponent = Math.min(this.reconnectAttempts, 30);
    const delayMs = Math.min(
      maxDelayMs,
      Math.round(initialDelayMs * backoffFactor ** exponent),
    );
    this.reconnectAttempts += 1;
    const timer = setTimeout(() => {
      if (this.reconnectTimer !== timer) return;
      this.reconnectTimer = undefined;
      this.connect();
    }, delayMs);
    timer.unref?.();
    this.reconnectTimer = timer;
  }

  private clearReconnectTimer(): void {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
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
    this.open = false;
    this.clearReconnectTimer();
    const socket = this.socket;
    this.socket = undefined;
    try {
      socket?.close(1000, "worker_shutdown");
    } catch {
      // Shutdown must still complete cleanly even if the detached transport throws on close.
    }
  }
}
