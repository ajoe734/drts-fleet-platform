import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
} from "./duplex-transport";

export type HostedNativeVoiceTarget =
  | { readonly provider: "openai"; readonly modelId: string }
  | {
      readonly provider: "gemini_vertex";
      readonly modelId: string;
      readonly project: string;
      readonly location: string;
      readonly apiVersion: "v1" | "v1beta1";
    };

export interface HostedNativeVoiceAccess {
  readonly expiresAt: number;
  readonly signal: AbortSignal;
  /** Verifies the target against the current signed hosted run. The
   * executor owns this check and the cancellation signal. */
  allowsTarget(target: HostedNativeVoiceTarget): boolean;
}

interface HostedSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType: "blob" | "arraybuffer";
  send(data: string | Uint8Array): void;
  close(code?: number): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
}

export type HostedSocketConstructor = new (
  endpoint: string,
  options: { headers: { Authorization: string } },
) => HostedSocket;

type EventName = "open" | "message" | "error" | "close";
type Listener = (event: NativeVoiceTransportEvent) => void;

const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_SOCKET_MESSAGE_BYTES = 1024 * 1024;
const MAX_QUEUED_BYTES = 256 * 1024;
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(?![\s\S])/;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9](?![\s\S])/;
const VERTEX_LOCATION =
  /^(?:global|[a-z]+-[a-z]+[0-9]+(?:-[a-z]+[0-9]+)?)(?![\s\S])/;
const BEARER_HEADER = /^Bearer [a-zA-Z0-9._~+/-]+=*(?![\s\S])/i;

function nodeSocket(): HostedSocketConstructor {
  const [major = 0, minor = 0] = (process.versions.undici ?? "")
    .split(".")
    .map(Number);
  if (
    typeof globalThis.WebSocket !== "function" ||
    !(major > 6 || (major === 6 && minor >= 21))
  ) {
    throw new Error(
      "Hosted voice needs a Node WebSocket implementation with handshake headers.",
    );
  }
  // Node's bundled Undici accepts WebSocketInit. Browser ambient types
  // only expose the standard subprotocol parameter.
  return globalThis.WebSocket as unknown as HostedSocketConstructor;
}

export function hostedNativeVoiceEndpoint(
  target: HostedNativeVoiceTarget,
): string {
  if (!MODEL_ID.test(target.modelId))
    throw new Error("Invalid hosted voice model.");
  if (target.provider === "openai")
    return `wss://api.openai.com/v1/realtime?model=${target.modelId}`;
  if (
    target.provider !== "gemini_vertex" ||
    !PROJECT_ID.test(target.project) ||
    !VERTEX_LOCATION.test(target.location) ||
    (target.apiVersion !== "v1" && target.apiVersion !== "v1beta1")
  ) {
    throw new Error("Invalid hosted Vertex voice target.");
  }
  const host =
    target.location === "global"
      ? "aiplatform.googleapis.com"
      : `${target.location}-aiplatform.googleapis.com`;
  return `wss://${host}/ws/google.cloud.aiplatform.${target.apiVersion}.LlmBidiService/BidiGenerateContent`;
}

function authorizedHeader(headers: Readonly<Record<string, string>>): string {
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
      "Hosted voice requires a single bearer authorization header.",
    );
  }
  return entry[1];
}

function validVertexSetup(data: string | Uint8Array, model: string): boolean {
  if (typeof data !== "string") return false;
  try {
    const frame: unknown = JSON.parse(data);
    if (
      !frame ||
      typeof frame !== "object" ||
      !("setup" in frame) ||
      Object.keys(frame).length !== 1
    )
      return false;
    const setup = frame.setup;
    return (
      !!setup &&
      typeof setup === "object" &&
      "model" in setup &&
      setup.model === model
    );
  } catch {
    return false;
  }
}

class HostedNativeWebSocket implements NativeVoiceTransportLike {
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
    private readonly socket: HostedSocket,
    private readonly expiresAt: number,
    private readonly signal: AbortSignal,
    private readonly vertexModel: string | undefined,
  ) {
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      clearTimeout(this.handshakeTimer);
      if (this.checkActive() && !this.emit("open", {})) this.finish("error");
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
      throw new Error("Hosted voice socket is not open.");
    const bytes =
      typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
    if (
      bytes + this.socket.bufferedAmount > MAX_QUEUED_BYTES ||
      (!this.hasSent &&
        this.vertexModel &&
        !validVertexSetup(data, this.vertexModel))
    ) {
      this.finish("error");
      throw new Error("Hosted voice outbound frame rejected.");
    }
    try {
      this.socket.send(data);
      this.hasSent = true;
    } catch {
      this.finish("error");
      throw new Error("Hosted voice socket could not send a frame.");
    }
  }

  close(): void {
    this.finish("close");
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
      if (text !== undefined && this.emit("message", { data: text })) return;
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

/** The executor supplies access from the signed run. Creating a factory is
 * inert. Socket construction is gated separately on every connect. */
export function createHostedNativeVoiceTransportFactory(
  target: HostedNativeVoiceTarget,
  access: HostedNativeVoiceAccess,
  Socket?: HostedSocketConstructor,
): NativeVoiceTransportFactory {
  const pinned = Object.freeze({ ...target });
  const endpoint = hostedNativeVoiceEndpoint(pinned);
  const vertexModel =
    pinned.provider === "gemini_vertex"
      ? `projects/${pinned.project}/locations/${pinned.location}/publishers/google/models/${pinned.modelId}`
      : undefined;
  return (url, headers) => {
    const { expiresAt, signal } = access;
    let allowed = false;
    try {
      allowed =
        url === endpoint &&
        Number.isSafeInteger(expiresAt) &&
        Date.now() < expiresAt &&
        !signal.aborted &&
        access.allowsTarget(pinned) === true &&
        !signal.aborted &&
        Date.now() < expiresAt;
    } catch {
      // Authorization-provider details are not raised through the transport.
    }
    if (!allowed) throw new Error("Hosted voice target is not authorized.");
    const authorization = authorizedHeader(headers);
    const Constructor = Socket ?? nodeSocket();
    let socket: HostedSocket | undefined;
    try {
      if (signal.aborted || Date.now() >= expiresAt)
        throw new Error("Hosted voice access expired.");
      socket = new Constructor(endpoint, {
        headers: { Authorization: authorization },
      });
      return new HostedNativeWebSocket(socket, expiresAt, signal, vertexModel);
    } catch {
      try {
        socket?.close(1000);
      } catch {
        // Preserve the sanitized initialization failure below.
      }
      throw new Error("Hosted voice socket could not be initialized.");
    }
  };
}
