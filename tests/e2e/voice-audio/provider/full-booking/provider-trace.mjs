import { hashOpaqueId } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { stopMicros, usageSample } from "./policy.mjs";

const issueCodes = new Set([
  "invalid_type",
  "invalid_value",
  "invalid_format",
  "invalid_union",
  "too_small",
  "too_big",
  "unrecognized_keys",
  "custom",
]);

// The same candidate's contract supplies both validation and field names.
// Never copy an issue message, unknown key, argument value or raw path.
function projectCall(call, contracts) {
  const { name, id, args } = call ?? {};
  const tool =
    contracts.VOICE_AGENT_TOOL_NAMES.find((n) => n === name) ?? "unknown";
  const schema =
    contracts.VOICE_AGENT_TOOL_REGISTRY[tool]?.parametersJsonSchema;
  const keys = Object.keys(schema?.properties ?? {});
  const fields = keys.filter((key) => args != null && Object.hasOwn(args, key));
  const parsed = contracts.voiceAgentToolCallSchema.safeParse({
    name,
    args: args ?? {},
  });
  const issues = parsed.success
    ? []
    : parsed.error.issues.slice(0, 8).map(({ code, path }) => ({
        code: issueCodes.has(code) ? code : "unknown",
        path:
          code === "unrecognized_keys"
            ? ["unknown_key"]
            : path.map((key, i) =>
                (i === 0 && (key === "name" || key === "args")) ||
                (i === 1 && keys.includes(key))
                  ? key
                  : "unknown_key",
              ),
      }));
  const valid = typeof id === "string" && !!id && id === id.trim();
  return {
    tool,
    mode:
      schema?.properties?.mode?.enum?.find((m) => m === args?.mode) ??
      "unknown",
    args_shape:
      args === undefined
        ? "omitted"
        : args === null
          ? "null"
          : typeof args === "object" && !Array.isArray(args)
            ? "object"
            : "other",
    fields: fields.map((key) => ({
      key,
      empty:
        args[key] === null ||
        (typeof args[key] === "string" && !args[key].trim()) ||
        (Array.isArray(args[key]) && !args[key].length),
    })),
    id_shape: !valid ? "invalid" : id.length + 2 > 155 ? "too_long" : "valid",
    accepted: parsed.success,
    issues,
  };
}

const digest = (id) =>
  typeof id === "string" && id ? hashOpaqueId(id) : undefined;

// One observation queue per socket. Stamp arrival before decoding. Only
// the observer waits for a Blob, never a transport listener or send().
export function observeVertex(Socket, { endpoint, contracts, publish, stop }) {
  let connections = 0;
  let spend = 0;
  return class extends Socket {
    #sent;
    constructor(url, options) {
      const vertex = String(url) === endpoint;
      if (!vertex && !String(url).startsWith("ws://127.0.0.1:")) stop();
      if (vertex && ++connections > 2) stop();
      super(url, options);
      if (!vertex) return;
      const socket = connections;
      publish({ socket });
      let sequence = 0;
      let queue = Promise.resolve();
      let role = "unknown";
      let watchModel = false;
      const enqueue = (fn) => {
        queue = queue.then(fn).catch(stop);
      };
      const trace = (seq, event) =>
        publish({ socket, trace: { seq, ...event } });
      this.addEventListener("message", ({ data }) => {
        const seq = ++sequence;
        enqueue(async () => {
          const frame = JSON.parse(
            typeof data === "string"
              ? data
              : data instanceof Blob
                ? await data.text()
                : Buffer.from(data).toString("utf8"),
          );
          if (frame.setupComplete) publish({ socket, ready: true });
          if (frame.usageMetadata) {
            const usage = usageSample(frame.usageMetadata);
            spend += usage.micros;
            publish({ socket, usage });
            if (spend >= stopMicros) stop();
          }
          if (frame.serverContent?.turnComplete)
            publish({ socket, complete: true });
          const calls = frame.toolCall?.functionCalls;
          if (Array.isArray(calls) && calls.length) {
            watchModel = true;
            trace(seq, {
              calls: calls.map((call) => ({
                role,
                wire: digest(call?.id),
                // NativeVoiceCallRoute sees a generation-prefixed id. The
                // isolated session instead uses a worker-generated request.
                apiKey:
                  socket === 1 && role === "dialogue" && digest(call?.id)
                    ? hashOpaqueId("1:" + call.id)
                    : undefined,
                detail: projectCall(call, contracts),
              })),
            });
          } else if (
            watchModel &&
            frame.serverContent?.modelTurn?.parts?.length
          ) {
            trace(seq, { model: true });
            watchModel = false;
          }
        });
      });
      this.#sent = (data) => {
        if (
          typeof data !== "string" ||
          (!data.includes('"toolResponse"') && !data.includes('"setup"'))
        )
          return;
        const seq = sequence;
        enqueue(() => {
          const frame = JSON.parse(data);
          if (frame.setup) {
            const declarations = frame.setup.tools?.[0]?.functionDeclarations;
            role =
              declarations?.length === 1 &&
              declarations[0].name === "respond_to_confirmation"
                ? "confirmation"
                : "dialogue";
          }
          for (const item of frame.toolResponse?.functionResponses ?? []) {
            const tool = contracts.VOICE_AGENT_TOOL_NAMES.find(
              (n) => n === item.name,
            );
            if (tool && digest(item.id))
              trace(seq, {
                sent: {
                  wire: digest(item.id),
                  tool,
                  invalid:
                    item.response?.outcome === "invalid_input" &&
                    item.response?.error_code === "INVALID_TOOL_ARGUMENTS" &&
                    item.response?.retryable === true,
                },
              });
          }
        });
      };
      this.addEventListener("close", () => {
        const seq = sequence;
        enqueue(() => trace(seq, { closed: true }));
      });
    }
    send(data) {
      const result = super.send(data);
      this.#sent?.(data);
      return result;
    }
  };
}

// The keys above are private IPC joins only. They never enter diagnostics.
// A schema error by itself proves neither a reply nor a request to apps/api.
export function providerDiagnostics(events, api) {
  const rows = [];
  const sockets = new Map();
  for (const { socket, trace } of events) {
    if (!sockets.has(socket))
      sockets.set(socket, { seen: new Map(), pending: [] });
    const state = sockets.get(socket);
    const { calls, sent, seq } = trace;
    if (calls || trace.model || trace.closed) {
      for (const row of state.pending) {
        row.next = trace.closed
          ? "stopped"
          : trace.model
            ? "model_turn"
            : calls.some((c) => c.detail.tool === row.tool)
              ? "retry"
              : "other_tool";
      }
      state.pending = [];
    }
    if (calls) {
      for (const { wire, apiKey, role, detail } of calls) {
        const repeated = !!wire && state.seen.has(wire);
        const row = {
          socket,
          sequence: seq,
          role,
          ...detail,
          repeated,
          response: "none",
          next: "unknown",
          api: !apiKey
            ? "unknown"
            : repeated
              ? "not_observed"
              : api.some(
                    (a) =>
                      a.kind === "tool_execution" &&
                      a.tool_name === detail.tool &&
                      a.call_id_sha256 === apiKey,
                  )
                ? "observed"
                : "not_observed",
        };
        rows.push(row);
        state.pending.push(row);
        if (wire && !repeated) state.seen.set(wire, row);
      }
    }
    if (sent) {
      const row = state.seen.get(sent.wire);
      if (!row || row.tool !== sent.tool || row.response !== "none") continue;
      row.response = sent.invalid ? "invalid_arguments" : "other";
    }
  }
  return rows;
}
