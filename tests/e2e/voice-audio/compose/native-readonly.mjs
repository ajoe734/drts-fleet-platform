// VOICE-E2E-COMPOSE-001-DEV-33 under VOICE-E2E-COMPOSE-001. One read-only SIP
// call on the Worker's own provider connection: what the Worker reports about
// it, and the judge that joins those reports with the API, the PBX and the RTP.
//
// The file has two sides. Loaded as the Worker's `--import` with
// `?observe-worker`, it reports to the harness and changes nothing that the
// Worker sends. In the harness it listens, drives the call and judges it.
//
// The Worker's image gets this one file, so only Node's own modules may be
// imported statically. Usage and limits are in native-readonly.md.

import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { basename, dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

export const NATIVE_OBSERVER_PORT = 18096;
export const OBSERVER_ENV = Object.freeze({
  // `KEY` in the name keeps the value out of configSha256.
  key: "VOICE_NATIVE_OBSERVER_KEY",
  port: "VOICE_NATIVE_OBSERVER_PORT",
});
/** The Worker's `--import`. Another path is fine if the file is the same. */
export const NATIVE_OBSERVER_URL = new URL(
  "native-readonly.mjs?observe-worker",
  import.meta.url,
).href;

const LOOPBACK = "127.0.0.1";
// Settings that put a double, a proxy or other code between main() and the
// provider. None of them belongs in a native run.
const REDIRECTS =
  /^(?:VOICE_(?:ISOLATED|FAULT)_.*|VOICE_NATIVE_REALTIME_URL|NODE_(?:OPTIONS|PATH|EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED|USE_ENV_PROXY))$/u;
export const redirectsIn = (env) =>
  Object.keys(env).filter((name) => REDIRECTS.test(name));

const digest = (value) => createHash("sha256").update(value).digest("hex");
export const observerSha256 = () =>
  digest(readFileSync(new URL(import.meta.url)));

/**
 * The digests of a Worker's entry and of its whole build. main() loads its own
 * modules from beside the entry, so a double in one of them shows as well. The
 * packages in node_modules are not covered. For them the image's digest counts.
 */
export function readProgram(entry) {
  // Node loads a linked entry, and with it the modules, from its real place.
  const main = realpathSync(entry);
  const root = dirname(main);
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((item) => !item.isDirectory())
    .map((item) => {
      const path = join(item.parentPath, item.name);
      // A link leads out of the build, so it never equals a file of it.
      return [
        relative(root, path),
        item.isFile() ? digest(readFileSync(path)) : null,
      ];
    })
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return {
    entrySha256: digest(readFileSync(main)),
    programSha256: digest(JSON.stringify([basename(main), files])),
  };
}

export class NativeReadonlyError extends Error {
  constructor(code) {
    super(code);
    this.name = "NativeReadonlyError";
    this.code = code;
  }
}
function need(condition, code) {
  if (!condition) throw new NativeReadonlyError(code);
}

// ---------------------------------------------------------------------------
// In the Worker
// ---------------------------------------------------------------------------

/** Canonical JSON as in ../evidence/format.mjs, without its final newline. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const members = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
  return `{${members.join(",")}}`;
}

function toolChoice(value) {
  if (value === undefined || value === null) return "unset";
  return ["auto", "none", "required"].includes(value) ? value : "named";
}

/** What a frame shows beyond the product's own projection of it. */
function frameFacts(provider, { event_type: type, call_id_sha256 }, frame) {
  if (type === "response_create") {
    const { tool_choice, instructions, tools } = frame().response ?? {};
    return {
      tool_choice: toolChoice(tool_choice),
      ...(instructions === undefined
        ? {}
        : { instructions_sha256: digest(String(instructions)) }),
      ...(tools === undefined
        ? {}
        : {
            tool_schema_sha256: digest(
              `${canonical(
                tools.map(({ name, description, parameters }) => ({
                  name,
                  description,
                  parameters,
                })),
              )}\n`,
            ),
          }),
    };
  }
  if (type !== "tool_result_sent") return {};
  const sent =
    provider === "openai"
      ? [[frame().item.call_id, frame().item.output]]
      : frame().toolResponse.functionResponses.map(({ id, response }) => [
          id,
          JSON.stringify(response),
        ]);
  const own = sent.filter(([id]) => digest(String(id)) === call_id_sha256);
  // Two results under one ID cannot be told apart. Then neither gets a digest.
  return own.length === 1 ? { output_sha256: digest(own[0][1]) } : {};
}

/**
 * GAP3 reports that a tool result was sent, but not which. This adds the digest
 * of the exact text, and whether the model was free to choose a tool. The hook
 * runs after the socket has sent the frame and the transport ignores what it
 * throws, so a call cannot be changed or stopped from here.
 */
export function extendProjection(projection) {
  const create = projection.createNativeProviderProjection;
  projection.createNativeProviderProjection = (
    provider,
    observe,
    observeSession,
  ) => {
    let text;
    let setupChoice;
    const frame = () => JSON.parse(text);
    const hook = create(
      provider,
      (event) => observe({ ...event, ...frameFacts(provider, event, frame) }),
      observeSession &&
        ((session) =>
          observeSession({
            ...session,
            tool_choice:
              provider === "openai"
                ? toolChoice(frame().session.tool_choice)
                : setupChoice,
          })),
    );
    return (phase, data) => {
      text = data;
      // Gemini's acknowledgement repeats nothing of the setup it accepts. The
      // transport refuses every other first frame, so this parses only one.
      if (provider !== "openai" && phase === "sent" && !setupChoice) {
        const mode = frame().setup?.toolConfig?.functionCallingConfig?.mode;
        setupChoice = toolChoice(mode?.toLowerCase() ?? "auto");
      }
      hook(phase, data);
    };
  };
}

/** Runs before main(). If this throws, the Worker does not start. */
async function observeWorker() {
  const entry = realpathSync(process.argv[1]);
  const { entrySha256, programSha256 } = readProgram(entry);
  const loadWorker = createRequire(entry);
  const native = "./providers/native-voice/";
  extendProjection(loadWorker(`${native}native-provider-observation.js`));
  const { subscribeNativeProviderObservation } = loadWorker(
    `${native}hosted-native-websocket.js`,
  );
  const socket = connect({
    host: LOOPBACK,
    port: Number(process.env[OBSERVER_ENV.port]),
  });
  await once(socket, "connect");
  // A lost harness must not end a call or keep the Worker alive.
  socket.on("error", () => {});
  socket.unref();
  let n = 0;
  const send = (type, body) =>
    socket.write(
      `${JSON.stringify({ n: ++n, type, at_ms: Date.now(), ...body })}\n`,
    );
  send("hello", {
    key: process.env[OBSERVER_ENV.key],
    worker: {
      exec_argv: process.execArgv,
      entry,
      entry_sha256: entrySha256,
      program_sha256: programSha256,
      observer_sha256: observerSha256(),
      redirects: redirectsIn(process.env),
    },
  });
  subscribeNativeProviderObservation(
    (event) => send("event", { event }),
    (session) => send("session", { session }),
  );
}

// ---------------------------------------------------------------------------
// The harness side of that connection
// ---------------------------------------------------------------------------

/**
 * Listens for the one Worker that has this run's key. Anything else on the
 * port, a lost connection or a missing record is a lasting entry in
 * `failures`, and the judge accepts none.
 */
export async function listenNativeWorker({ key, port = NATIVE_OBSERVER_PORT }) {
  const observation = { worker: null, events: [], sessions: [], failures: [] };
  const sockets = new Set();
  let owner;
  let closing = false;

  const server = createServer((socket) => {
    sockets.add(socket);
    let last = 0;
    const refuse = (code) => {
      observation.failures.push(code);
      socket.destroy();
    };
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      if (socket === owner && !closing) refuse("worker_lost");
    });
    createInterface({ input: socket }).on("line", (line) => {
      if (socket.destroyed) return;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        return refuse("malformed_record");
      }
      const { n, type, at_ms, event, session } = record ?? {};
      if (n !== last + 1) return refuse("missing_record");
      last = n;
      if (socket !== owner) {
        if (type !== "hello" || !key || record.key !== key)
          return refuse("foreign_worker");
        if (owner) return refuse("second_worker");
        owner = socket;
        observation.worker = record.worker;
      } else if (type === "event" && event) {
        observation.events.push({ ...event, at_ms });
      } else if (type === "session" && session) {
        observation.sessions.push({ ...session, at_ms });
      } else refuse("malformed_record");
    });
  });
  server.listen(port, LOOPBACK);
  await once(server, "listening");
  return {
    port: server.address().port,
    observation,
    async close() {
      if (closing) return;
      closing = true;
      const closed = once(server, "close");
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

/**
 * Null, or why the process that reported is not the production Worker.
 * `program` is readProgram() of the approved build. It has to come from another
 * source than this process, whose name and path say nothing about its content.
 */
export function workerIdentityProblem(observation, { observerUrl, program }) {
  const { worker, failures } = observation;
  if (failures.length > 0) return failures[0];
  if (!worker) return "missing_worker";
  const [flag, preload, ...others] = worker.exec_argv;
  // `--eval` or a second `--import` could hand main() a double.
  if (flag !== "--import" || preload !== observerUrl || others.length > 0)
    return "injected_worker_command";
  if (!program?.entrySha256 || worker.entry_sha256 !== program.entrySha256)
    return "unknown_worker_entry";
  if (!program.programSha256 || worker.program_sha256 !== program.programSha256)
    return "changed_worker_program";
  if (worker.observer_sha256 !== observerSha256()) return "foreign_observer";
  return worker.redirects.length > 0 ? "redirected_worker" : null;
}

// ---------------------------------------------------------------------------
// The judge. It reads only what is passed in.
// ---------------------------------------------------------------------------

/** What the wire says for each provider of an approved scope. */
const PROVIDERS = Object.freeze({
  openai_realtime: {
    wire: "openai",
    region_source: "worker_platform",
    host: () => "api.openai.com",
    // OpenAI answers with the dated snapshot behind the alias it was asked for.
    model: (reported) => reported?.replace(/-\d{4}-\d\d-\d\d$/u, ""),
    callOf: ({ providerCallId, providerConnectionGeneration }) => ({
      wireId: providerCallId,
      generation: providerConnectionGeneration,
    }),
  },
  gemini_live: {
    wire: "gemini_vertex",
    region_source: "provider_endpoint",
    host: ({ region }) => `${region}-aiplatform.googleapis.com`,
    model: (reported) => reported,
    // The Worker also puts the connection's number in front of Gemini's ID.
    callOf({ providerCallId, providerConnectionGeneration }) {
      const [, prefix, wireId] = /^(\d+):(.+)$/su.exec(providerCallId) ?? [];
      const agreed = prefix === String(providerConnectionGeneration);
      return {
        wireId,
        generation: agreed ? providerConnectionGeneration : undefined,
      };
    },
  },
});
export const isNativeProvider = (provider) =>
  Object.hasOwn(PROVIDERS, provider);

// `LIVE` of ../evidence/format.mjs, which a Worker's image does not have.
const NATIVE_PROFILE = "D2_sip_audio_live_provider";
/**
 * Whether a run asks for a call on a real provider and is approved for one. Any
 * other profile is an offline one, for which nobody approves such a connection.
 */
export const isNativeProfile = ({ profile, approvedScope }) =>
  profile === NATIVE_PROFILE && approvedScope.profile === NATIVE_PROFILE;

// The sessions of both providers count their own connections from 1. A call that
// is accepted here has only one.
const FIRST_CONNECTION = 1;

const of = (events, type) =>
  events.filter(({ event_type }) => event_type === type);

/**
 * The provider connections that the Worker has reported in all. One that is
 * closed, or that failed before it was open, has been spent as well.
 */
function countConnections({ events, sessions }) {
  const idsOf = (records) =>
    new Set(records.map((record) => record.connection_sha256));
  const all = idsOf([...events, ...sessions]);
  const ended = idsOf(of(events, "provider_disconnected"));
  return { spent: all.size, open: all.difference(ended).size };
}

/**
 * Whether a digest is that of the product's own instructions at some minute
 * between the two times. Their only variable part is that clock.
 */
function isMainDialogue(sha256, build, fromMs, toMs) {
  for (let ms = fromMs - 60_000; ms <= toMs + 60_000; ms += 60_000)
    if (digest(build(() => new Date(ms))) === sha256) return true;
  return false;
}

/**
 * The call's single provider connection and what the provider acknowledged on
 * it. `observation` holds the records since the call was dialled.
 */
export function judgeConnection(observation, approved, buildInstructions) {
  const { events, sessions, failures } = observation;
  const rules = PROVIDERS[approved.provider];
  need(rules, "not_a_native_provider");
  need(failures.length === 0, failures[0]);
  const [connected, ...others] = of(events, "provider_connected");
  need(connected, "no_native_connection");
  need(others.length === 0, "second_native_connection");
  const { connection_sha256: connection } = connected;
  const own = (record) =>
    record.provider === rules.wire && record.connection_sha256 === connection;
  need(
    events.every((event, at) => own(event) && event.sequence === at + 1) &&
      sessions.every(own),
    "foreign_native_record",
  );

  const expected = {
    endpoint_host: rules.host(approved),
    protocol: approved.protocol,
    region: approved.region,
    region_source: rules.region_source,
    instructions_kind: "main_dialogue",
    baseline_instructions_sha256: approved.promptSha256,
    tool_schema_sha256: approved.toolSchemaSha256,
  };
  const loaded = sessions.filter((session) => {
    let complete = true;
    for (const [name, value] of Object.entries(expected)) {
      // A later update may leave a field out. It may never contradict one.
      if (session[name] === undefined) complete = false;
      else need(session[name] === value, `${name}_mismatch`);
    }
    if (session.model === undefined) complete = false;
    else need(rules.model(session.model) === approved.model, "model_mismatch");
    if (session.instructions_sha256 !== undefined)
      need(
        isMainDialogue(
          session.instructions_sha256,
          buildInstructions,
          connected.at_ms,
          session.at_ms,
        ),
        "changed_instructions",
      );
    if (session.tool_choice === "unset") complete = false;
    else need(session.tool_choice === "auto", "forced_tool_choice");
    return complete;
  });
  need(loaded.length > 0, "session_not_acknowledged");
  // OpenAI allows one response to replace what the session has loaded.
  for (const request of of(events, "response_create")) {
    need(["auto", "unset"].includes(request.tool_choice), "forced_tool_choice");
    need(
      request.instructions_sha256 === undefined ||
        isMainDialogue(
          request.instructions_sha256,
          buildInstructions,
          connected.at_ms,
          request.at_ms,
        ),
      "changed_instructions",
    );
    need(
      [undefined, approved.toolSchemaSha256].includes(
        request.tool_schema_sha256,
      ),
      "changed_tools",
    );
  }
  return { connection, connected, session: loaded[0], rules };
}

/**
 * Joins each tool call of the model with its one API request and with the
 * result on the same connection. `exchanges` are those that the API observer
 * saw during the call. `voiceSessionId` comes from the database: it is another
 * identity than the connection, and only the API request holds both.
 */
export function judgeTools({
  observation,
  approved,
  buildInstructions,
  exchanges,
  voiceSessionId,
  isReadOnly,
  expectedTool,
}) {
  const { events } = observation;
  const { connection, session, rules } = judgeConnection(
    observation,
    approved,
    buildInstructions,
  );
  const calls = of(events, "arguments_complete");
  const results = of(events, "tool_result_sent");
  need(
    calls.some(({ tool_name }) => tool_name === expectedTool),
    "tool_not_selected",
  );
  need(
    new Set(calls.map(({ call_id_sha256 }) => call_id_sha256)).size ===
      calls.length,
    "duplicate_tool_call",
  );
  need(exchanges.length === calls.length, "unmatched_api_request");
  need(results.length === calls.length, "unmatched_tool_result");

  const tools = calls.map((call) => {
    const id = call.call_id_sha256;
    need(
      isReadOnly(call.tool_name) && session.tool_names.includes(call.tool_name),
      "not_a_read_only_tool",
    );
    need(session.after_sequence < call.sequence, "tool_before_session");
    const requests = exchanges.filter(({ context }) => {
      const { wireId } = rules.callOf(context ?? {});
      return wireId !== undefined && digest(wireId) === id;
    });
    need(requests.length === 1, "unmatched_api_request");
    const [{ kind, name, session_id, context, data }] = requests;
    need(kind === "tool_execution" && name === call.tool_name, "renamed_tool");
    // The native side of the request: this connection and this very call.
    need(
      rules.callOf(context).generation === FIRST_CONNECTION,
      "foreign_native_generation",
    );
    need(
      context.executionRef === `exec_${context.providerCallId}`,
      "foreign_execution",
    );
    // Its database side. The two identities have nothing in common.
    need(
      voiceSessionId &&
        session_id === voiceSessionId &&
        context.voiceSessionId === voiceSessionId,
      "foreign_voice_session",
    );
    // Gemini has no response ID on the wire, so there is no turn to compare.
    need(
      rules.wire !== "openai" ||
        call.provider_turn_sha256 ===
          digest(`${connection}:${context.providerResponseId}`),
      "foreign_provider_turn",
    );
    const sent = results.filter((result) => result.call_id_sha256 === id);
    need(sent.length === 1, "unmatched_tool_result");
    const [result] = sent;
    need(
      result.sequence > call.sequence &&
        result.tool_name === call.tool_name &&
        result.provider_turn_sha256 === call.provider_turn_sha256,
      "unbound_tool_result",
    );
    need(
      result.output_sha256 === digest(JSON.stringify(data)),
      "changed_tool_result",
    );
    // The API has to name what it ran. An equal digest only says that the
    // Worker has passed the answer on, right or wrong.
    need(
      data?.tool === name && data.correlation_ref === context.executionRef,
      "foreign_tool_result",
    );
    need(data.outcome === "ok", "tool_not_ok");
    return {
      name,
      call_id_sha256: id,
      ...(call.provider_turn_sha256
        ? { provider_turn_sha256: call.provider_turn_sha256 }
        : {}),
      output_sha256: result.output_sha256,
      outcome: data.outcome,
      sequence: [call.sequence, result.sequence],
    };
  });

  // The answer has to follow the last result. OpenAI reports its start.
  const last = results.at(-1);
  const answered =
    rules.wire === "openai"
      ? of(events, "response_created").find(
          ({ sequence }) => sequence > last.sequence,
        )
      : last;
  need(answered, "result_not_continued");
  return {
    connection,
    session,
    tools,
    askedByMs: calls[0].at_ms,
    answeredFromMs: answered.at_ms,
  };
}

// 0.5 s of sound above the level that full-booking calls audible.
const AUDIBLE_FRAMES = 25;
const AUDIBLE_RMS = 400 / 32_768;

/**
 * Both directions of the finished call. `call` comes from readCall() and
 * `tracks` from readCapture(), both on the same packet capture.
 */
export function judgeMedia({
  call,
  tracks,
  callId,
  askedByMs,
  answeredFromMs,
  rms,
}) {
  need(call.callId === callId && tracks.callId === callId, "foreign_sip_call");
  need(tracks.hangupCause === 16, "abnormal_hangup");
  need(call.afterBye === 0, "rtp_after_hangup");
  need(
    tracks.uaToPbx.counters.lostPackets === 0 &&
      tracks.pbxToUa.counters.lostPackets === 0,
    "lost_rtp",
  );
  const audible = (direction, during) =>
    call.packets.filter(
      (packet) =>
        packet.direction === direction &&
        during(packet.atUs / 1000) &&
        rms(packet.payload) >= AUDIBLE_RMS,
    ).length;
  const askedFrames = audible("caller", (ms) => ms < askedByMs);
  const answerFrames = audible("callee", (ms) => ms > answeredFromMs);
  need(askedFrames >= AUDIBLE_FRAMES, "no_question_audio");
  need(answerFrames >= AUDIBLE_FRAMES, "no_answer_audio");
  return { askedFrames, answerFrames };
}

const EFFECTS = Object.freeze([
  "orders",
  "jobs",
  "assignments",
  "tasks",
  "dispatch",
  "receipts",
  "consumed",
]);
export function judgeEffects(counts) {
  need(
    EFFECTS.every((name) => counts?.[name] === 0),
    "side_effect",
  );
}

// ---------------------------------------------------------------------------
// The call
// ---------------------------------------------------------------------------

/**
 * The only recorded turn of the corpus that asks for general information. It is
 * a means to ask, not a run of VA-L02: this call has no case result.
 */
export const CANARY_QUESTION = Object.freeze({
  caseId: "VA-L02",
  turnId: "utt_l02_02",
  expectedTool: "search_service_knowledge",
});

const ANSWER_SETTLE_MS = 2000;
const CHECK_INTERVAL_MS = 25;

async function waitFor(check, code, { signal, limitMs = 8000 } = {}) {
  const deadline = performance.now() + limitMs;
  for (;;) {
    signal?.throwIfAborted();
    const value = await check();
    if (value) return value;
    need(performance.now() < deadline, code);
    await delay(CHECK_INTERVAL_MS, undefined, { signal });
  }
}

/** The parts of the harness that a Worker never needs. */
async function loadParts() {
  const [driver, media, capture, pbx, audio, ua, corpus, privacy] =
    await Promise.all([
      import("./drive-call.mjs"),
      import("../faults/isolated/media.mjs"),
      import("../asterisk/isolated/capture.mjs"),
      import("../rtp/pbx-capture.mjs"),
      import("../sip-to-llm-sim/audio-synth.mjs"),
      import("../scenario/ua-caller.mjs"),
      import("../../../fixtures/voice-audio-e2e/validate.mjs"),
      import("../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs"),
    ]);
  const { VOICE_AGENT_TOOL_REGISTRY } = createRequire(
    new URL(
      "../../../../apps/voice-media-worker/package.json",
      import.meta.url,
    ),
  )("@drts/contracts");
  return {
    ...driver,
    ...media,
    ...capture,
    ...pbx,
    ...audio,
    ...ua,
    ...corpus,
    ...privacy,
    isReadOnly: (name) =>
      VOICE_AGENT_TOOL_REGISTRY[name]?.executionMode === "read",
  };
}

const CAPTURE = Object.freeze([
  ..."-n -U --immediate-mode -B 32768 -s 0 -i lo -w".split(" "),
]);
// The SIP and RTP ports of both sides, as in drive-call.mjs.
const CAPTURE_FILTER =
  "ip and src host 127.0.0.1 and dst host 127.0.0.1 and udp and (port 15060 or port 15061 or portrange 16000-16019)";

/** Starts tcpdump. `stop` throws unless it ran to the end and exited well. */
function startCapture(system, pcap) {
  const child = system.spawn("tcpdump", [...CAPTURE, pcap, CAPTURE_FILTER], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const ended = () => child.exitCode !== null || child.signalCode !== null;
  const capture = { listening: false, failed: false };
  child.on("error", () => (capture.failed = true));
  child.on("exit", () => (capture.failed ||= !capture.stopping));
  child.stderr.on("data", (chunk) => {
    if (chunk.toString().includes("listening on lo")) capture.listening = true;
  });
  capture.stop = async () => {
    if (!child.pid) return;
    capture.stopping = true;
    if (!ended()) {
      const exit = once(child, "exit", { signal: AbortSignal.timeout(5500) });
      child.kill("SIGTERM");
      await exit.catch(() => child.kill("SIGKILL"));
    }
    need(!capture.failed && child.exitCode === 0, "capture_failed");
  };
  return capture;
}

/**
 * Dials one call and returns the `provider` resource for driveCall(). `current`
 * and `system` are those of isolated-wiring.mjs, as for openCall(). The
 * `worker` resource has to come from native-worker-stage.mjs.
 */
export async function openNativeReadonlyCall({
  runId,
  candidateSha,
  approvedScope,
  ctx,
  current,
  system,
  question = CANARY_QUESTION,
  parts: replacements = {},
}) {
  const { database, dbRunId, api } = ctx.resources.get("api_db");
  const { native } = ctx.resources.get("worker");
  need(
    native?.runId === runId && native.candidateSha === candidateSha,
    "foreign_worker",
  );
  const { observation } = native;
  /**
   * The approval that the Worker was started with, in the window that was fixed
   * then, and enough of its connections for `more` than have been spent. The
   * approval prices them one after the other (EXECUTION_ENVELOPE.concurrency),
   * so no two may be open at once, whatever is left of the total.
   */
  function checkApproval({ more }) {
    const problem = native.authorizationProblem({
      runId,
      candidateSha,
      approvedScope,
    });
    need(problem === null, problem ?? "worker_not_approved");
    const { spent, open } = countConnections(observation);
    need(spent + more <= native.approvedSessions, "no_approved_session");
    need(open + more <= 1, "overlapping_connection");
  }
  checkApproval({ more: 1 });
  const parts = { ...(await loadParts()), ...replacements };
  const modules = system.loadProduct().loadCallModules();
  const build = modules.buildMainDialogueSystemInstructions;
  const run = { database, runId: dbRunId };
  const readEffects = async () => {
    const counts = await modules.effects(run);
    judgeEffects(counts);
    return counts;
  };
  await readEffects();

  const assetRoot = new URL(
    "../../../fixtures/voice-audio-e2e/",
    import.meta.url,
  );
  const { playbackAssets } = await parts.validateCorpus(
    current.corpus.manifest,
    { assetRoot },
  );
  const clip = playbackAssets.find(
    ({ case_id, turn_id }) =>
      case_id === question.caseId && turn_id === question.turnId,
  )?.transcoded.sha256;
  need(clip, "question_not_recorded");

  // Records of an earlier call are not this call's.
  const start = {
    events: observation.events.length,
    sessions: observation.sessions.length,
    stasis: current.events.length,
    exchanges: current.observer.exchanges.length,
  };
  const observed = () => ({
    events: observation.events.slice(start.events),
    sessions: observation.sessions.slice(start.sessions),
    failures: observation.failures,
  });

  const directory = `${current.settings.logs}/native-${runId}`;
  mkdirSync(directory, { mode: 0o700 });
  const pcap = `${directory}/call.pcap`;
  const callId = `${runId}@native-readonly`;
  const frames = [];
  const heard = (type) => frames.filter((frame) => frame.type === type);
  const ua = parts.createUaCaller({
    directory,
    playbackAssets,
    assetRoot,
    clock: {
      now: () => Math.floor(system.now()),
      fromMonotonicUs: (us) => Math.floor(us / 1000),
    },
    onFrame: (frame) => frames.push(frame),
  });

  let dialled = false;
  let ending;
  let watch;
  let failure;
  const broken = Promise.withResolvers();
  broken.promise.catch(() => {});
  const capture = startCapture(system, pcap);
  /** Hangs up, waits for the caller to leave and ends the capture. Once. */
  function endCall() {
    clearInterval(watch);
    ending ??= (async () => {
      const problems = [];
      if (dialled) {
        ua.hangup();
        const left = await Promise.race([
          ua.exited,
          delay(8000, undefined, { ref: false }),
        ]);
        if (left?.code !== 0) problems.push("caller_failed");
        await delay(300); // The last packets are still on their way.
      }
      await capture.stop().catch(({ code }) => problems.push(code));
      need(problems.length === 0, problems[0]);
    })();
    return ending;
  }
  /** Throws once the call cannot be accepted any more. The reason stays. */
  function check() {
    if (failure) throw failure;
    try {
      need(!ctx.cancelled?.(), "cancelled");
      need(!current.gap, "pbx_events_lost");
      need(!capture.failed, "capture_failed");
      need(observation.failures.length === 0, observation.failures[0]);
      // Once the window has closed, only hanging up is left.
      if (!ending) checkApproval({ more: 0 });
      need(heard("malformed").length === 0, "caller_failed");
      need(ending || heard("closed").length === 0, "call_dropped");
    } catch (error) {
      failure = error;
      throw error;
    }
  }
  /**
   * Checks from the dial to the hangup, whatever is awaited in between or if
   * nobody drives the call. It hangs up itself, since every second costs money.
   */
  function startWatch() {
    watch = setInterval(() => {
      try {
        check();
      } catch (error) {
        broken.reject(error);
        endCall().catch(() => {}); // The release reports this again.
      }
    }, CHECK_INTERVAL_MS);
    watch.unref();
  }
  const wait = (ready, code, options) =>
    waitFor(
      () => {
        check();
        return ready();
      },
      code,
      options,
    );
  const packetsNow = () => parts.wholeRecords(readFileSync(pcap));

  try {
    await wait(() => capture.listening, "capture_timeout", { limitMs: 2000 });
    // The last moment before the call costs anything.
    checkApproval({ more: 1 });
    dialled = true;
    ua.dial(callId);
    startWatch();
    const { session, audio } = await wait(
      () => {
        const { sessions } = observed();
        if (sessions.length === 0 || heard("answered").length === 0)
          return null;
        // A session that is acknowledged for something else fails at once.
        const { session } = judgeConnection(observed(), approvedScope, build);
        const audio = parts.packetProfile(
          parts.readUdpDatagrams(packetsNow()),
          callId,
        );
        return audio && { session, audio };
      },
      "native_setup_timeout",
      { limitMs: 15_000 },
    );
    const rules = PROVIDERS[approvedScope.provider];
    const blocked = async () => ({
      status: "blocked",
      reason: "live_not_authorized",
    });

    return Object.freeze({
      runId,
      candidateSha,
      close: endCall,
      audioProfile: () => ({ ...audio }),
      // Named as in the scope, with the values that the provider acknowledged.
      profile: () => ({
        provider: Object.keys(PROVIDERS).find(
          (name) => PROVIDERS[name].wire === session.provider,
        ),
        model: rules.model(session.model),
        region: session.region,
        protocol: session.protocol,
      }),
      /** Digests, because the Worker never sends the content itself. */
      contentDigests: () => ({
        promptSha256: session.baseline_instructions_sha256,
        toolSchemaSha256: session.tool_schema_sha256,
      }),
      book: blocked,
      dispatch: blocked,

      async diagnose(signal) {
        /** Right before a step of the call, with no await in between. */
        const checkStep = () => {
          signal.throwIfAborted();
          check();
          need(!ending, "call_already_ended");
        };
        checkStep();
        ua.play({ transcoded_sha256: clip, overlays: [] });
        await wait(
          () => heard("played").some(({ sha256 }) => sha256 === clip),
          "question_not_played",
          { signal, limitMs: 10_000 },
        );
        // The answer is over once the caller hears nothing for a while.
        let spokenBefore;
        let quietSince;
        let spoken;
        await wait(
          () => {
            const { events } = observed();
            const results = of(events, "tool_result_sent").length;
            if (!results || results < of(events, "arguments_complete").length)
              return false;
            spokenBefore ??= heard("speech_ended").length;
            const speech = frames.filter(({ type }) =>
              ["speech_started", "speech_ended"].includes(type),
            );
            if (speech.length !== spoken) {
              spoken = speech.length;
              quietSince = system.now();
            }
            return (
              heard("speech_ended").length > spokenBefore &&
              speech.at(-1).type === "speech_ended" &&
              system.now() - quietSince >= ANSWER_SETTLE_MS
            );
          },
          "no_answer",
          { signal, limitMs: 30_000 },
        );
        const links = parts.checkBridge(
          current.events.slice(start.stasis),
          callId,
        );
        const confirmations = new modules.VoiceBookingRepository(database);
        const readSession = async () => {
          const slot = await modules.readSlot(run, api.fixture, links.caller);
          const id = slot?.voice_session_id;
          need(id, "no_voice_session");
          // readSlot() joins only the confirmation of a new booking. A question
          // about any other change shows in the session's own two columns and in
          // the open records of the session.
          need(
            slot.confirmation_state === "absent" &&
              slot.active_confirmation_id === null &&
              slot.confirmation_id === null &&
              slot.order_id === null &&
              slot.handoff_queued === false &&
              // Without a database it would find nothing.
              confirmations.isEnabled() &&
              !(await confirmations.findActiveSessionConfirmation(id)),
            "side_effect",
          );
          return id;
        };
        const voiceSessionId = await Promise.race([
          readSession(),
          broken.promise,
        ]);

        // The window may close after this hangup, but not before it.
        checkStep();
        await endCall();
        await wait(
          async () =>
            of(observed().events, "provider_disconnected").length > 0 &&
            (await parts.carrierEnded(
              run,
              api.fixture,
              links.caller,
              voiceSessionId,
            )) &&
            (await current.emptyPbx(signal)),
          "call_not_closed",
          { signal },
        );
        need((await readSession()) === voiceSessionId, "foreign_voice_session");
        const effects = await readEffects();

        // Nothing is awaited from here until the receipt is written. What has
        // arrived by now is judged, and none of it can change or get lost.
        signal.throwIfAborted();
        check();
        const { events } = observed();
        need(
          events.at(-1).event_type === "provider_disconnected" &&
            events.at(-1).termination === "close",
          "native_connection_broken",
        );
        const turn = judgeTools({
          observation: observed(),
          approved: approvedScope,
          buildInstructions: build,
          exchanges: current.observer.exchanges.slice(start.exchanges),
          voiceSessionId,
          isReadOnly: parts.isReadOnly,
          expectedTool: question.expectedTool,
        });
        const bytes = readFileSync(pcap);
        const tracks = parts.readCapture(bytes);
        const sound = judgeMedia({
          call: parts.readCall(bytes),
          tracks,
          callId,
          askedByMs: turn.askedByMs,
          answeredFromMs: turn.answeredFromMs,
          rms: parts.computeUlawRms,
        });
        const { spent: used } = countConnections(observation);
        need(used <= native.approvedSessions, "no_approved_session");

        const hash = (value) => digest(`${runId}:${value}`);
        const track = ({ counters, wav }) => ({
          packets: counters.packets,
          lostPackets: counters.lostPackets,
          jitterUs: counters.jitterUs,
          sha256: digest(wav),
        });
        const receipt = {
          version: 1,
          kind: "native_readonly_canary",
          // DEV-32's deterministic receipt says `deterministic_peer_rewrite`.
          selection: "model",
          // This says that one connection works. It is no D2 or D3 result.
          caseResult: null,
          livePasses: 0,
          candidateSha,
          run: hash(runId),
          sessions: { approved: native.approvedSessions, used },
          worker: {
            entrySha256: observation.worker.entry_sha256,
            programSha256: observation.worker.program_sha256,
            observerSha256: observation.worker.observer_sha256,
          },
          provider: {
            connection: turn.connection,
            endpointHost: session.endpoint_host,
            model: session.model,
            region: session.region,
            regionSource: session.region_source,
            protocol: session.protocol,
            instructionsSha256: session.instructions_sha256,
            promptSha256: session.baseline_instructions_sha256,
            toolSchemaSha256: session.tool_schema_sha256,
          },
          voiceSession: hash(voiceSessionId),
          call: hash(callId),
          channel: hash(links.caller),
          media: hash(links.media),
          bridge: hash(links.bridge),
          tools: turn.tools,
          question: clip,
          rtp: {
            pcapSha256: digest(bytes),
            caller: track(tracks.uaToPbx),
            assistant: track(tracks.pbxToUa),
            ...sound,
          },
          hangupCause: tracks.hangupCause,
          effects,
        };
        need(
          parts.scanObjectForDeniedPatterns(receipt).ok,
          "receipt_not_deidentified",
        );
        writeFileSync(
          `${directory}/native-readonly.json`,
          `${JSON.stringify(receipt, null, 2)}\n`,
          { mode: 0o600, flag: "wx" },
        );
        return receipt;
      },
    });
  } catch (error) {
    await endCall().catch(() => {});
    throw error;
  }
}

/**
 * The `provider` entry for a native run. `open` is openNativeReadonlyCall() with
 * the wiring's `current` and `system`, and `observeResources` is `provider` of
 * createResourceReadback(). Building it starts nothing.
 */
export function createNativeProviderStageFactory({ open, observeResources }) {
  return ({ runId, candidateSha, profile, approvedScope }) => {
    need(isNativeProvider(approvedScope.provider), "not_a_native_provider");
    need(isNativeProfile({ profile, approvedScope }), "invalid_profile");
    return {
      timeoutMs: 30_000,
      async acquireResource(ctx) {
        for (const id of ["api_db", "asterisk", "worker"])
          need(ctx.resources?.get(id), "missing_dependency");
        // Only native-worker-stage.mjs checks the approval and the budget.
        need(ctx.resources.get("worker").native, "worker_not_approved");
        return open({ runId, candidateSha, approvedScope, ctx });
      },
      observeResources: async (call, ctx) => ({
        ...(await observeResources(call, ctx)),
        ...call.contentDigests(),
      }),
      releaseResource: (call) => call.close(),
    };
  };
}

if (new URL(import.meta.url).searchParams.has("observe-worker"))
  await observeWorker();
