/**
 * The minimal WebSocket surface this worker's own PBX-side connections
 * (the ARI event stream, and each call's outbound ExternalMedia
 * connection) need -- the same shape `./server/provider-composition.ts`'s
 * `TwmWebSocketLike` already uses for the unrelated TWM provider, kept
 * separate here since this worker has no reason to share a transport
 * abstraction across two otherwise-unrelated providers.
 */
export interface PbxWebSocketEvent {
  data?: string | ArrayBuffer | Buffer | Uint8Array | undefined;
  code?: number | undefined;
  reason?: string | undefined;
}

export interface PbxWebSocketLike {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: PbxWebSocketEvent) => void,
  ): void;
}

export type PbxWebSocketFactory = (
  url: string,
) => PbxWebSocketLike;

class NativePbxWebSocket implements PbxWebSocketLike {
  constructor(private readonly socket: WebSocket) {}

  send(data: string | Uint8Array): void {
    this.socket.send(data);
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: PbxWebSocketEvent) => void,
  ): void {
    this.socket.addEventListener(type, (event: Event) => {
      if (type === "message") {
        listener({ data: (event as MessageEvent).data });
      } else if (type === "close") {
        const closeEvent = event as CloseEvent;
        listener({ code: closeEvent.code, reason: closeEvent.reason });
      } else {
        listener({});
      }
    });
  }
}

/** Real transport factory using Node's built-in global `WebSocket` (the
 * same convention `./server/provider-composition.ts`'s
 * `buildTwmWebSocketFactory` already relies on). Explicitly sets
 * `binaryType = "arraybuffer"`: the WHATWG default is `"blob"`, and
 * `Blob.arrayBuffer()` is async, which `ExternalMediaSocket`'s
 * synchronous message handler cannot wait on without buffering a
 * microtask gap per binary frame -- every byte of a carrier audio frame
 * must be available synchronously the instant the message event fires. */
export function createNativePbxWebSocketFactory(): PbxWebSocketFactory {
  return (url: string) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    return new NativePbxWebSocket(socket);
  };
}
