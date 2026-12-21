import { createRequire } from "node:module";
import { observeReadback } from "./readback-observation.mjs";
import { profile } from "./policy.mjs";
import { observeVertex } from "./provider-trace.mjs";

const require = createRequire(
  new URL(
    "../../../../../apps/voice-media-worker/package.json",
    import.meta.url,
  ),
);
const {
  subscribeNativeProviderObservation,
  hostedNativeVoiceEndpoint,
} = require("./dist/providers/native-voice/hosted-native-websocket.js");
subscribeNativeProviderObservation((event) => process.send({ event }));
const endpoint = hostedNativeVoiceEndpoint({
  provider: "gemini_vertex",
  project: profile.project,
  location: profile.region,
  modelId: profile.model,
  apiVersion: profile.protocol,
});

const readback = observeReadback({
  route: require("./dist/server/native-voice-route.js").NativeVoiceCallRoute
    .prototype,
  echo: require("./dist/media/confirmation-echo-reference.js")
    .ConfirmationEchoReference.prototype,
  gemini: require("./dist/providers/native-voice/gemini-live-duplex-session.js")
    .GeminiLiveDuplexSession.prototype,
});
// Take one snapshot after the call, including failures. Keep IPC off the
// synchronous media path. The image's import-only check has no IPC channel.
if (process.connected)
  process.on("message", (message) => {
    if (message === "readback_stats" && process.connected)
      process.send({ readback_stats: readback.stats }, () => {});
  });

globalThis.WebSocket = observeVertex(WebSocket, {
  readback,
  endpoint,
  contracts: require("@drts/contracts"),
  publish: (message) => process.send(message),
  stop() {
    process.send({ stop: true });
    process.exit(78);
  },
});
