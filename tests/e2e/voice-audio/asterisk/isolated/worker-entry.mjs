// Starts the built formal Worker with the provider socket replaced. The runner
// reads the provider session count over IPC while the Worker is still up.

import { main } from "../../../../../apps/voice-media-worker/dist/server.js";
import { createProviderDouble } from "./provider-double.mjs";

const provider = createProviderDouble({
  reply: process.env.VOICE_ISOLATED_PROVIDER_REPLY !== "false",
});
process.on("message", (message) => {
  if (message === "provider-stats") process.send(provider.stats());
});
await main({ nativeVoiceTransportFactory: provider.transportFactory });
