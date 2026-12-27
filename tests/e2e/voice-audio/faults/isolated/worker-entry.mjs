// Starts the built formal Worker with its hosted provider transport. Only the
// socket's address differs: it connects to provider-peer.mjs on loopback. What
// the Worker observes goes to the runner over IPC, with CLOCK_MONOTONIC times.

import { OpenAiRealtimeDuplexSession } from "../../../../../apps/voice-media-worker/dist/providers/native-voice/openai-realtime-duplex-session.js";
import {
  createHostedNativeVoiceTransportFactory,
  subscribeNativeProviderObservation,
} from "../../../../../apps/voice-media-worker/dist/providers/native-voice/hosted-native-websocket.js";
import { main } from "../../../../../apps/voice-media-worker/dist/server.js";

const PEER = process.env.VOICE_FAULT_PROVIDER_URL;
if (new URL(PEER).hostname !== "127.0.0.1") throw new Error("Not loopback");

const report = (type, fields = {}) => {
  const atUs = Number(process.hrtime.bigint() / 1000n);
  if (process.connected) process.send({ type, atUs, ...fields });
};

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

subscribeNativeProviderObservation((event) => report("provider", { event }));

// The session's own events. Reading them changes nothing for the call.
const { connect } = OpenAiRealtimeDuplexSession.prototype;
const watched = new WeakSet();
OpenAiRealtimeDuplexSession.prototype.connect = function (...args) {
  if (!watched.has(this)) {
    watched.add(this);
    this.onEvent((event) => {
      if (["diagnostic", "reconnected", "session_ready"].includes(event.kind))
        report("duplex", {
          kind: event.kind,
          generation: this.getConnectionGeneration(),
          code: event.code,
          detail: event.detail,
          sessionId: event.sessionId,
        });
    });
  }
  return connect.apply(this, args);
};

class LoopbackSocket extends WebSocket {
  constructor(_endpoint, options) {
    super(PEER, options);
  }
}

await main({
  nativeVoiceTransportFactory: createHostedNativeVoiceTransportFactory(
    { provider: "openai", modelId: "gpt-realtime" },
    {
      expiresAt: Date.now() + 60 * 60 * 1000,
      signal: new AbortController().signal,
      allowsTarget: () => true,
    },
    LoopbackSocket,
  ),
});
