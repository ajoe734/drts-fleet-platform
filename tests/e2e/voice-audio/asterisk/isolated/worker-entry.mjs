// Starts the built formal Worker with the provider socket replaced. The runner
// reads the provider session count over IPC while the Worker is still up.

import { main } from "../../../../../apps/voice-media-worker/dist/server.js";
import { audioProvider } from "./failover-provider.mjs";
import { createProviderDouble } from "./provider-double.mjs";

// The Worker turns a refused API call into a hangup without a word. Keep each
// request's outcome in this run's private log, and the body of a refusal.
const { fetch: send } = globalThis;
const failover = process.env.VOICE_ISOLATED_FAILOVER;
const admissions = [];
const closures = [];
const hangups = [];
globalThis.fetch = async (input, init) => {
  const route = `${init?.method ?? "GET"} ${new URL(input?.url ?? input).pathname}`;
  try {
    const response = await send(input, init);
    if (failover && route.startsWith("DELETE /ari/channels/")) {
      hangups.push({
        channel: decodeURIComponent(route.split("/").at(-1)),
        status: response.status,
      });
    }
    if (failover && route === "POST /api/callcenter/voice/pbx/admissions") {
      const { data } = await response.clone().json();
      admissions.push({
        status: response.status,
        channel: JSON.parse(init.body).providerCallId,
        session: data?.session_id ?? data?.sessionId,
        leg: data?.carrier_leg_id ?? data?.carrierLegId,
        recording: data?.recording_eligible ?? data?.recordingEligible,
      });
    }
    if (failover && route.endsWith("/pbx-handoff-carrier-close")) {
      const { data } = await response.clone().json();
      closures.push({
        status: response.status,
        session: route.split("/").at(-2),
        channel: JSON.parse(init.body).carrierChannelId,
        closed: data?.session_closed ?? data?.sessionClosed,
      });
    }
    const body = response.ok ? "" : await response.clone().text();
    console.error(`[fetch] ${route} ${response.status} ${body}`);
    return response;
  } catch (error) {
    console.error(`[fetch] ${route} ${error.name} ${error.cause?.code ?? ""}`);
    throw error;
  }
};

const provider = failover
  ? audioProvider(failover)
  : createProviderDouble({
      reply: process.env.VOICE_ISOLATED_PROVIDER_REPLY !== "false",
    });
process.on("message", (message) => {
  if (message === "provider-stats")
    process.send({
      ...provider.stats(),
      ...(failover && { admissions, closures, hangups }),
    });
});
await main({ nativeVoiceTransportFactory: provider.transportFactory });
