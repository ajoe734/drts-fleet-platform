import { createRequire } from "node:module";
import path from "node:path";

function sendObs(payload) {
  try {
    if (typeof process.send === "function") {
      process.send({ channel: "sim_obs", ...payload });
    }
  } catch {
    // Ignore IPC channel closure during shutdown.
  }
}

function decodeWireText(wire) {
  if (typeof wire === "string") return wire;
  if (wire instanceof ArrayBuffer) return Buffer.from(wire).toString("utf8");
  if (ArrayBuffer.isView(wire)) {
    return Buffer.from(wire.buffer, wire.byteOffset, wire.byteLength).toString(
      "utf8",
    );
  }
  return null;
}

if (process.env.SIM_OBSERVE_PROVIDER === "1") {
  try {
    const require = createRequire(import.meta.url);
    const workerDistDir = path.dirname(
      process.env.SIM_WORKER_ENTRYPOINT || "/app/worker/dist/server.js",
    );
    const hostedWsMod = require(
      path.join(
        workerDistDir,
        "providers/native-voice/hosted-native-websocket.js",
      ),
    );
    const geminiMod = require(
      path.join(
        workerDistDir,
        "providers/native-voice/gemini-live-duplex-session.js",
      ),
    );

    if (typeof hostedWsMod.subscribeNativeProviderObservation === "function") {
      hostedWsMod.subscribeNativeProviderObservation((event) => {
        sendObs({
          source: "transport",
          event_type: event.event_type,
          ...(event.termination ? { termination: event.termination } : {}),
          ...(event.tool_name ? { tool_name: event.tool_name } : {}),
        });
      });
    }

    const GeminiProto = geminiMod.GeminiLiveDuplexSession?.prototype;
    if (GeminiProto && typeof GeminiProto.emit === "function") {
      const origEmit = GeminiProto.emit;
      GeminiProto.emit = function (event) {
        try {
          if (event && typeof event === "object") {
            sendObs({
              source: "duplex",
              kind: event.kind,
              ...(event.code ? { code: String(event.code).slice(0, 80) } : {}),
              ...(event.message
                ? { message: String(event.message).slice(0, 160) }
                : {}),
              ...(event.status
                ? { status: String(event.status).slice(0, 40) }
                : {}),
              ...(event.reason
                ? { reason: String(event.reason).slice(0, 80) }
                : {}),
              ...(event.audio?.byteLength
                ? { audio_bytes: event.audio.byteLength }
                : {}),
            });
          }
        } catch {
          // Passive observer must never affect duplex session emit.
        }
        return origEmit.call(this, event);
      };
    }

    if (GeminiProto && typeof GeminiProto.receive === "function") {
      const origReceive = GeminiProto.receive;
      GeminiProto.receive = function (connection, wire) {
        try {
          const text = decodeWireText(wire);
          if (text) {
            const msg = JSON.parse(text);
            if (msg && typeof msg === "object") {
              if (msg.setupComplete) {
                sendObs({ source: "wire", kind: "setupComplete" });
              }
              if (msg.goAway) {
                sendObs({ source: "wire", kind: "goAway" });
              }
              const functionCalls = msg.toolCall?.functionCalls;
              if (Array.isArray(functionCalls)) {
                for (const fc of functionCalls) {
                  if (typeof fc?.name === "string" && fc.name) {
                    sendObs({
                      source: "wire",
                      kind: `toolCall:${fc.name.slice(0, 60)}`,
                    });
                  }
                }
              }
              const sc = msg.serverContent;
              if (sc && typeof sc === "object") {
                if (sc.interrupted === true) {
                  sendObs({ source: "wire", kind: "interrupted" });
                }
                if (sc.turnComplete === true) {
                  sendObs({ source: "wire", kind: "turnComplete" });
                }
                const parts = sc.modelTurn?.parts;
                if (Array.isArray(parts)) {
                  for (const part of parts) {
                    const mime = part?.inlineData?.mimeType;
                    if (typeof mime === "string" && mime) {
                      sendObs({
                        source: "wire",
                        kind: `mime:${mime.slice(0, 60)}`,
                      });
                    }
                  }
                }
              }
            }
          }
        } catch {
          // Passive wire peek must never affect candidate decode path.
        }
        return origReceive.call(this, connection, wire);
      };
    }
  } catch {
    // Safe no-op if compiled worker dist is not mounted.
  }
}
