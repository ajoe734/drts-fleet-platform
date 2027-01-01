import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { hashOpaqueId } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  DEV5_POLICY,
  phrases,
  policyForScenario,
  stopMicros,
  usageSample,
} from "./policy.mjs";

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

// Fixed prefixes of the worker's own messages that make the model speak. The
// rest of the text never leaves this function.
const prompts = [
  ["[EMPTY_TURN] ", "nudge"],
  ["[CONFIRMATION_ANSWER_DISCARDED] ", "reask", "confirmation_reasks"],
  [
    "[CONFIRMATION_ANSWER_RETRY_LIMIT] ",
    "last_prompt",
    "confirmation_retry_limits",
  ],
  ["[CONFIRMATION_HANDOFF_REQUESTED] ", "handoff", "confirmation_handoffs"],
  [
    "[CONFIRMATION_HANDOFF_UNAVAILABLE] ",
    "handoff_unavailable",
    "confirmation_handoffs_unavailable",
  ],
  ["[CONFIRMATION_RESULT] ", "result"],
  // VOICE-SILENT-CALL-GUARD-20261224. Every kind with "handoff" in its name
  // means that the system gave up on completing the call by itself.
  ["[CONFIRMATION_READBACK_RETRYING] ", "readback_retry"],
  ["[CONFIRMATION_READBACK_HANDOFF_REQUESTED] ", "readback_handoff"],
  [
    "[CONFIRMATION_READBACK_HANDOFF_UNAVAILABLE] ",
    "readback_handoff_unavailable",
  ],
  ["[CALL_SILENT] ", "silence"],
  ["[CALL_HANDOFF_REQUESTED] ", "call_handoff"],
  ["[CALL_HANDOFF_UNAVAILABLE] ", "call_handoff_unavailable"],
  ["[CONNECTION_RESTORED] ", "restored"],
];

function promptOf(data) {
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
  return prompts.find(([prefix]) => text.startsWith(prefix));
}

// Everything the worker does to listen for a spoken recording consent runs in
// this context, so its connection is never taken for the conversation.
export function trackConsent(nativeRoute) {
  const scope = new AsyncLocalStorage();
  const listen = nativeRoute.createRecordingConsentConfirmationSlot;
  if (typeof listen !== "function") throw Error("consent_unobservable");
  nativeRoute.createRecordingConsentConfirmationSlot = (...args) =>
    scope.run(true, () => listen(...args));
  return () => scope.getStore() === true;
}

export const frameOf = async (data) =>
  JSON.parse(
    typeof data === "string"
      ? data
      : data instanceof Blob
        ? await data.text()
        : Buffer.from(data).toString("utf8"),
  );

// One observation queue per socket. Stamp arrival before decoding. Only
// the observer waits for a Blob, never a transport listener or send().
export function observeVertex(
  Socket,
  {
    endpoint,
    contracts,
    publish,
    stop,
    readback,
    consent = () => false,
    scenario,
  },
) {
  const scenarioPolicy =
    scenario !== undefined ? policyForScenario(scenario) : DEV5_POLICY;
  let connections = 0;
  let consents = 0;
  let dialogueGenerations = 0;
  let spend = 0;
  let promptCount = 0;
  const pending = new Set();
  const trackPending = (promise) => {
    pending.add(promise);
    const done = () => pending.delete(promise);
    promise.then(done, done);
    return promise;
  };
  return class extends Socket {
    static async flush(timeoutMs = 500) {
      const deadline = Date.now() + timeoutMs;
      while (pending.size > 0) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        let timer;
        const timedOut = new Promise((resolve) => {
          timer = setTimeout(() => resolve("timeout"), remaining);
          timer.unref?.();
        });
        const outcome = await Promise.race([
          Promise.allSettled([...pending]),
          timedOut,
        ]);
        clearTimeout(timer);
        if (outcome === "timeout") return false;
      }
      return true;
    }
    #sent;
    constructor(url, options) {
      const vertex = String(url) === endpoint;
      if (!vertex && !String(url).startsWith("ws://127.0.0.1:")) stop();
      // Opened for the recording notice, before the conversation. It is no
      // dialogue and no judgment of a summary, so it is metered by itself.
      const forConsent = vertex && consent();
      if (forConsent && ++consents > scenarioPolicy.maxConsentConnections)
        stop();
      if (
        vertex &&
        !forConsent &&
        ++connections > scenarioPolicy.maxConnections
      )
        stop();
      super(url, options);
      if (!vertex) return;
      if (forConsent) {
        publish({ consent: consents });
        this.addEventListener("message", ({ data }) => {
          trackPending(
            (async () => {
              try {
                const { usageMetadata } = await frameOf(data);
                if (!usageMetadata) return;
                const usage = usageSample(usageMetadata);
                spend += usage.micros;
                publish({ consent: consents, usage });
                if (spend >= stopMicros) stop();
              } catch {
                stop();
              }
            })(),
          );
        });
        return;
      }
      const socket = connections;
      let sequence = 0;
      let queue = Promise.resolve();
      let role = "unknown";
      let socketDialogueGen = 0;
      let watchModel = false;
      let incomplete = false;
      const isDialogue = () =>
        role === "dialogue" || (role === "unknown" && socket === 1);
      // Capture the boundary before Blob decoding can yield to later events.
      const dialogue = () =>
        isDialogue() && readback?.active() ? readback.stats.dialogue : null;
      publish({ socket });
      const enqueue = (fn) => {
        const next = queue.then(fn).catch(() => {
          // Projection failure invalidates the trace, not the transport.
          // Keep metering all later frames on this socket.
          if (!incomplete) publish({ socket, traceError: true });
          incomplete = true;
        });
        queue = next;
        trackPending(next);
      };
      const trace = (seq, event) =>
        publish({ socket, trace: { seq, ...event } });
      const openedMs = readback ? readback.now() : null;
      enqueue(() => trace(0, { openedMs }));
      // The latest prompt, and the spoken turn that follows it. A turn which
      // was already under way when the prompt left cannot be its answer.
      let prompt;
      let turn;
      // A tool call ends its own turn, and what the model has to say about the
      // result comes in a later one. `busy` stays true from the first frame of
      // a turn until a turn ends that left no tool result unanswered.
      const followTurn = (seq, content, audio, called) => {
        if (audio || called || content?.modelTurn) {
          if (!turn) publish({ socket, dialogue: true, busy: true });
          turn ??= { first: seq };
        }
        if (called) turn.owed = true;
        else if (audio) turn.owed = false;
        if (audio && !turn.audio) {
          turn.audio = true;
          if (prompt && turn.first > prompt.seq) {
            turn.question = prompt.id;
            publish({ socket, dialogue: true, question: prompt.id });
          }
        }
        if (content?.interrupted === true && turn) turn.interrupted = true;
        if (content?.turnComplete !== true) return;
        const heard = turn && !turn.interrupted ? turn.question : undefined;
        const busy = turn?.owed === true && !turn.interrupted;
        turn = undefined;
        publish({
          socket,
          dialogue: true,
          complete: true,
          busy,
          ...(heard === undefined ? {} : { question: heard }),
        });
      };
      // One isolated judgment: when its audio was sent and what came back.
      // Transcriptions leave only their length, end mark and shape. The shape
      // is that of everything heard so far.
      let audioSent = false;
      let transcript = "";
      const judgment = (kind, ms, fields) =>
        enqueue(() => {
          if (role === "confirmation" && !incomplete)
            publish({ socket, judgment: { kind, ms, ...fields } });
        });
      this.addEventListener("message", ({ data }) => {
        const seq = ++sequence;
        const counts = dialogue();
        const at = readback ? readback.now() : null;
        const arrival = readback?.active() ? at : null;
        enqueue(async () => {
          let frame;
          try {
            frame = await frameOf(data);
            if (frame.setupComplete) {
              publish({
                socket,
                ...(isDialogue() ? { dialogue: true } : {}),
                ready: true,
              });
              trace(seq, { readyMs: at });
            }
            if (frame.usageMetadata) {
              const usage = usageSample(frame.usageMetadata);
              spend += usage.micros;
              publish({ socket, usage });
              trace(seq, { usageEvent: true, atMs: at });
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
          if (frame.goAway) trace(seq, { goAway: true, atMs: at });
          if (content?.turnComplete === true)
            trace(seq, { turnComplete: true, atMs: at });
          if (readback && isDialogue())
            readback.frame({
              seq,
              at,
              content,
              produced: audio || !!frame.toolCall?.functionCalls?.length,
              called: !!frame.toolCall?.functionCalls?.length,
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
          const calls = frame.toolCall?.functionCalls;
          if (isDialogue()) followTurn(seq, content, audio, calls?.length > 0);
          else if (content?.turnComplete) publish({ socket, complete: true });
          if (role === "confirmation") {
            const heard =
              content?.inputTranscription ?? frame.inputTranscription;
            if (heard) {
              const text = typeof heard.text === "string" ? heard.text : "";
              transcript += text;
              judgment("heard", at, {
                chars: [...text].length,
                finished: heard.finished === true,
                shape: transcriptShape(transcript),
              });
            }
            if (content?.turnComplete === true) judgment("turn_complete", at);
          }
          if (
            arrival !== null &&
            Array.isArray(calls) &&
            calls.some((call) => call?.name === "respond_to_confirmation")
          )
            readback.respond(arrival);
          if (incomplete) return;
          if (Array.isArray(calls) && calls.length) {
            watchModel = true;
            const proposed = calls.map((call) => ({
              role,
              wire: digest(call?.id),
              // NativeVoiceCallRoute sees a generation-prefixed id. The
              // isolated session instead uses a worker-generated request.
              requestHash:
                role === "dialogue" &&
                socketDialogueGen > 0 &&
                typeof call?.id === "string" &&
                call.id
                  ? hashOpaqueId(`${socketDialogueGen}:${call.id}`)
                  : undefined,
              detail: projectCall(call, contracts),
            }));
            trace(seq, { calls: proposed });
            for (const { detail } of proposed)
              judgment("call", at, { decision: detail.decision ?? "none" });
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
          isDialogue() &&
          typeof data === "string" &&
          data.includes('"clientContent"')
        ) {
          const [, kind, counter] = promptOf(data) ?? [];
          if (kind === "nudge") readback?.nudged(sequence, sentAt);
          else if (kind) {
            if (readback && counter) readback.stats[counter]++;
            // A nudge asks for the turn that is still missing. Any other
            // prompt replaces what the model was asked to say.
            prompt = { id: ++promptCount, seq: sequence };
            publish({
              socket,
              dialogue: true,
              prompt: { id: prompt.id, kind, ms: sentAt },
            });
          }
          if (kind) readback?.onChange?.();
        }
        // A judgment socket sends its whole input at once.
        if (socket > 1 && typeof data === "string") {
          if (!audioSent && data.includes('"audio"')) {
            audioSent = true;
            judgment("audio_start", sentAt);
          } else if (data.includes('"activityEnd"'))
            judgment("audio_end", sentAt);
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
            if (role === "dialogue") socketDialogueGen = ++dialogueGenerations;
            trace(seq, { setupRole: role, setupMs: sentAt });
            judgment("opened", sentAt);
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
        const closeCode =
          Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : null;
        const closedMs = readback ? readback.now() : null;
        const counts = dialogue();
        if (counts && closeCode !== null) {
          counts.close_code = closeCode;
          readback.onChange?.();
        }
        const seq = sequence;
        judgment("closed", closedMs);
        enqueue(() => {
          if (!incomplete) trace(seq, { closed: true, closedMs, closeCode });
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

// Per-socket lifecycle summary containing only integers, booleans, and fixed
// enum labels. Never copies wire payloads, IDs, text, or addresses.
export function socketLifecycle(events) {
  const rows = new Map();
  for (const { socket, trace } of events) {
    if (!trace || !Number.isInteger(socket) || socket < 1) continue;
    let row = rows.get(socket);
    if (!row) {
      row = {
        socket,
        role: "unknown",
        opened_ms: null,
        setup_ms: null,
        ready_ms: null,
        closed_ms: null,
        close_code: null,
        last_event: null,
        usage_events: 0,
        go_away: false,
      };
      rows.set(socket, row);
    }
    if (trace.openedMs !== undefined) {
      row.opened_ms ??= trace.openedMs;
      row.last_event = "opened";
    }
    if (trace.setupRole) {
      row.role =
        row.role !== "unknown" && row.role !== trace.setupRole
          ? "unknown"
          : trace.setupRole;
      if (trace.setupMs !== undefined) row.setup_ms ??= trace.setupMs;
      row.last_event = "setup";
    }
    if (trace.readyMs !== undefined) {
      row.ready_ms ??= trace.readyMs;
      row.last_event = "setup_complete";
    }
    if (trace.calls) row.last_event = "tool_call";
    if (trace.sent) row.last_event = "tool_response";
    if (trace.model) row.last_event = "model_turn";
    if (trace.turnComplete) row.last_event = "turn_complete";
    if (trace.usageEvent) {
      row.usage_events++;
      row.last_event = "usage";
    }
    if (trace.goAway) {
      row.go_away = true;
      row.last_event = "go_away";
    }
    if (trace.closed) {
      if (trace.closedMs !== undefined) row.closed_ms = trace.closedMs;
      if (trace.closeCode !== undefined) row.close_code = trace.closeCode;
      row.last_event = "closed";
    }
  }
  return [...rows.values()].sort((a, b) => a.socket - b.socket);
}

const maxTranscriptRows = 40;

// Why the worker may not take a transcription for a consent: a non-speech tag,
// another language or other words. Counts and fixed codes, never the text. The
// caller only ever says the two answers compared here.
const tag = /<[a-z_ ]{1,20}>/giu;
const kinds = {
  han: /\p{Script=Han}/gu,
  latin: /\p{Script=Latin}/gu,
  other_letters: /(?![\p{Script=Han}\p{Script=Latin}])[\p{L}\p{M}]/gu,
  digits: /\p{N}/gu,
  marks: /[\p{P}\p{S}]/gu,
  spaces: /\s/gu,
};
// Every character of the answers above and of the caller's 對，沒錯 that has two
// forms, and those of 問題 and 確認.
const traditional = {
  这: "這",
  样: "樣",
  没: "沒",
  问: "問",
  题: "題",
  确: "確",
  认: "認",
  错: "錯",
  对: "對",
  点: "點",
  发: "發",
  预: "預",
  约: "約",
  车: "車",
  资: "資",
  变: "變",
  张: "張",
  单: "單",
  请: "請",
  帮: "幫",
  刚: "剛",
  计: "計",
};
export const lettersOf = (text) =>
  text
    .replace(/[^\p{L}\p{N}]/gu, "")
    .replace(/./gu, (char) => traditional[char] ?? char);
export function editDistance(from, to) {
  const [a, b] = [[...from], [...to]];
  let row = b.map((_, i) => i + 1);
  for (const [i, char] of a.entries()) {
    let [left, diagonal] = [i + 1, i];
    row = row.map((above, j) => {
      const cost = Math.min(
        left + 1,
        above + 1,
        diagonal + (char === b[j] ? 0 : 1),
      );
      diagonal = above;
      left = cost;
      return cost;
    });
  }
  return row.at(-1) ?? a.length;
}
export function transcriptShape(text) {
  const tags = text.match(tag)?.length ?? 0;
  const rest = text.replace(tag, "");
  const letters = lettersOf(rest);
  const answers = [phrases.confirm, phrases.reject].map(lettersOf);
  return {
    tags,
    ...Object.fromEntries(
      Object.entries(kinds).map(([kind, pattern]) => [
        kind,
        rest.match(pattern)?.length ?? 0,
      ]),
    ),
    words: answers.includes(letters)
      ? "answer"
      : answers.some((answer) => letters.includes(answer))
        ? "answer_and_more"
        : "other",
  };
}

// One row per isolated judgment. Every time counts from the same worker
// launch as the caller's answers and the API requests. The worker holds one
// judgment at a time, so the first isolated request after a tool call and
// before the next judgment's call is the decision which reached the API.
export function judgmentRows(events, requests) {
  const rows = new Map();
  for (const { socket, judgment } of events) {
    if (!rows.has(socket))
      rows.set(socket, {
        socket,
        opened_ms: null,
        audio_start_ms: null,
        audio_end_ms: null,
        calls: [],
        transcriptions: [],
        transcriptions_dropped: 0,
        turn_complete_ms: null,
        closed_ms: null,
        api: null,
        lowered: null,
      });
    const row = rows.get(socket);
    const { kind, ms, ...fields } = judgment;
    if (kind === "call") row.calls.push({ ms, ...fields });
    else if (kind !== "heard") row[kind + "_ms"] ??= ms;
    else if (row.transcriptions.length < maxTranscriptRows)
      row.transcriptions.push({ ms, ...fields });
    else row.transcriptions_dropped++;
  }
  const list = [...rows.values()];
  for (const [i, row] of list.entries()) {
    const [call] = row.calls;
    if (!call) continue;
    const next = list.slice(i + 1).find((other) => other.calls.length);
    const request = requests.find(
      ({ role, ms }) =>
        role === "confirmation" && ms >= call.ms && !(ms >= next?.calls[0].ms),
    );
    if (!request) continue;
    const { ms, decision, outcome, error_code } = request;
    row.api = { ms, decision, outcome, error_code };
    row.lowered = call.decision === "confirm" && decision === "unclear";
  }
  return list;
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
