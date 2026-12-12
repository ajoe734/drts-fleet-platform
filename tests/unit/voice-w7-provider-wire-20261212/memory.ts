import { createHash } from "node:crypto";
import { onTestFinished } from "vitest";
import {
  createHostedNativeVoiceTransportFactory,
  hostedNativeVoiceEndpoint,
  subscribeNativeProviderObservation,
  type HostedNativeVoiceTarget,
} from "../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket";
import type { NativeProviderObservation } from "../../../apps/voice-media-worker/src/providers/native-voice/native-provider-observation";

export const openAI = { provider: "openai", modelId: "offline-model" } as const;
export const vertex = {
  provider: "gemini_vertex",
  modelId: "offline-model",
  project: "offline-project",
  location: "us-central1",
  apiVersion: "v1",
} as const;
export const token = "synthetic-credential";
export const headers = { Authorization: "Bearer " + token };
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export function collect() {
  const events: NativeProviderObservation[] = [];
  const stop = subscribeNativeProviderObservation((event) => {
    events.push(event);
  });
  onTestFinished(stop);
  return { events, stop };
}

export class MemorySocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  binaryType: "blob" | "arraybuffer" = "blob";
  sent: string[] = [];
  failSend = false;
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  send(data: string | Uint8Array) {
    if (this.failSend) throw new Error("synthetic send failure");
    this.sent.push(
      typeof data === "string" ? data : new TextDecoder().decode(data),
    );
  }
  receive(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  frame(value: unknown) {
    this.receive(JSON.stringify(value));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

export function fixture(
  target: HostedNativeVoiceTarget = openAI,
  allowed = true,
  expiresAt = Date.now() + 60_000,
) {
  const sockets: MemorySocket[] = [];
  const revoke = new AbortController();
  onTestFinished(() => revoke.abort());
  const factory = createHostedNativeVoiceTransportFactory(
    target,
    {
      expiresAt,
      signal: revoke.signal,
      allowsTarget: () => allowed,
    },
    class extends MemorySocket {
      constructor() {
        super();
        sockets.push(this);
      }
    },
  );
  const url = hostedNativeVoiceEndpoint(target);
  const connect = () => {
    const transport = factory(url, headers);
    const socket = sockets.at(-1)!;
    socket.open();
    return { transport, socket };
  };
  return { sockets, factory, url, connect, revoke };
}

export function done(
  callId: string,
  name = "search_service_knowledge",
  args: unknown = { query: "synthetic question" },
) {
  return {
    type: "response.function_call_arguments.done",
    event_id: "event-" + callId,
    response_id: "original-response",
    item_id: "item-" + callId,
    output_index: 0,
    call_id: callId,
    name,
    arguments: JSON.stringify(args),
  };
}

export const delta = {
  type: "response.function_call_arguments.delta",
  event_id: "first-fragment",
  response_id: "original-response",
  item_id: "item-first-call",
  output_index: 0,
  call_id: "first-call",
  delta: '{"query":"synthetic ',
};

export function output(id: string) {
  return JSON.stringify({
    type: "conversation.item.create",
    item: {
      type: "function_call_output",
      call_id: id,
      output: '{"answer":"synthetic-result"}',
    },
  });
}
