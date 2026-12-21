import { createRequire } from "node:module";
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

globalThis.WebSocket = observeVertex(WebSocket, {
  endpoint,
  contracts: require("@drts/contracts"),
  publish: (message) => process.send(message),
  stop() {
    process.send({ stop: true });
    process.exit(78);
  },
});
