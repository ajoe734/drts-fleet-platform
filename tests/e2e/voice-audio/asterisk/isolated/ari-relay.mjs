// TCP relay between the formal Worker and the isolated PBX. ARI gives an
// application one event WebSocket, so the probes read a copy of the Worker's own
// stream. Bytes pass through unchanged in both directions. The one exception is
// the Worker's Close frame: the relay answers it and keeps the PBX side open, so
// the end-of-call events still reach the probes.

import { once } from "node:events";
import { createConnection, createServer } from "node:net";

const CLOSE = 0x8;
const MAX_HEADER_BYTES = 16 * 1024;

/** Splits a WebSocket byte stream into frames (RFC 6455 section 5.2). */
export function frameReader(onFrame) {
  let pending = Buffer.alloc(0);
  return (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      let length = pending[1] & 0x7f;
      let start = 2;
      if (length === 126) start = 4;
      if (length === 127) start = 10;
      if (pending.length < start) return;
      if (length === 126) length = pending.readUInt16BE(2);
      if (length === 127) length = Number(pending.readBigUInt64BE(2));
      if (pending[1] & 0x80) start += 4;
      const end = start + length;
      if (pending.length < end) return;
      onFrame({
        final: Boolean(pending[0] & 0x80),
        opcode: pending[0] & 0x0f,
        payload: pending.subarray(start, end),
        bytes: pending.subarray(0, end),
      });
      pending = pending.subarray(end);
    }
  };
}

/** Holds bytes until the blank line that ends an HTTP header. */
function headerThen(onHeader, onBody) {
  let held = Buffer.alloc(0);
  let done = false;
  return (chunk) => {
    if (done) return onBody(chunk);
    held = Buffer.concat([held, chunk]);
    const end = held.indexOf("\r\n\r\n");
    if (end < 0) {
      if (held.length > MAX_HEADER_BYTES)
        throw new Error("HTTP header too long");
      return;
    }
    done = true;
    onHeader(held.subarray(0, end + 4));
    if (held.length > end + 4) onBody(held.subarray(end + 4));
  };
}

/**
 * Listens on `port` and forwards to `target`, both on 127.0.0.1. `onEvent` gets
 * each ARI event's text. `onGap` is called when events may have been missed.
 */
export async function startAriRelay({ port, target, onEvent, onGap }) {
  const sockets = new Set();
  let closing = false;
  let markConnected;
  const connected = new Promise((resolve) => (markConnected = resolve));

  function relayEvents(client, upstream, request) {
    // Without this, Asterisk stops sending a channel's events once it leaves Stasis.
    if (!/^GET \S*[?&]subscribeAll=true[& ]/u.test(request)) {
      onGap("no_subscribe_all");
    }
    let text = [];
    const fromPbx = frameReader(({ final, opcode, payload }) => {
      if (opcode > 0x2) return;
      text.push(Buffer.from(payload));
      if (!final) return;
      onEvent(Buffer.concat(text).toString("utf8"));
      text = [];
    });
    const answered = headerThen((header) => {
      if (/^HTTP\/1\.1 101 /u.test(header.toString("latin1"))) markConnected();
    }, fromPbx);
    upstream.on("data", (chunk) => {
      if (client.writable) client.write(chunk);
      answered(chunk);
    });
    // The Worker may go away first. Only the PBX or close() ends the PBX side.
    upstream.on("close", () => {
      client.destroy();
      if (!closing) onGap("pbx_closed");
    });
    return frameReader(({ opcode, bytes }) => {
      if (opcode !== CLOSE) return void upstream.write(bytes);
      client.end(Buffer.from([0x80 | CLOSE, 0]));
    });
  }

  const server = createServer((client) => {
    const upstream = createConnection({ host: "127.0.0.1", port: target });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
    }
    let fromWorker;
    client.on(
      "data",
      headerThen(
        (header) => {
          upstream.write(header);
          const request = header.toString("latin1");
          if (/^GET \/ari\/events[? ]/u.test(request)) {
            fromWorker = relayEvents(client, upstream, request);
            return;
          }
          upstream.on("data", (chunk) => client.write(chunk));
          upstream.on("close", () => client.destroy());
          client.on("close", () => upstream.destroy());
          fromWorker = (chunk) => upstream.write(chunk);
        },
        (chunk) => fromWorker(chunk),
      ),
    );
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");

  return {
    port: server.address().port,
    connected,
    async close() {
      closing = true;
      const closed = once(server, "close");
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
