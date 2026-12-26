import { createHash, randomUUID } from "node:crypto";
import {
  VOICE_AGENT_TOOL_NAMES,
  VOICE_BASELINE_SYSTEM_INSTRUCTIONS,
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

/**
 * What one connection has loaded, reported once the provider acknowledged it
 * on that same socket. Without an acknowledgement there is no record. A field
 * that cannot be read is left out and never filled from the settings.
 *
 * OpenAI repeats the session in `session.updated`, so its values are the
 * provider's own. Gemini's `setupComplete` repeats nothing, so its values are
 * those of the setup frame which that socket sent and the provider accepted.
 * OpenAI's `response.create` can replace the instructions and tools for one
 * response. This record does not cover such a response.
 */
export interface NativeProviderSessionObservation {
  readonly provider: HostedNativeVoiceTarget["provider"];
  readonly connection_sha256: string;
  /** Sequence of the connection's last NativeProviderObservation before the
   * acknowledgement. Later events ran on this session, or on a newer record. */
  readonly after_sequence: number;
  readonly acknowledgement: "session.updated" | "setupComplete";
  /** The address that the socket itself reports. */
  readonly endpoint_host?: string;
  readonly protocol?: "ga" | "v1" | "v1beta1";
  readonly model?: string;
  /** `provider_endpoint`: the regional endpoint which this socket is connected
   * to. `worker_platform`: OpenAI has none, so this is where the platform says
   * that this Worker runs. It does not say where OpenAI processes the call. */
  readonly region?: string;
  readonly region_source?: "provider_endpoint" | "worker_platform";
  /** `other` has no digest. A confirmation quotes the caller's booking. */
  readonly instructions_kind?: "main_dialogue" | "other";
  /** The baseline alone, without the clock text that follows it. */
  readonly baseline_instructions_sha256?: string;
  readonly appended_instructions_chars?: number;
  readonly instructions_sha256?: string;
  readonly tool_names?: readonly VoiceAgentToolName[];
  /** Canonical JSON of each tool's name, description and parameters, in
   * order. The same digest as `manifestSha256` of the voice audio evidence. */
  readonly tool_schema_sha256?: string;
}

/** The part that the frames alone can show. */
export type AcknowledgedProviderSession = Omit<
  NativeProviderSessionObservation,
  "endpoint_host" | "region" | "region_source"
>;
type LoadedSession = Omit<
  AcknowledgedProviderSession,
  "provider" | "connection_sha256" | "after_sequence" | "acknowledgement"
>;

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

const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (!object(value)) return JSON.stringify(value);
  const members = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
  return `{${members.join(",")}}`;
}

function loadedInstructions(
  text: unknown,
): Pick<
  LoadedSession,
  | "instructions_kind"
  | "baseline_instructions_sha256"
  | "appended_instructions_chars"
  | "instructions_sha256"
> {
  if (typeof text !== "string") return {};
  const baseline = VOICE_BASELINE_SYSTEM_INSTRUCTIONS.join("\n");
  if (text !== baseline && !text.startsWith(baseline + "\n"))
    return { instructions_kind: "other" };
  return {
    instructions_kind: "main_dialogue",
    baseline_instructions_sha256: digest(baseline),
    appended_instructions_chars: text.length - baseline.length,
    instructions_sha256: digest(text),
  };
}

function loadedTools(
  declared: unknown,
  parameters: "parameters" | "parametersJsonSchema",
): Pick<LoadedSession, "tool_names" | "tool_schema_sha256"> {
  if (!Array.isArray(declared)) return {};
  const names: VoiceAgentToolName[] = [];
  const schemas: string[] = [];
  for (const entry of declared) {
    // One unknown tool makes the whole list unusable as evidence.
    if (
      !object(entry) ||
      !tool(entry.name) ||
      typeof entry.description !== "string" ||
      !object(entry[parameters])
    )
      return {};
    names.push(entry.name);
    schemas.push(
      canonical({
        name: entry.name,
        description: entry.description,
        parameters: entry[parameters],
      }),
    );
  }
  return {
    tool_names: Object.freeze(names),
    tool_schema_sha256: digest(`[${schemas.join(",")}]\n`),
  };
}

function loadedModel(model: unknown): Pick<LoadedSession, "model"> {
  return typeof model === "string" && MODEL.test(model) ? { model } : {};
}

function describeOpenAiSession(
  session: Record<string, unknown>,
): LoadedSession {
  return {
    // The retired beta protocol has no session type.
    ...(session.type === "realtime" ? { protocol: "ga" as const } : {}),
    ...loadedModel(session.model),
    ...loadedInstructions(session.instructions),
    ...loadedTools(session.tools, "parameters"),
  };
}

function describeGeminiSetup(setup: Record<string, unknown>): LoadedSession {
  const { model, systemInstruction, tools: groups } = setup;
  const parts = object(systemInstruction) && systemInstruction.parts;
  const only = Array.isArray(parts) && parts.length === 1 ? parts[0] : null;
  return {
    ...loadedModel(
      typeof model === "string"
        ? /^projects\/[^/]+\/locations\/[^/]+\/publishers\/google\/models\/([^/]+)$/.exec(
            model,
          )?.[1]
        : undefined,
    ),
    ...loadedInstructions(object(only) ? only.text : undefined),
    ...loadedTools(
      Array.isArray(groups)
        ? groups.flatMap((group) =>
            object(group) ? group.functionDeclarations : null,
          )
        : undefined,
      "parametersJsonSchema",
    ),
  };
}

/** Each connection has its own bounded digest-only result lookup. Never
 * retain frames, message fragments, model text, argument values or audio. */
export function createNativeProviderProjection(
  provider: NativeProviderObservation["provider"],
  observe: (event: NativeProviderObservation) => void,
  observeSession?: (session: AcknowledgedProviderSession) => void,
): TransportFrameHook {
  const connection = digest(randomUUID());
  const calls = new Map<string, Binding | null>();
  let sequence = 0;
  let opened = false;
  let closed = false;
  let unacknowledgedUpdates = 0;
  let sentSetup: LoadedSession | undefined;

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

  function acknowledge(
    acknowledgement: AcknowledgedProviderSession["acknowledgement"],
    session: LoadedSession,
  ) {
    observeSession?.({
      provider,
      connection_sha256: connection,
      after_sequence: sequence,
      acknowledgement,
      ...session,
    });
  }

  function watchOpenAiSession(
    frame: Record<string, unknown>,
    outbound: boolean,
  ) {
    if (outbound) {
      if (frame.type === "session.update") unacknowledgedUpdates++;
    } else if (
      frame.type === "session.updated" &&
      unacknowledgedUpdates > 0 &&
      object(frame.session)
    ) {
      unacknowledgedUpdates--;
      acknowledge("session.updated", describeOpenAiSession(frame.session));
    }
  }

  function watchGeminiSetup(frame: Record<string, unknown>, outbound: boolean) {
    if (outbound) {
      if (object(frame.setup)) sentSetup = describeGeminiSetup(frame.setup);
    } else if (sentSetup && object(frame.setupComplete)) {
      const session = sentSetup;
      sentSetup = undefined;
      acknowledge("setupComplete", session);
    }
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
      if (observeSession) {
        const watch =
          provider === "openai" ? watchOpenAiSession : watchGeminiSetup;
        watch(frame, phase === "sent");
      }
      if (provider === "openai") openai(frame, phase === "sent");
      else gemini(frame, phase === "sent");
    } catch {
      // Only the existing adapter decides how to handle malformed messages.
    }
  };
}
