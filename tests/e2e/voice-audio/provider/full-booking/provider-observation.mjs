import { createRequire } from "node:module";
import { profile, reservationMicros, usageSample } from "./policy.mjs";
const require = createRequire(import.meta.url);
const {
  subscribeNativeProviderObservation,
  hostedNativeVoiceEndpoint,
} = require("../../../../../apps/voice-media-worker/dist/providers/native-voice/hosted-native-websocket.js");
subscribeNativeProviderObservation((event) => process.send({ event }));
const endpoint = hostedNativeVoiceEndpoint({
  provider: "gemini_vertex",
  project: profile.project,
  location: profile.region,
  modelId: profile.model,
  apiVersion: profile.protocol,
});

// Observe actual endpoints and incoming usage without changing transport
// contents or requesting transcripts. Gemini uses a second, isolated socket
// for the caller's confirmation. Both are charged to the same call.
let connections = 0;
let spend = 0;
function stop() {
  process.send({ stop: true });
  process.exit(78);
}
globalThis.WebSocket = class extends WebSocket {
  constructor(url, options) {
    const vertex = String(url) === endpoint;
    if (!vertex && !String(url).startsWith("ws://127.0.0.1:")) stop();
    if (vertex && ++connections > 2) stop();
    super(url, options);
    if (!vertex) return;
    const socket = connections;
    process.send({ socket });
    this.addEventListener("message", async ({ data }) => {
      try {
        const frame = JSON.parse(
          typeof data === "string"
            ? data
            : data instanceof Blob
              ? await data.text()
              : Buffer.from(data).toString("utf8"),
        );
        if (frame.setupComplete) process.send({ socket, ready: true });
        if (frame.usageMetadata) {
          const usage = usageSample(frame.usageMetadata);
          spend += usage.micros;
          process.send({ socket, usage });
          // Reserve the remaining 40% for in-flight or delayed accounting.
          if (spend >= reservationMicros * 0.6) stop();
        }
        if (frame.serverContent?.turnComplete)
          process.send({ socket, complete: true });
      } catch {
        stop();
      }
    });
  }
};
