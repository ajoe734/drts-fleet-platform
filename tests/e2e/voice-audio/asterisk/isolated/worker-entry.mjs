// Starts the built formal Worker with the provider socket replaced. The runner
// reads the provider session count over IPC while the Worker is still up.

import { main } from "../../../../../apps/voice-media-worker/dist/server.js";
import { createProviderDouble } from "./provider-double.mjs";

// The Worker turns a refused API call into a hangup without a word. Keep each
// request's outcome in this run's private log, and the body of a refusal.
const { fetch: send } = globalThis;
const failover = process.env.VOICE_ISOLATED_FAILOVER === "true";
const admissions = [];
const closures = [];
globalThis.fetch = async (input, init) => {
  const route = `${init?.method ?? "GET"} ${new URL(input?.url ?? input).pathname}`;
  try {
    const response = await send(input, init);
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

const provider = createProviderDouble({
  reply: process.env.VOICE_ISOLATED_PROVIDER_REPLY !== "false",
});
process.on("message", (message) => {
  if (message === "provider-stats")
    process.send({
      ...provider.stats(),
      ...(failover && { admissions, closures }),
    });
});
// Keep the same provider turn audible across the rejection and second
// admission. Only the synthetic provider emits a longer reply. No additional
// tool request, media socket or call is created.
function longReply(...args) {
  const socket = provider.transportFactory(...args);
  const listen = socket.addEventListener;
  socket.addEventListener = (name, receive) => {
    if (name !== "message") return listen(name, receive);
    listen(name, (message) => {
      const event = JSON.parse(message.data);
      if (event.type !== "response.output_audio.delta") return receive(message);
      const chunk = Buffer.from(event.delta, "base64");
      event.delta = Buffer.concat(Array(6).fill(chunk)).toString("base64");
      receive({ data: JSON.stringify(event) });
    });
  };
  return socket;
}
await main({
  nativeVoiceTransportFactory: failover ? longReply : provider.transportFactory,
});
