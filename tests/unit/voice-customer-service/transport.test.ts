import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FramedNetworkTransport,
  HANDSHAKE_TIMEOUT_MS,
  MAX_QUEUED_BYTES,
  MAX_SOCKET_MESSAGE_BYTES,
  authorizedBearerHeader,
  resolveNodeWebSocketConstructor,
  type NetworkTransportSocket,
} from "../../../apps/voice-media-worker/src/providers/native-voice/native-network-transport";

/** Stands in for a real socket (the external wire boundary) so the
 * transport lifecycle under test -- framing, timeout, close, event
 * normalization -- runs for real against it. */
class FakeTransportSocket extends EventTarget implements NetworkTransportSocket {
  readyState = 0;
  bufferedAmount = 0;
  binaryType: "blob" | "arraybuffer" = "blob";
  readonly sent: Array<Uint8Array | string> = [];
  readonly closed: number[] = [];

  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  send(data: Uint8Array | string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.closed.push(code);
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }

  fail(): void {
    this.dispatchEvent(new Event("error"));
  }

  receive(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

function openedTransport(expiresAt = Date.now() + 30_000) {
  const socket = new FakeTransportSocket();
  const revoke = new AbortController();
  const transport = new FramedNetworkTransport(
    socket,
    expiresAt,
    revoke.signal,
    undefined,
  );
  socket.open();
  return { socket, transport, revoke };
}

describe("VCS-TRANSPORT-001 native network transport", () => {
  afterEach(() => vi.useRealTimers());

  describe("authorizedBearerHeader", () => {
    it("returns the token for exactly one well-formed bearer header", () => {
      expect(
        authorizedBearerHeader({ Authorization: "Bearer real-token.abc~def" }),
      ).toBe("Bearer real-token.abc~def");
    });

    it.each([
      ["no headers", {}],
      [
        "more than one header",
        { Authorization: "Bearer ok", Host: "fixture.invalid" },
      ],
      ["non-bearer scheme", { Authorization: "Basic dGVzdA==" }],
      ["wrong header name", { authorization_token: "Bearer ok" }],
      ["embedded control character", { Authorization: "Bearer ok\n" }],
      ["oversized token", { Authorization: `Bearer ${"a".repeat(4090)}` }],
    ] as const)("rejects %s", (_name, headers) => {
      expect(() => authorizedBearerHeader(headers)).toThrow(
        "single bearer authorization header",
      );
    });
  });

  describe("resolveNodeWebSocketConstructor", () => {
    it("returns the live Node WebSocket when it can carry handshake headers", () => {
      // This suite's own Node/undici runtime is the real target environment
      // (not a fixture substitute), so this assertion only holds when that
      // environment actually satisfies the Undici >= 6.21 handshake-header
      // requirement checked below.
      expect(resolveNodeWebSocketConstructor()).toBe(globalThis.WebSocket);
    });

    it("fails closed -- not to a fixture -- when no WebSocket global exists", () => {
      const original = globalThis.WebSocket;
      // @ts-expect-error -- deliberately removing the global for this case
      delete globalThis.WebSocket;
      try {
        expect(() => resolveNodeWebSocketConstructor()).toThrow(
          "Native voice transport needs a Node WebSocket implementation",
        );
      } finally {
        globalThis.WebSocket = original;
      }
    });

    it("fails closed when the Undici handshake-header capability is too old", () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        process.versions,
        "undici",
      )!;
      Object.defineProperty(process.versions, "undici", {
        ...descriptor,
        value: "6.20.0",
      });
      try {
        expect(() => resolveNodeWebSocketConstructor()).toThrow(
          "Native voice transport needs a Node WebSocket implementation",
        );
      } finally {
        Object.defineProperty(process.versions, "undici", descriptor);
      }
    });
  });

  describe("FramedNetworkTransport success path", () => {
    it("emits open then delivers UTF-8 text and decoded binary messages in order", () => {
      const socket = new FakeTransportSocket();
      const transport = new FramedNetworkTransport(
        socket,
        Date.now() + 30_000,
        new AbortController().signal,
        undefined,
      );
      const opened = vi.fn();
      const messages = vi.fn();
      transport.addEventListener("open", opened);
      transport.addEventListener("message", messages);

      socket.open();
      expect(opened).toHaveBeenCalledExactlyOnceWith({});
      transport.send('{"hello":"world"}');
      expect(socket.sent).toEqual(['{"hello":"world"}']);

      socket.receive('{"ack":true}');
      socket.receive(new TextEncoder().encode("完成").buffer);
      expect(messages.mock.calls).toEqual([
        [{ data: '{"ack":true}' }],
        [{ data: "完成" }],
      ]);
    });

    it("closes cleanly on caller-initiated close without raising an error", () => {
      const { socket, transport } = openedTransport();
      const closed = vi.fn();
      const failed = vi.fn();
      transport.addEventListener("close", closed);
      transport.addEventListener("error", failed);

      transport.close();

      expect(socket.closed).toEqual([1000]);
      expect(closed).toHaveBeenCalledExactlyOnceWith({});
      expect(failed).not.toHaveBeenCalled();
      // A second close is a no-op, not a second socket.close() call.
      transport.close();
      expect(socket.closed).toEqual([1000]);
    });
  });

  describe("FramedNetworkTransport interruption and error events", () => {
    it("ends the connection and surfaces both error and close when the socket reports an error", () => {
      const { socket, transport } = openedTransport();
      const failed = vi.fn();
      const closed = vi.fn();
      transport.addEventListener("error", failed);
      transport.addEventListener("close", closed);

      socket.fail();

      expect(failed).toHaveBeenCalledExactlyOnceWith({});
      expect(closed).toHaveBeenCalledExactlyOnceWith({});
      expect(socket.closed).toEqual([1000]);
    });

    it("ends the connection as a close (not an error) when the socket reports close directly", () => {
      const { socket, transport } = openedTransport();
      const failed = vi.fn();
      const closed = vi.fn();
      transport.addEventListener("error", failed);
      transport.addEventListener("close", closed);

      socket.closed.length = 0;
      socket.readyState = 3;
      socket.dispatchEvent(new Event("close"));

      expect(closed).toHaveBeenCalledExactlyOnceWith({});
      expect(failed).not.toHaveBeenCalled();
    });

    it("interrupts an active connection when the caller's signal aborts", () => {
      const { socket, transport, revoke } = openedTransport();
      const failed = vi.fn();
      const closed = vi.fn();
      transport.addEventListener("error", failed);
      transport.addEventListener("close", closed);

      revoke.abort("synthetic-redacted-reason");

      expect(failed).toHaveBeenCalledExactlyOnceWith({});
      expect(closed).toHaveBeenCalledExactlyOnceWith({});
      expect(socket.closed).toEqual([1000]);
    });

    it("rejects an immediately-aborted signal before any frame is sent", async () => {
      const socket = new FakeTransportSocket();
      const revoke = new AbortController();
      revoke.abort();
      const transport = new FramedNetworkTransport(
        socket,
        Date.now() + 30_000,
        revoke.signal,
        undefined,
      );
      const failed = vi.fn();
      transport.addEventListener("error", failed);
      await Promise.resolve();
      await Promise.resolve();
      expect(failed).toHaveBeenCalledExactlyOnceWith({});
      expect(socket.closed).toEqual([1000]);
    });
  });

  describe("FramedNetworkTransport fail-closed configuration and frame limits", () => {
    it("rejects an outbound frame before the socket ever opens, instead of queuing it as a fixture would", () => {
      const socket = new FakeTransportSocket();
      const transport = new FramedNetworkTransport(
        socket,
        Date.now() + 30_000,
        new AbortController().signal,
        undefined,
      );
      expect(() => transport.send("{}")).toThrow("socket is not open");
      expect(socket.sent).toEqual([]);
    });

    it("fails the connection without leaking provider detail when the handshake never completes", async () => {
      vi.useFakeTimers();
      const socket = new FakeTransportSocket();
      const transport = new FramedNetworkTransport(
        socket,
        Date.now() + 30_000,
        new AbortController().signal,
        undefined,
      );
      const failed = vi.fn();
      transport.addEventListener("error", failed);

      await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS);

      expect(failed).toHaveBeenCalledExactlyOnceWith({});
      expect(socket.closed).toEqual([1000]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("fails the connection once the configured validity window elapses, even while otherwise healthy", async () => {
      vi.useFakeTimers();
      const { socket, transport } = openedTransport(Date.now() + 500);
      const failed = vi.fn();
      const messages = vi.fn();
      transport.addEventListener("error", failed);
      transport.addEventListener("message", messages);

      await vi.advanceTimersByTimeAsync(500);

      expect(failed).toHaveBeenCalledExactlyOnceWith({});
      expect(messages).not.toHaveBeenCalled();
      expect(socket.closed).toEqual([1000]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("rejects an outbound frame that would overflow the queued-byte budget", () => {
      const { socket, transport } = openedTransport();
      socket.bufferedAmount = MAX_QUEUED_BYTES;
      expect(() => transport.send("{}")).toThrow("outbound frame rejected");
      expect(socket.closed).toEqual([1000]);
    });

    it("fails on an inbound frame that exceeds the message-size budget without delivering it", () => {
      const { socket, transport } = openedTransport();
      const messages = vi.fn();
      const failed = vi.fn();
      transport.addEventListener("message", messages);
      transport.addEventListener("error", failed);

      socket.receive(new ArrayBuffer(MAX_SOCKET_MESSAGE_BYTES + 1));

      expect(messages).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledExactlyOnceWith({});
    });

    it("fails on an inbound frame that is not valid UTF-8 without delivering it", () => {
      const { socket, transport } = openedTransport();
      const messages = vi.fn();
      const failed = vi.fn();
      transport.addEventListener("message", messages);
      transport.addEventListener("error", failed);

      socket.receive(Uint8Array.of(0xc0, 0xaf).buffer);

      expect(messages).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledExactlyOnceWith({});
    });

    it("surfaces a send-time socket failure as a transport error rather than throwing the raw cause", () => {
      const socket = new FakeTransportSocket();
      socket.send = () => {
        throw new Error("synthetic unpublished socket detail");
      };
      const transport = new FramedNetworkTransport(
        socket,
        Date.now() + 30_000,
        new AbortController().signal,
        undefined,
      );
      socket.open();
      expect(() => transport.send("{}")).toThrow(
        "socket could not send a frame",
      );
      expect(socket.closed).toEqual([1000]);
    });
  });

  describe("FramedNetworkTransport first-frame guard", () => {
    it("rejects a first frame that fails the caller's guard, without ever reaching the socket", () => {
      const socket = new FakeTransportSocket();
      const transport = new FramedNetworkTransport(
        socket,
        Date.now() + 30_000,
        new AbortController().signal,
        (data) => typeof data === "string" && data.startsWith("ALLOWED:"),
      );
      socket.open();
      expect(() => transport.send("REJECTED:payload")).toThrow(
        "outbound frame rejected",
      );
      expect(socket.sent).toEqual([]);
      expect(socket.closed).toEqual([1000]);
    });

    it("checks the guard only against the first frame, not later ones", () => {
      const socket = new FakeTransportSocket();
      const guard = vi.fn((data: string | Uint8Array) => data === "ALLOWED:first");
      const transport = new FramedNetworkTransport(
        socket,
        Date.now() + 30_000,
        new AbortController().signal,
        guard,
      );
      socket.open();
      transport.send("ALLOWED:first");
      transport.send("anything-else-now-unchecked");
      expect(guard).toHaveBeenCalledOnce();
      expect(socket.sent).toEqual(["ALLOWED:first", "anything-else-now-unchecked"]);
    });
  });
});
