import type { NativeVoiceTransportFactory } from "./duplex-transport";
import {
  createNativeProviderProjection,
  type NativeProviderObservation,
} from "./native-provider-observation";
import {
  FramedNetworkTransport,
  authorizedBearerHeader,
  resolveNodeWebSocketConstructor,
  type NetworkTransportSocket,
  type NetworkTransportSocketConstructor,
} from "./native-network-transport";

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

/** VCS-TRANSPORT-001: kept as an alias so existing callers that reference
 * this hosted-specific name keep working unchanged; the real socket
 * constructor contract now lives in `./native-network-transport`. */
export type HostedSocketConstructor = NetworkTransportSocketConstructor;

type Observer = (event: NativeProviderObservation) => void;
const observers = new Map<symbol, Observer>();

/** Open connections a current subscriber observes, by the digest in its
 * events. */
const observedConnections = new Map<
  string,
  { readonly subscriptions: readonly symbol[]; readonly close: () => void }
>();

/** Subscribe before starting the hosted run. Only new connections in this
 * process are observed. Unsubscribe also detaches from existing connections. */
export function subscribeNativeProviderObservation(
  observer: Observer,
): () => void {
  const key = Symbol();
  observers.set(key, observer);
  return () => {
    observers.delete(key);
    for (const [connection, { subscriptions }] of observedConnections)
      if (!subscriptions.some((other) => observers.has(other)))
        observedConnections.delete(connection);
  };
}

/** Closes one open connection through the transport's own close, so the call
 * handles it like any provider disconnect. Only a caller in this process can
 * reach it, and only while the connection has a subscriber. Returns false and
 * closes nothing for an unknown or already closed connection. */
export function closeObservedNativeProviderConnection(
  connectionSha256: string,
): boolean {
  const connection = observedConnections.get(connectionSha256);
  connection?.close();
  return connection !== undefined;
}

function observeConnection(
  provider: HostedNativeVoiceTarget["provider"],
  close: () => void,
) {
  if (!observers.size) return undefined;
  // Keep subscription keys only, so stopping releases the listener even
  // while an old socket is open. Later subscribers cannot inherit its calls.
  const subscriptions = [...observers.keys()];
  const project = createNativeProviderProjection(provider, (event) => {
    if (event.event_type === "provider_connected")
      observedConnections.set(event.connection_sha256, {
        subscriptions,
        close,
      });
    else if (event.event_type === "provider_disconnected")
      observedConnections.delete(event.connection_sha256);
    for (const key of subscriptions) {
      const observer = observers.get(key);
      if (!observer) continue;
      try {
        void Promise.resolve(observer(event)).catch(() => undefined);
      } catch {
        // An observer cannot fail a call or prevent delivery to its peers.
      }
    }
  });
  return (...args: Parameters<typeof project>) => {
    if (subscriptions.some((key) => observers.has(key))) project(...args);
  };
}

const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}(?![\s\S])/;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9](?![\s\S])/;
const VERTEX_LOCATION =
  /^(?:global|[a-z]+-[a-z]+[0-9]+(?:-[a-z]+[0-9]+)?)(?![\s\S])/;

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
    const authorization = authorizedBearerHeader(headers);
    const Constructor = Socket ?? resolveNodeWebSocketConstructor();
    let socket: NetworkTransportSocket | undefined;
    try {
      if (signal.aborted || Date.now() >= expiresAt)
        throw new Error("Hosted voice access expired.");
      socket = new Constructor(endpoint, {
        headers: { Authorization: authorization },
      });
      const transport: FramedNetworkTransport = new FramedNetworkTransport(
        socket,
        expiresAt,
        signal,
        vertexModel ? (data) => validVertexSetup(data, vertexModel) : undefined,
        observeConnection(pinned.provider, () => transport.close()),
      );
      return transport;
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
