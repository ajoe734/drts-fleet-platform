// Starts the built formal Worker with the provider socket replaced. The runner
// reads the provider session count over IPC while the Worker is still up.

import { main } from "../../../../../apps/voice-media-worker/dist/server.js";
import { createProviderDouble } from "./provider-double.mjs";

// The Worker turns a refused API call into a hangup without a word. Keep each
// request's outcome in this run's private log, and the body of a refusal.
const { fetch: send } = globalThis;
globalThis.fetch = async (input, init) => {
  const route = `${init?.method ?? "GET"} ${new URL(input?.url ?? input).pathname}`;
  try {
    const response = await send(input, init);
    const body = response.ok ? "" : await response.clone().text();
    console.error(`[fetch] ${route} ${response.status} ${body}`);
    return response;
  } catch (error) {
    console.error(`[fetch] ${route} ${error.name} ${error.cause?.code ?? ""}`);
    throw error;
  }
};

const provider = createProviderDouble({
  reply: process.env.VOICE_ISOLATED_PROVIDER_REPLY !== "false",
});
process.on("message", (message) => {
  if (message === "provider-stats") process.send(provider.stats());
});
await main({ nativeVoiceTransportFactory: provider.transportFactory });
