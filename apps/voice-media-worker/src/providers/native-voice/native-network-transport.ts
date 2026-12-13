/**
 * VCS-TRANSPORT-001: generic network transport responsibilities --
 * handshake-header validation, socket resolution, frame size limits,
 * handshake/validity-window timeout, and close/error event normalization --
 * extracted from `hosted-native-websocket.ts` so every hosted native-voice
 * target (OpenAI Realtime, Gemini Vertex Live, and any future provider)
 * speaks through one network implementation instead of a second copy per
 * provider. Provider-specific endpoint construction, target authorization,
 * and first-frame shape stay in the caller; this module owns only the
 * connection lifecycle once a raw socket exists.
 */

import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "./duplex-transport";

export interface NetworkTransportSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType: "blob" | "arraybuffer";
  send(data: string | Uint8Array): void;
  close(code?: number): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
}

export type NetworkTransportSocketConstructor = new (
  endpoint: string,
  options: { headers: { Authorization: string } },
) => NetworkTransportSocket;

export const HANDSHAKE_TIMEOUT_MS = 10_000;
export const MAX_TIMER_MS = 2 ** 31 - 1;
export const MAX_SOCKET_MESSAGE_BYTES = 1024 * 1024;
export const MAX_QUEUED_BYTES = 256 * 1024;

const BEARER_HEADER = /^Bearer [a-zA-Z0-9._~+/-]+=*(?![\s\S])/i;

/** Resolves the Node WebSocket global capable of sending handshake headers
 * (Undici >= 6.21). Throws rather than silently falling back to a transport
 * that cannot authenticate the connection. */
export function resolveNodeWebSocketConstructor(): NetworkTransportSocketConstructor {
  const [major = 0, minor = 0] = (process.versions.undici ?? "")
    .split(".")
    .map(Number);
  if (
    typeof globalThis.WebSocket !== "function" ||
    !(major > 6 || (major === 6 && minor >= 21))
  ) {
    throw new Error(
      "Native voice transport needs a Node WebSocket implementation with handshake headers.",
    );
  }
  // Node's bundled Undici accepts WebSocketInit. Browser ambient types
  // only expose the standard subprotocol parameter.
  return globalThis.WebSocket as unknown as NetworkTransportSocketConstructor;
}

/** Validates that `headers` carries exactly one well-formed bearer
 * `Authorization` header and returns its value. */
export function authorizedBearerHeader(
  headers: Readonly<Record<string, string>>,
): string {
  const entries = Object.entries(headers);
  const [entry] = entries;
  if (
    entries.length !== 1 ||
    !entry ||
    entry[0].toLowerCase() !== "authorization" ||
    typeof entry[1] !== "string" ||
    entry[1].length > 4096 ||
    !BEARER_HEADER.test(entry[1])
  ) {
    throw new Error(
      "Native voice transport requires a single bearer authorization header.",
    );
  }
  return entry[1];
}

type EventName = "open" | "message" | "error" | "close";
type Listener = (event: NativeVoiceTransportEvent) => void;

/** Checked against the first outbound frame only; returning `false` fails
 * the connection the same way a transport error would. Lets a caller enforce
 * a provider-specific first-frame shape (e.g. Vertex's `setup` message)
 * without this generic transport knowing about any one provider's wire
 * protocol. */
export type OutboundFrameGuard = (data: string | Uint8Array) => boolean;

/** Internal hook for a provider-specific projection. The socket and its
 * authorization material never cross this boundary. */
export type TransportFrameHook = (
  phase: "open" | "message" | "sent" | "error" | "close",
  data?: string | Uint8Array,
) => void | Promise<void>;

/**
 * Generic framed network transport over a raw socket: handshake timeout,
 * access-window expiry, inbound/outbound frame size limits, and
 * close/error event normalization. Provider-specific endpoint/target/
 * authorization decisions live in the caller; this class owns only the
 * connection lifecycle once a socket exists.
 */
export class FramedNetworkTransport implements NativeVoiceTransportLike {
  private readonly listeners: Record<EventName, Set<Listener>> = {
    open: new Set(),
    message: new Set(),
    error: new Set(),
    close: new Set(),
  };
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private ended = false;
  private hasSent = false;
  private readonly onRevoke = () => this.finish("error");

  constructor(
    private readonly socket: NetworkTransportSocket,
    private readonly expiresAt: number,
    private readonly signal: AbortSignal,
    private readonly guardFirstSend: OutboundFrameGuard | undefined,
    private readonly observe?: TransportFrameHook,
  ) {
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      clearTimeout(this.handshakeTimer);
      if (!this.checkActive()) return;
      this.notifyObserver("open");
      if (!this.emit("open", {})) this.finish("error");
    });
    socket.addEventListener("message", (event) => {
      if (this.checkActive())
        this.receive((event as MessageEvent<unknown>).data);
    });
    socket.addEventListener("error", () => this.finish("error"));
    socket.addEventListener("close", () => this.finish("close"));
    this.handshakeTimer = setTimeout(
      () => this.finish("error"),
      HANDSHAKE_TIMEOUT_MS,
    );
    this.handshakeTimer.unref();
    signal.addEventListener("abort", this.onRevoke, { once: true });
    if (signal.aborted) queueMicrotask(this.onRevoke);
    this.armExpiry();
  }

  addEventListener(type: EventName, listener: Listener): void {
    this.listeners[type].add(listener);
  }

  send(data: string | Uint8Array): void {
    if (!this.checkActive() || this.socket.readyState !== 1)
      throw new Error("Native voice transport socket is not open.");
    const bytes =
      typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
    if (
      bytes + this.socket.bufferedAmount > MAX_QUEUED_BYTES ||
      (!this.hasSent && this.guardFirstSend && !this.guardFirstSend(data))
    ) {
      this.finish("error");
      throw new Error("Native voice transport outbound frame rejected.");
    }
    try {
      this.socket.send(data);
      this.hasSent = true;
    } catch {
      this.finish("error");
      throw new Error("Native voice transport socket could not send a frame.");
    }
    this.notifyObserver("sent", data);
  }

  close(): void {
    this.finish("close");
  }

  private notifyObserver(
    phase: Parameters<TransportFrameHook>[0],
    data?: string | Uint8Array,
  ): void {
    if (!this.observe) return;
    try {
      const observed = this.observe(phase, data);
      if (observed) void observed.catch(() => undefined);
    } catch {
      // Projection errors must not change delivery or transport retirement.
    }
  }

  private checkActive(): boolean {
    if (!this.ended && (this.signal.aborted || Date.now() >= this.expiresAt))
      this.finish("error");
    return !this.ended;
  }

  private armExpiry(): void {
    this.expiryTimer = setTimeout(
      () => {
        if (this.checkActive()) this.armExpiry();
      },
      Math.min(MAX_TIMER_MS, this.expiresAt - Date.now()),
    );
    this.expiryTimer.unref();
  }

  private receive(data: unknown): void {
    try {
      const text =
        typeof data === "string" &&
        Buffer.byteLength(data) <= MAX_SOCKET_MESSAGE_BYTES
          ? data
          : data instanceof ArrayBuffer &&
              data.byteLength <= MAX_SOCKET_MESSAGE_BYTES
            ? this.decoder.decode(data)
            : undefined;
      if (text !== undefined) {
        // Observe arrival before the adapter can synchronously dispatch work.
        this.notifyObserver("message", text);
        if (this.emit("message", { data: text })) return;
      }
    } catch {
      // No provider content is included in a transport error.
    }
    this.finish("error");
  }

  private emit(name: EventName, event: NativeVoiceTransportEvent): boolean {
    let delivered = true;
    for (const listener of this.listeners[name]) {
      try {
        listener(event);
      } catch {
        delivered = false;
      }
    }
    return delivered;
  }

  private finish(name: "error" | "close"): void {
    if (this.ended) return;
    this.ended = true;
    this.notifyObserver(name);
    clearTimeout(this.handshakeTimer);
    clearTimeout(this.expiryTimer);
    this.signal.removeEventListener("abort", this.onRevoke);
    try {
      if (this.socket.readyState < 2) this.socket.close(1000);
    } catch {
      // The local transport fence is already retired.
    }
    this.emit(name, {});
    if (name === "error") this.emit("close", {});
    for (const set of Object.values(this.listeners)) set.clear();
  }
}
