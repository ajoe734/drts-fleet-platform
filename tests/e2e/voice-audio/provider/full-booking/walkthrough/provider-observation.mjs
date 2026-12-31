// Installed over the Worker's preload. The provider socket and the metadata
// server are replaced first, so the paid run's own observer wraps them.
import { existsSync } from "node:fs";
import { redirectGoogleIdentity } from "../../asterisk/isolated/google-identity.mjs";
import { withScriptedGemini } from "./walkthrough/gemini.mjs";
import { observeRecording } from "./walkthrough/recording.mjs";
import { identityOrigin } from "./walkthrough/shared.mjs";

if (existsSync("/tmp/walkthrough/kill-media-on-end")) {
  process.prependListener("SIGTERM", () => {
    process.kill(process.pid, "SIGKILL");
  });
}

const accessToken =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const upstream = redirectGoogleIdentity(globalThis.fetch, identityOrigin);
globalThis.fetch = async (input, init) =>
  String(input?.url ?? input).startsWith(accessToken)
    ? Response.json({ access_token: "synthetic", expires_in: 3600 })
    : upstream(input, init);
globalThis.WebSocket = withScriptedGemini(globalThis.WebSocket);
await import("./provider-observation.real.mjs");
observeRecording();
