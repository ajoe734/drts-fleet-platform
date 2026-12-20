import { createHash, randomUUID } from "node:crypto";
import {
  VOICE_AGENT_TOOL_NAMES,
  type VoiceAgentToolName,
} from "@drts/contracts";
import type { HostedNativeVoiceTarget } from "./hosted-native-websocket";
import type { TransportFrameHook } from "./native-network-transport";

/**
 * Private runner input, not a public evidence record. Sequence is per socket.
 * A done frame is not proof of execution. Join the actual dispatcher/API
 * observation independently before evaluating VA-R01. Call hashes use the
 * original wire ID (Gemini's adapter adds its own generation prefix later).
 * Only OpenAI supplies a response ID. A Gemini array is not a turn identity.
 */
export interface NativeProviderObservation {
  readonly provider: HostedNativeVoiceTarget["provider"];
  readonly connection_sha256: string;
  readonly sequence: number;
  readonly event_type:
    | "provider_connected"
    | "provider_disconnected"
    | "response_created"
    | "response_done"
    | "argument_delta"
    | "arguments_complete"
    | "tool_result_sent"
    | "response_create";
  readonly call_id_sha256?: string;
  readonly provider_turn_sha256?: string;
  readonly event_id_sha256?: string;
  readonly tool_name?: VoiceAgentToolName;
  readonly termination?: "close" | "error";
}

type Fields = Omit<
  NativeProviderObservation,
  "provider" | "connection_sha256" | "sequence"
>;
type Binding = Pick<Fields, "provider_turn_sha256" | "tool_name">;
const tools = new Set<string>(VOICE_AGENT_TOOL_NAMES);
const MAX_BINDINGS = 512;

function digest(id: string): string {
  return createHash("sha256").update(id, "utf8").digest("hex");
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function tool(value: unknown): value is VoiceAgentToolName {
  return typeof value === "string" && tools.has(value);
}

/** Each connection has its own bounded digest-only result lookup. Never
 * retain frames, message fragments, model text, argument values or audio. */
export function createNativeProviderProjection(
  provider: NativeProviderObservation["provider"],
  observe: (event: NativeProviderObservation) => void,
): TransportFrameHook {
  const connection = digest(randomUUID());
  const calls = new Map<string, Binding | null>();
  let sequence = 0;
  let opened = false;
  let closed = false;

  function emit(fields: Fields) {
    observe(
      Object.freeze({
        provider,
        connection_sha256: connection,
        sequence: ++sequence,
        ...fields,
      }),
    );
  }

  function complete(call: string, binding: Binding, event?: string) {
    const id = digest(call);
    const prior = calls.get(id);
    if (prior === undefined && calls.size < MAX_BINDINGS)
      calls.set(id, binding);
    else if (
      prior &&
      (prior.provider_turn_sha256 !== binding.provider_turn_sha256 ||
        prior.tool_name !== binding.tool_name)
    ) {
      // A reused ID is ambiguous. Never attribute its result to either turn.
      calls.set(id, null);
    }
    // Preserve duplicate wire events. They are not duplicate executions.
    emit({
      event_type: "arguments_complete",
      call_id_sha256: id,
      ...(event ? { event_id_sha256: digest(event) } : {}),
      ...binding,
    });
  }

  function sent(call: string, name?: VoiceAgentToolName) {
    const id = digest(call);
    const binding = calls.get(id);
    emit({
      event_type: "tool_result_sent",
      call_id_sha256: id,
      ...binding,
      ...(name ? { tool_name: name } : {}),
    });
  }

  function openai(frame: Record<string, unknown>, outbound: boolean) {
    if (outbound) {
      if (frame.type === "response.create")
        emit({ event_type: "response_create" });
      const item = frame.item;
      if (
        frame.type === "conversation.item.create" &&
        object(item) &&
        item.type === "function_call_output" &&
        identifier(item.call_id) &&
        typeof item.output === "string"
      )
        sent(item.call_id);
      return;
    }
    if (!identifier(frame.event_id)) return;
    if (frame.type === "response.created" || frame.type === "response.done") {
      if (object(frame.response) && identifier(frame.response.id)) {
        emit({
          event_type:
            frame.type === "response.created"
              ? "response_created"
              : "response_done",
          event_id_sha256: digest(frame.event_id),
          provider_turn_sha256: digest(connection + ":" + frame.response.id),
        });
      }
      return;
    }
    if (
      !identifier(frame.response_id) ||
      !identifier(frame.call_id) ||
      !identifier(frame.item_id) ||
      typeof frame.output_index !== "number" ||
      !Number.isInteger(frame.output_index) ||
      frame.output_index < 0
    )
      return;
    const turn = digest(connection + ":" + frame.response_id);
    if (
      frame.type === "response.function_call_arguments.delta" &&
      typeof frame.delta === "string" &&
      frame.delta.length > 0
    ) {
      emit({
        event_type: "argument_delta",
        provider_turn_sha256: turn,
        event_id_sha256: digest(frame.event_id),
        call_id_sha256: digest(frame.call_id),
      });
    } else if (
      frame.type === "response.function_call_arguments.done" &&
      tool(frame.name) &&
      typeof frame.arguments === "string"
    ) {
      complete(
        frame.call_id,
        { tool_name: frame.name, provider_turn_sha256: turn },
        frame.event_id,
      );
    }
  }

  function gemini(frame: Record<string, unknown>, outbound: boolean) {
    const envelope = outbound ? frame.toolResponse : frame.toolCall;
    if (!object(envelope)) return;
    const items = outbound
      ? envelope.functionResponses
      : envelope.functionCalls;
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!object(item) || !identifier(item.id) || !tool(item.name)) continue;
      if (outbound) {
        if (object(item.response)) sent(item.id, item.name);
      } else if (object(item.args ?? {})) {
        // The Gemini adapter treats omitted or null args as an empty object.
        complete(item.id, { tool_name: item.name });
      }
    }
  }

  return (phase, data) => {
    if (closed) return;
    if (phase === "close" || phase === "error") {
      closed = true;
      calls.clear();
      emit({ event_type: "provider_disconnected", termination: phase });
      return;
    }
    if (phase === "open") {
      if (!opened) emit({ event_type: "provider_connected" });
      opened = true;
      return;
    }
    // The adapters send text. The transport already decodes inbound binary
    // WebSocket messages. Do not concatenate unrelated message fragments.
    if (!opened || typeof data !== "string") return;
    try {
      const frame: unknown = JSON.parse(data);
      if (!object(frame)) return;
      if (provider === "openai") openai(frame, phase === "sent");
      else gemini(frame, phase === "sent");
    } catch {
      // Only the existing adapter decides how to handle malformed messages.
    }
  };
}
