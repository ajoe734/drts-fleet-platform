import { readFileSync } from "node:fs";
import { hashOpaqueId } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { stopMicros, usageSample } from "./policy.mjs";

// VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222's fixed, non-PII busy-gate
// reply is a private module constant in native-voice-route.ts, so it cannot
// be imported without exporting it from product code (out of this harness's
// write_scopes). Read the literal straight out of the TS source instead of
// duplicating it here, so a future wording change fails this extraction
// closed to `undefined` rather than silently drifting out of sync.
const NATIVE_VOICE_ROUTE_URL = new URL(
  "../../../../../apps/voice-media-worker/src/server/native-voice-route.ts",
  import.meta.url,
);

function readConfirmationBusyInstruction() {
  let source;
  try {
    source = readFileSync(NATIVE_VOICE_ROUTE_URL, "utf8");
  } catch {
    return undefined;
  }
  const match = source.match(
    /const CONFIRMATION_READBACK_BUSY_INSTRUCTION\s*=\s*"((?:[^"\\]|\\.)*)"/,
  );
  if (!match) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return undefined;
  }
}

// Read once: the literal cannot change within a single run.
const confirmationBusyInstruction = readConfirmationBusyInstruction();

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
  // The route caps the generation-prefixed ID at 155 characters.
  const valid = typeof id === "string" && !!id && id === id.trim();
  return {
    tool,
    mode:
      schema?.properties?.mode?.enum?.find((m) => m === args?.mode) ??
      "unknown",
    ...(tool === "respond_to_confirmation"
      ? { decision: parsed.success ? parsed.data.args.decision : "invalid" }
      : {}),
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
    id_shape: !valid
      ? "invalid"
      : `1:${id}`.length > 155
        ? "too_long"
        : "valid",
    accepted: parsed.success,
    issues,
  };
}

const digest = (id) =>
  typeof id === "string" && id ? hashOpaqueId(id) : undefined;

function observeRecovery(data, readback, seq, at) {
  let content;
  try {
    content = JSON.parse(data).clientContent;
  } catch {
    return;
  }
  if (content?.turnComplete !== true || content.turns?.length !== 1) return;
  const turn = content.turns[0];
  if (turn?.role !== "user" || turn.parts?.length !== 1) return;
  const text = turn.parts[0]?.text;
  if (typeof text !== "string") return;
  if (text.startsWith("[EMPTY_TURN] ")) readback.nudged(seq, at);
  else if (text.startsWith("[CONFIRMATION_ANSWER_DISCARDED] "))
    readback.stats.confirmation_reasks++;
  else if (text.startsWith("[CONFIRMATION_ANSWER_RETRY_LIMIT] "))
    readback.stats.confirmation_retry_limits++;
  else return;
  readback.onChange?.();
}

// One observation queue per socket. Stamp arrival before decoding. Only
// the observer waits for a Blob, never a transport listener or send().
export function observeVertex(
  Socket,
  { endpoint, contracts, publish, stop, readback },
) {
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
      // Only the first Vertex socket carries the continuing conversation.
      // Capture the boundary before Blob decoding can yield to later events.
      const dialogue = () =>
        socket === 1 && readback?.active() ? readback.stats.dialogue : null;
      publish({ socket });
      let sequence = 0;
      let queue = Promise.resolve();
      let role = "unknown";
      let watchModel = false;
      let incomplete = false;
      const enqueue = (fn) => {
        queue = queue.then(fn).catch(() => {
          // Projection failure invalidates the trace, not the transport.
          // Keep metering all later frames on this socket.
          if (!incomplete) publish({ socket, traceError: true });
          incomplete = true;
        });
      };
      const trace = (seq, event) =>
        publish({ socket, trace: { seq, ...event } });
      this.addEventListener("message", ({ data }) => {
        const seq = ++sequence;
        const counts = dialogue();
        const at = readback ? readback.now() : null;
        const arrival = readback?.active() ? at : null;
        enqueue(async () => {
          let frame;
          try {
            frame = JSON.parse(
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
              if (spend >= stopMicros) return stop();
            }
          } catch {
            // As before, unreadable inbound usage must stop billing.
            return stop();
          }
          const content = frame.serverContent;
          const parts = content?.modelTurn?.parts;
          const audio =
            Array.isArray(parts) &&
            parts.some((part) =>
              part?.inlineData?.mimeType?.startsWith?.("audio/"),
            );
          if (readback && socket === 1)
            readback.frame({
              seq,
              at,
              content,
              produced: audio || !!frame.toolCall?.functionCalls?.length,
            });
          if (counts) {
            if (content?.interrupted === true) counts.interrupted++;
            if (content?.turnComplete === true) counts.turn_complete++;
            if (frame.toolCall) counts.tool_call++;
            if (frame.goAway) counts.go_away++;
            if (audio) counts.audio++;
            // Snapshot transitions promptly. The periodic publisher samples
            // sustained audio without adding an IPC write per frame.
            if (
              (audio && counts.audio === 1) ||
              content?.interrupted === true ||
              content?.turnComplete === true ||
              frame.toolCall ||
              frame.goAway
            )
              readback.onChange?.();
          }
          if (frame.serverContent?.turnComplete)
            publish({ socket, complete: true });
          const calls = frame.toolCall?.functionCalls;
          if (
            arrival !== null &&
            Array.isArray(calls) &&
            calls.some((call) => call?.name === "respond_to_confirmation")
          )
            readback.respond(arrival);
          if (incomplete) return;
          if (Array.isArray(calls) && calls.length) {
            watchModel = true;
            trace(seq, {
              calls: calls.map((call) => ({
                role,
                wire: digest(call?.id),
                // NativeVoiceCallRoute sees a generation-prefixed id. The
                // isolated session instead uses a worker-generated request.
                requestHash:
                  socket === 1 &&
                  role === "dialogue" &&
                  typeof call?.id === "string" &&
                  call.id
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
        // Stamp before the queue can yield. active() only turns true once a
        // readback has completed, but busy replies are sent while one plays.
        const sentAt = readback ? readback.now() : null;
        // Empty-turn recovery can precede the first readback. Count only
        // successful primary socket sends, never a scheduled or cancelled
        // timer, tool response, transcript or isolated decision request.
        if (
          socket === 1 &&
          readback &&
          typeof data === "string" &&
          data.includes('"clientContent"')
        ) {
          observeRecovery(data, readback, sequence, sentAt);
        }
        const counts = dialogue();
        if (
          counts &&
          typeof data === "string" &&
          data.includes('"realtimeInput"')
        ) {
          // Called after the real send returned. Ignore malformed observations.
          try {
            if (JSON.parse(data).realtimeInput?.audio?.data) {
              counts.sent_audio++;
              if (counts.sent_audio === 1) readback.onChange?.();
            }
          } catch {
            /* No raw data or exceptions leave this observer. */
          }
        }
        if (
          typeof data !== "string" ||
          (!data.includes('"toolResponse"') && !data.includes('"setup"'))
        )
          return;
        const seq = sequence;
        enqueue(() => {
          if (incomplete) return;
          const frame = JSON.parse(data);
          if (frame.setup) {
            const declarations = frame.setup.tools?.[0]?.functionDeclarations;
            role =
              declarations?.length === 1 &&
              declarations[0].name === "respond_to_confirmation"
                ? "confirmation"
                : declarations?.length > 1
                  ? "dialogue"
                  : "unknown";
            trace(seq, { setupRole: role });
          }
          for (const item of frame.toolResponse?.functionResponses ?? []) {
            const tool = contracts.VOICE_AGENT_TOOL_NAMES.find(
              (n) => n === item.name,
            );
            const wire = digest(item.id);
            if (tool && wire) {
              const sent = {
                wire,
                tool,
                invalid:
                  item.response?.outcome === "invalid_input" &&
                  item.response?.error_code === "INVALID_TOOL_ARGUMENTS" &&
                  item.response?.retryable === true,
              };
              // Only present_confirmation's busy-gate reply is in scope here
              // (VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222). The separate
              // replay-exhausted reply is a different fixed instruction and
              // is deliberately not classified by this flag.
              if (tool === "present_confirmation") {
                sent.atMs = sentAt;
                sent.busy =
                  confirmationBusyInstruction === undefined
                    ? "unknown"
                    : item.response?.data?.readback_instruction ===
                      confirmationBusyInstruction;
              }
              trace(seq, { sent });
            }
          }
        });
      };
      this.addEventListener("close", (event) => {
        const code = event?.code;
        const counts = dialogue();
        if (counts && Number.isInteger(code) && code >= 1000 && code <= 4999) {
          counts.close_code = code;
          readback.onChange?.();
        }
        const seq = sequence;
        enqueue(() => {
          if (!incomplete) trace(seq, { closed: true });
        });
      });
    }
    send(data) {
      const result = super.send(data);
      this.#sent?.(data);
      return result;
    }
  };
}

// Count distinct setups, even when the provider never proposes a tool.
// A socket without setup still counts toward the separate billing total.
export function connectionCounts(events) {
  const roles = new Map();
  for (const { socket, trace } of events) {
    if (!trace?.setupRole) continue;
    const previous = roles.get(socket);
    roles.set(
      socket,
      previous && previous !== trace.setupRole ? "unknown" : trace.setupRole,
    );
  }
  const values = [...roles.values()];
  return {
    dialogue: values.filter((role) => role === "dialogue").length,
    confirmation: values.filter((role) => role === "confirmation").length,
  };
}

// The keys above are private IPC joins only. They never enter diagnostics.
// A schema error by itself proves neither a reply nor a request to apps/api.
export function providerDiagnostics(events, api) {
  const rows = [];
  const sockets = new Map();
  for (const { socket, trace } of events) {
    if (!sockets.has(socket))
      sockets.set(socket, {
        seen: new Set(),
        accepted: new Map(),
        pending: [],
      });
    const state = sockets.get(socket);
    const { calls, sent, seq } = trace;
    if (calls || trace.model || trace.closed) {
      for (const { row } of state.pending) {
        row.next = trace.closed
          ? "stopped"
          : trace.model
            ? "model_turn"
            : row.tool === "unknown"
              ? "unknown"
              : calls.some((c) => c.detail.tool === row.tool)
                ? "retry"
                : "other_tool";
      }
      state.pending = [];
    }
    if (calls) {
      for (const { wire, requestHash, role, detail } of calls) {
        const row = {
          socket,
          sequence: seq,
          role,
          ...detail,
          repeated: !!wire && state.seen.has(wire),
          response: "none",
          next: "unknown",
          api: requestHash ? "not_observed" : "unknown",
        };
        rows.push(row);
        state.pending.push({ wire, row });
        if (!wire) continue;
        state.seen.add(wire);
        // An earlier malformed envelope may not have consumed this wire ID.
        // Only the first accepted call can own an asynchronous HTTP result.
        if (!row.accepted || state.accepted.has(wire)) continue;
        state.accepted.set(wire, row);
        if (
          requestHash &&
          api.some(
            (a) =>
              a.kind === "tool_execution" &&
              a.tool_name === row.tool &&
              a.call_id_sha256 === requestHash,
          )
        )
          row.api = "observed";
      }
    }
    if (sent) {
      // Local corrections are synchronous within receiveTools. Do not
      // attribute a late API reply to a duplicate frame, even with the same ID.
      if (sent.invalid) {
        const matches = state.pending.filter(
          ({ wire, row }) =>
            wire === sent.wire &&
            row.sequence === seq &&
            row.tool === sent.tool &&
            !row.accepted,
        );
        if (matches.length) {
          for (const { row } of matches)
            row.response =
              matches.length === 1 ? "invalid_arguments" : "unknown";
          continue;
        }
      }
      const row = state.accepted.get(sent.wire);
      if (row?.tool === sent.tool && row.response === "none") {
        row.response = "other";
        // Absent for any other tool and for a present_confirmation call
        // whose reply was never observed -- never defaulted to false/0.
        if (sent.tool === "present_confirmation") {
          row.busy = sent.busy;
          row.at_ms = sent.atMs;
        }
      }
    }
  }
  return rows;
}
