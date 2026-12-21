import { createRequire } from "node:module";
import { publishReadback, readbackClock } from "./readback-ipc.mjs";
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
  now: readbackClock(process.env.READBACK_CLOCK_NS),
  route: require("./dist/server/native-voice-route.js").NativeVoiceCallRoute
    .prototype,
  echo: require("./dist/media/confirmation-echo-reference.js")
    .ConfirmationEchoReference.prototype,
  gemini: require("./dist/providers/native-voice/gemini-live-duplex-session.js")
    .GeminiLiveDuplexSession.prototype,
});
if (process.connected) publishReadback(process, readback);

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
