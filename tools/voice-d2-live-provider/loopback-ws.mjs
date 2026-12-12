import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_MAX_FRAME_BYTES = 1_048_576; // 1 MiB

export function computeWebSocketAcceptKey(secWebSocketKey) {
  return createHash("sha1")
    .update(`${secWebSocketKey.trim()}${WS_GUID}`, "utf8")
    .digest("base64");
}

/**
 * Encodes an unmasked RFC 6455 server->client frame (opcode 1=text, 2=binary, 8=close, 9=ping, 10=pong).
 */
export function encodeWsServerFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

/**
 * Decodes zero or more complete RFC 6455 frames from a raw byte buffer.
 * Returns { frames, remainder, error }.
 */
export function decodeWsFrames(
  buffer,
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
) {
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let payloadLen = second & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(offset + 2);
      if (bigLen > BigInt(maxFrameBytes)) {
        return {
          frames,
          remainder: Buffer.alloc(0),
          error: "ws_frame_too_large",
        };
      }
      payloadLen = Number(bigLen);
      headerLen = 10;
    }

    if (payloadLen > maxFrameBytes) {
      return {
        frames,
        remainder: Buffer.alloc(0),
        error: "ws_frame_too_large",
      };
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = headerLen + maskLen + payloadLen;
    if (offset + totalLen > buffer.length) break;

    const payloadStart = offset + headerLen + maskLen;
    const payload = Buffer.allocUnsafe(payloadLen);
    if (masked) {
      const maskStart = offset + headerLen;
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = buffer[payloadStart + i] ^ buffer[maskStart + (i & 3)];
      }
    } else {
      buffer.copy(payload, 0, payloadStart, payloadStart + payloadLen);
    }

    frames.push({ fin, opcode, masked, payload });
    offset += totalLen;
  }

  return {
    frames,
    remainder:
      offset < buffer.length ? buffer.subarray(offset) : Buffer.alloc(0),
    error: null,
  };
}

export class LoopbackWsConnection extends EventEmitter {
  constructor(socket, { maxFrameBytes = DEFAULT_MAX_FRAME_BYTES } = {}) {
    super();
    this.socket = socket;
    this.maxFrameBytes = maxFrameBytes;
    this.buffer = Buffer.alloc(0);
    this.fragmentOpcode = null;
    this.fragmentChunks = [];
    this.closed = false;

    socket.on("data", (chunk) => this.#onData(chunk));
    socket.on("close", () => this.#onClose());
    socket.on("error", () => this.#onClose());
  }

  #onData(chunk) {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const decoded = decodeWsFrames(this.buffer, this.maxFrameBytes);
    if (decoded.error) {
      this.close(1009, decoded.error);
      return;
    }
    this.buffer = decoded.remainder;
    for (const frame of decoded.frames) {
      if (frame.opcode === 0x8) {
        this.close(1000);
        return;
      }
      if (frame.opcode === 0x9) {
        this.#writeRaw(encodeWsServerFrame(0x0a, frame.payload));
        continue;
      }
      if (frame.opcode === 0x0a) {
        continue;
      }
      if (frame.opcode === 0x0) {
        if (this.fragmentOpcode === null) {
          this.close(1002, "unexpected_continuation");
          return;
        }
        this.fragmentChunks.push(frame.payload);
        if (frame.fin) {
          const full = Buffer.concat(this.fragmentChunks);
          const opcode = this.fragmentOpcode;
          this.fragmentOpcode = null;
          this.fragmentChunks = [];
          this.#emitPayload(opcode, full);
        }
        continue;
      }
      if (!frame.fin) {
        this.fragmentOpcode = frame.opcode;
        this.fragmentChunks = [frame.payload];
        continue;
      }
      this.#emitPayload(frame.opcode, frame.payload);
    }
  }

  #emitPayload(opcode, payload) {
    if (opcode === 0x1) {
      this.emit("message", payload.toString("utf8"));
    } else if (opcode === 0x2) {
      this.emit("message", new Uint8Array(payload));
    }
  }

  #writeRaw(buf) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(buf);
    } catch {
      this.#onClose();
    }
  }

  sendText(text) {
    this.#writeRaw(encodeWsServerFrame(0x1, Buffer.from(String(text), "utf8")));
  }

  sendBinary(bytes) {
    this.#writeRaw(encodeWsServerFrame(0x2, Buffer.from(bytes)));
  }

  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    try {
      if (!this.socket.destroyed) {
        this.socket.write(encodeWsServerFrame(0x8, body));
        this.socket.end();
      }
    } catch {
      // Ignore teardown errors on already-closed loopback sockets.
    }
    this.emit("close");
  }

  #onClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
}

export function upgradeLoopbackWebSocket(req, socket, head) {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !key.trim()) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return null;
  }
  const accept = computeWebSocketAcceptKey(key);
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"),
  );
  const conn = new LoopbackWsConnection(socket);
  if (head && head.length > 0) {
    socket.emit("data", head);
  }
  return conn;
}
