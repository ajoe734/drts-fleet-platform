// VOICE-E2E-COMPOSE-001-DEV-33: offline tests for `native-readonly.mjs`.
//
// The production Worker's sources are transpiled as its own build does. Two
// kinds of real process use them: main() itself, and a script that runs the
// Worker's provider sessions, tool executor and API client. Doubles stand in
// for the provider (an in-memory socket), the business API, the SIP caller,
// tcpdump and the database. All sockets stay on loopback. No provider, key,
// PBX or Docker is used, so nothing here is evidence of a real call.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { startAriLoopbackServer } from "../../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import { ENTITY_ID } from "../asterisk/isolated/staging.mjs";
import { PINS } from "../asterisk/readiness.mjs";
import {
  artifactRef,
  digestBytes,
  fixtureSha256,
  LIVE,
  manifestSha256,
} from "../evidence/format.mjs";
import { pricingSha256 } from "../provider/preflight.mjs";
import { encodeRtpPacket } from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import { driveCall, observeBookingApi } from "./drive-call.mjs";
import { isolatedSystem } from "./isolated-wiring.mjs";
import {
  CANARY_QUESTION,
  createNativeProviderStageFactory,
  judgeConnection,
  judgeEffects,
  judgeMedia,
  judgeTools,
  listenNativeWorker,
  NATIVE_OBSERVER_URL,
  OBSERVER_ENV,
  observerSha256,
  openNativeReadonlyCall,
  readProgram,
  workerIdentityProblem,
} from "./native-readonly.mjs";
import {
  createNativeWorkerStageFactory,
  spawnNativeWorker,
} from "./native-worker-stage.mjs";
import {
  createPinnedResourceStage,
  dueFieldsByStage,
} from "./resource-pins.mjs";
import { FIELD_STAGES } from "./resource-readback.mjs";
import { REQUIRED_STAGE_IDS } from "./run-harness.mjs";
import { SMOKE_STEP_IDS } from "./smoke-plan.mjs";

// The API observer forwards with fetch(). Nothing may leave this host.
const remote = [];
const { fetch: realFetch } = globalThis;
mock.method(globalThis, "fetch", (url, options) => {
  if (new URL(url).hostname === "127.0.0.1") return realFetch(url, options);
  remote.push(String(url));
  return assert.fail("unexpected network activity");
});
const scratch = mkdtempSync(join(tmpdir(), "voice-native-readonly-"));
const workerRoot = fileURLToPath(
  new URL("../../../../apps/voice-media-worker/", import.meta.url),
);
const production = join(scratch, "worker/dist/server.js");
/** The same sources, built apart. What a run approves comes from here only. */
const approvedBuild = join(scratch, "approved/dist/server.js");
const scripted = join(scratch, "scripted/dist/server.js");
const loadWorker = createRequire(production);
const digest = (value) => digestBytes(value);

const candidateSha = "ab".repeat(20);
const runId = "native-readonly-run";
const VOICE_SESSION = "7d3c3a52-4f0e-4b0a-9f3a-0c6d5b1c2a10";
/**
 * What the business API answers to one request, by the contract of
 * voice-domain-tool-ports.ts and with keys in an order of its own.
 */
const apiResult = ({ toolCall, trustedContext }) => ({
  tool: toolCall.name,
  outcome: "ok",
  data: { zulu: "取消費用說明", alpha: [1, { deep: null }] },
  correlation_ref: trustedContext.executionRef,
});

/**
 * The provider half of one call, spoken over an in-memory socket to the real
 * session of the Worker. It ends once the harness has closed this input.
 */
const SCRIPT = `
const native = "./providers/native-voice/";
const { createHostedNativeVoiceTransportFactory, hostedNativeVoiceEndpoint } =
  require(native + "hosted-native-websocket.js");
const { OpenAiRealtimeDuplexSession, DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE } =
  require(native + "openai-realtime-duplex-session.js");
const { GeminiLiveDuplexSession } =
  require(native + "gemini-live-duplex-session.js");
const { VoiceApiClient } = require("./server/voice-api-client.js");
const { createNativeToolCallExecutor } =
  require("./server/native-confirmation-wiring.js");

const openai = process.env.SCRIPT_PROVIDER === "openai";
let socket;
class MemorySocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  sent = [];
  constructor(url) { super(); this.url = process.env.SCRIPT_URL || url; socket = this; }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  send(data) { this.sent.push(JSON.parse(data)); }
  frame(value) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
}
const model = "gemini-live-2.5-flash-native-audio";
const target = openai
  ? { provider: "openai", modelId: "gpt-realtime" }
  : { provider: "gemini_vertex", modelId: model, project: "synthetic-project",
      location: "us-central1", apiVersion: "v1beta1" };
const access = { expiresAt: Date.now() + 60000, signal: new AbortController().signal,
  allowsTarget: () => true };
const factory = createHostedNativeVoiceTransportFactory(
  target, access, MemorySocket, async () => "us-central1");
const url = hostedNativeVoiceEndpoint(target);
const session = openai
  ? new OpenAiRealtimeDuplexSession(factory, url, "synthetic",
      DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE)
  : new GeminiLiveDuplexSession(factory, { url, voice: "Aoede",
      headers: { Authorization: "Bearer synthetic" },
      model: "projects/synthetic-project/locations/us-central1/publishers/google/models/" + model });
const execute = createNativeToolCallExecutor(new VoiceApiClient(
  { baseUrl: process.env.VOICE_API_BASE_URL }, { getToken: async () => "synthetic" }));

(async () => {
  const proposed = new Promise((resolve) => session.onEvent((event) => {
    if (event.kind === "tool_proposal") resolve(event);
  }));
  const connected = session.connect();
  await Promise.resolve();
  socket.open();
  if (openai) {
    socket.frame({ type: "session.created", event_id: "e1", session: { type: "realtime", id: "s" } });
    const update = socket.sent.find(({ type }) => type === "session.update").session;
    socket.frame({ type: "session.updated", event_id: "e2",
      session: { ...update, id: "s", model: "gpt-realtime-2025-08-28", tool_choice: "auto" } });
  } else socket.frame({ setupComplete: {} });
  await connected;
  const args = { query: "取消要收多少錢" };
  const name = "search_service_knowledge";
  if (openai) {
    socket.frame({ type: "response.created", event_id: "e3", response: { id: "resp-1" } });
    socket.frame({ type: "response.function_call_arguments.done", event_id: "e4",
      response_id: "resp-1", item_id: "item-1", output_index: 0, call_id: "call-1",
      name, arguments: JSON.stringify(args) });
    socket.frame({ type: "response.done", event_id: "e5", response: { id: "resp-1", status: "completed", output: [] } });
  } else socket.frame({ toolCall: { functionCalls: [{ id: "call-1", name, args }] } });
  const { proposal, callId, responseId } = await proposed;
  const result = await execute(process.env.SCRIPT_SESSION, proposal, callId,
    new AbortController().signal, {
      providerConnectionGeneration: 1,
      isConnectionCurrent: () => true,
      ...(openai ? { providerResponseId: responseId } : {}),
    });
  session.submitToolResult(callId, result);
  if (openai) {
    session.requestResponse();
    socket.frame({ type: "response.created", event_id: "e6", response: { id: "resp-2" } });
    socket.frame({ type: "response.done", event_id: "e7", response: { id: "resp-2", status: "completed", output: [] } });
  }
  session.terminate();
  process.stdout.write("done");
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
})().catch((error) => { console.error(error); process.exit(1); });
`;

const freePort = async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
};

/**
 * The three requests of a tool call. The proxy before it is the harness's.
 * `answer` replaces members of what the tool answers.
 */
async function startApi(answer) {
  const requests = [];
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { pathname } = new URL(req.url, "http://127.0.0.1");
    requests.push(`${req.method} ${pathname}`);
    const body = pathname.endsWith("/tool-executions")
      ? { ...apiResult(JSON.parse(Buffer.concat(chunks))), ...answer }
      : pathname.endsWith("/capabilities")
        ? { token: "synthetic" }
        : {
            session: {
              voice_session_id: VOICE_SESSION,
              resource_scope_id: "scope",
              route_profile_version: 1,
              lease_epoch: 1,
              session_version: 1,
            },
          };
    res.setHeader("content-type", "application/json");
    res.setHeader("x-drts-candidate-sha", candidateSha);
    res.end(JSON.stringify({ data: body }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/api`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Runs the script under the real preload and returns what the harness got. */
async function record(provider, { env = {}, answer } = {}) {
  const api = await startApi(answer);
  const port = await freePort();
  const observer = await observeBookingApi({
    baseUrl: api.baseUrl,
    candidateSha,
    port,
  });
  const key = "synthetic-observer-key";
  const listener = await listenNativeWorker({ key, port: 0 });
  const child = spawnNativeWorker({
    nodeArgs: ["--import", NATIVE_OBSERVER_URL],
    entry: scripted,
    cwd: scratch,
    env: {
      [OBSERVER_ENV.key]: key,
      [OBSERVER_ENV.port]: String(listener.port),
      VOICE_API_BASE_URL: `http://127.0.0.1:${port}/api`,
      SCRIPT_PROVIDER: provider,
      SCRIPT_SESSION: VOICE_SESSION,
      ...env,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    const [output] = await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit").then(() => assert.fail("the script ended early")),
    ]);
    assert.equal(String(output), "done");
    const { observation } = listener;
    // The Worker's writes arrive after those of its own stdout.
    for (let i = 0; i < 200; i += 1) {
      if (observation.events.at(-1)?.event_type === "provider_disconnected")
        break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return structuredClone({ observation, exchanges: observer.exchanges });
  } finally {
    child.stdin.end();
    if (child.exitCode === null) await once(child, "exit");
    await listener.close();
    await observer.close();
    await api.close();
  }
}

const recorded = {};
let build;
let promptSha256;
let toolSchemaSha256;
before(async () => {
  const { default: ts } = await import("typescript");
  const source = join(workerRoot, "src");
  for (const path of readdirSync(source, { recursive: true })) {
    if (!path.endsWith(".ts")) continue;
    const { outputText } = ts.transpileModule(
      readFileSync(join(source, path), "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      },
    );
    for (const entry of [production, approvedBuild]) {
      const target = join(dirname(entry), path.replace(/ts$/u, "js"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, outputText);
    }
  }
  symlinkSync(
    join(workerRoot, "node_modules"),
    join(scratch, "worker/node_modules"),
  );
  mkdirSync(dirname(scripted), { recursive: true });
  for (const part of ["providers", "server"])
    symlinkSync(join(dirname(production), part), join(dirname(scripted), part));
  writeFileSync(scripted, SCRIPT);

  // The approved digests come from the product's text and tools, by the rules
  // of evidence/format.mjs and not from what the Worker reports.
  const native = "./providers/native-voice/";
  build = loadWorker(
    `${native}current-time-context.js`,
  ).buildMainDialogueSystemInstructions;
  const { VOICE_BASELINE_SYSTEM_INSTRUCTIONS } = loadWorker("@drts/contracts");
  promptSha256 = digest(VOICE_BASELINE_SYSTEM_INSTRUCTIONS.join("\n"));
  toolSchemaSha256 = manifestSha256(
    loadWorker(`${native}shared-gate-bridge.js`)
      .getRealtimeVoiceTools()
      .map(({ name, description, parameters }) => ({
        name,
        description,
        parameters: JSON.parse(JSON.stringify(parameters)),
      })),
  );
  [recorded.openai_realtime, recorded.gemini_live] = await Promise.all([
    record("openai"),
    record("gemini"),
  ]);
});
after(() => {
  assert.deepEqual(remote, []);
  rmSync(scratch, { recursive: true, force: true });
});

const PROFILES = {
  openai_realtime: {
    provider: "openai_realtime",
    model: "gpt-realtime",
    region: "us-central1",
    protocol: "ga",
  },
  gemini_live: {
    provider: "gemini_live",
    model: "gemini-live-2.5-flash-native-audio",
    region: "us-central1",
    protocol: "v1beta1",
  },
};
const providers = Object.keys(PROFILES);
const { VoiceBookingRepository } = isolatedSystem
  .loadProduct()
  .loadCallModules();
const audioProfile = {
  codec: "PCMU",
  sampleRateHz: 8000,
  channels: 1,
  packetizationMs: 20,
};
const id = (label) => digest(`native-readonly:${label}`);
const approvedScope = (provider) => ({
  candidateSha,
  candidateIdHash: id("candidate"),
  apiImageDigest: `sha256:${id("api")}`,
  workerImageDigest: `sha256:${id("worker")}`,
  pbxPackageDigest: `sha256:${id("pbx")}`,
  pbxModuleManifest: artifactRef(id("modules")),
  schemaVersion: "1",
  migrationSha256: id("migration"),
  fixtureSha256,
  dataSha256: id("data"),
  configSha256: id("config"),
  corpusSha256: id("corpus"),
  promptSha256,
  toolSchemaSha256,
  environment: "isolated_hosted",
  runNamespaceHash: id("namespace"),
  evidenceClass: LIVE,
  profile: LIVE,
  audioProfile,
  costCeilingUsdMicros: 1_000_000,
  pricingSha256,
  ...PROFILES[provider],
});

const isReadOnly = (name) =>
  loadWorker("@drts/contracts").VOICE_AGENT_TOOL_REGISTRY[name]
    ?.executionMode === "read";
const factsOf = (provider) => ({
  ...structuredClone(recorded[provider]),
  approved: approvedScope(provider),
  buildInstructions: build,
  voiceSessionId: VOICE_SESSION,
  isReadOnly,
  expectedTool: "search_service_knowledge",
});
const event = ({ observation }, type) =>
  observation.events.find(({ event_type }) => event_type === type);
/** The change as if the Worker had sent it on: the digests still agree. */
const answered = (change) => (facts) => {
  const [{ data }] = facts.exchanges;
  Object.assign(data, change);
  event(facts, "tool_result_sent").output_sha256 = digest(JSON.stringify(data));
};

for (const provider of providers) {
  test(`${provider}: the real Worker code joins the model's choice, one API request and the same result on one connection`, () => {
    const facts = factsOf(provider);
    const { observation, exchanges } = facts;
    assert.deepEqual(observation.failures, []);
    assert.equal(exchanges.length, 1);
    // The API's own answer to this request, and not a fixed text.
    const callId = provider === "gemini_live" ? "1:call-1" : "call-1";
    assert.equal(exchanges[0].context.providerCallId, callId);
    assert.deepEqual(
      exchanges[0].data,
      apiResult({
        toolCall: { name: "search_service_knowledge" },
        trustedContext: { executionRef: `exec_${callId}` },
      }),
    );
    const turn = judgeTools(facts);
    // The API client keeps the order of the keys, so the text is the same.
    assert.deepEqual(turn.tools, [
      {
        name: "search_service_knowledge",
        call_id_sha256: digest("call-1"),
        ...(provider === "openai_realtime"
          ? {
              provider_turn_sha256: digest(`${turn.connection}:resp-1`),
            }
          : {}),
        output_sha256: digest(JSON.stringify(exchanges[0].data)),
        outcome: "ok",
        sequence: turn.tools[0].sequence,
      },
    ]);
    // The connection is not the voice session. Only the request has both.
    assert.notEqual(turn.connection, digest(VOICE_SESSION));
    assert.ok(turn.answeredFromMs >= turn.askedByMs);
    // Digests only: neither the question nor the answer leaves the Worker.
    assert.doesNotMatch(JSON.stringify(observation), /取消|synthetic|call-1/u);
  });
}

/** Each change makes one record contradict another. */
const refusals = {
  "a second connection": [
    "second_native_connection",
    ({ observation }) =>
      observation.events.push({
        ...event({ observation }, "provider_connected"),
        connection_sha256: id("other"),
        sequence: 1,
      }),
  ],
  "an event of another connection": [
    "foreign_native_record",
    (facts) => {
      event(facts, "tool_result_sent").connection_sha256 = id("other");
    },
  ],
  "a session of another connection": [
    "foreign_native_record",
    ({ observation }) => {
      observation.sessions[0].connection_sha256 = id("other");
    },
  ],
  "a missing event": [
    "foreign_native_record",
    ({ observation }) => observation.events.splice(1, 1),
  ],
  "a lost observer": [
    "worker_lost",
    ({ observation }) => observation.failures.push("worker_lost"),
  ],
  "no acknowledged session": [
    "session_not_acknowledged",
    ({ observation }) => {
      observation.sessions = [];
    },
  ],
  "an acknowledgement without the tools": [
    "session_not_acknowledged",
    ({ observation }) => {
      for (const session of observation.sessions)
        delete session.tool_schema_sha256;
    },
  ],
  "a tool call before the acknowledgement": [
    "tool_before_session",
    ({ observation }) => {
      for (const session of observation.sessions) session.after_sequence = 99;
    },
  ],
  "a loopback provider": [
    "endpoint_host_mismatch",
    ({ observation }) => {
      observation.sessions[0].endpoint_host = "127.0.0.1:18094";
    },
  ],
  "another model": [
    "model_mismatch",
    ({ observation }) => {
      observation.sessions[0].model = "gpt-realtime-mini";
    },
  ],
  "another region": [
    "region_mismatch",
    ({ observation }) => {
      observation.sessions[0].region = "europe-west1";
    },
  ],
  "another protocol": [
    "protocol_mismatch",
    ({ observation }) => {
      observation.sessions[0].protocol = "v1";
    },
  ],
  "another prompt": [
    "baseline_instructions_sha256_mismatch",
    ({ observation }) => {
      observation.sessions[0].baseline_instructions_sha256 = id("other");
    },
  ],
  "another tool list": [
    "tool_schema_sha256_mismatch",
    ({ observation }) => {
      observation.sessions[0].tool_schema_sha256 = id("other");
    },
  ],
  "text added to the prompt": [
    "changed_instructions",
    ({ observation }) => {
      observation.sessions[0].instructions_sha256 = id("other");
    },
  ],
  "a provider that had to use a tool": [
    "forced_tool_choice",
    ({ observation }) => {
      observation.sessions[0].tool_choice = "required";
    },
  ],
  "a tool that nobody selected": [
    "tool_not_selected",
    ({ observation }) => {
      observation.events = observation.events
        .filter(({ event_type }) => event_type !== "arguments_complete")
        .map((record, at) => ({ ...record, sequence: at + 1 }));
    },
  ],
  "a tool name that was rewritten": [
    "renamed_tool",
    ({ exchanges }) => {
      exchanges[0].name = "get_booking";
    },
  ],
  "a tool that can write": [
    "not_a_read_only_tool",
    (facts) => {
      facts.isReadOnly = () => false;
    },
  ],
  "another tool call": [
    "unmatched_api_request",
    ({ exchanges }) => {
      exchanges[0].context.providerCallId = "1:call-2";
    },
  ],
  "an API request that nobody proposed": [
    "unmatched_api_request",
    ({ exchanges }) => exchanges.push(structuredClone(exchanges[0])),
  ],
  "an API request beside the model's calls": [
    "unmatched_api_request",
    ({ exchanges }) => {
      const other = structuredClone(exchanges[0]);
      other.context.providerCallId = "1:call-2";
      exchanges.push(other);
    },
  ],
  "no API request": [
    "unmatched_api_request",
    ({ exchanges }) => exchanges.pop(),
  ],
  "the voice session of another call": [
    "foreign_voice_session",
    (facts) => {
      facts.voiceSessionId = "another-session";
    },
  ],
  "a request to the API session of another call": [
    "foreign_voice_session",
    ({ exchanges }) => {
      exchanges[0].session_id = "another-session";
    },
  ],
  "a request context of another call": [
    "foreign_voice_session",
    ({ exchanges }) => {
      exchanges[0].context.voiceSessionId = "another-session";
    },
  ],
  "a request of a later connection": [
    "foreign_native_generation",
    ({ exchanges }) => {
      exchanges[0].context.providerConnectionGeneration = 2;
    },
  ],
  "a request that names no connection": [
    "foreign_native_generation",
    ({ exchanges }) => {
      delete exchanges[0].context.providerConnectionGeneration;
    },
  ],
  "a request that was executed for another call": [
    "foreign_execution",
    (facts) => {
      facts.exchanges[0].context.executionRef = "exec_other";
      answered({ correlation_ref: "exec_other" })(facts);
    },
  ],
  "the result of another tool": [
    "foreign_tool_result",
    answered({ tool: "get_booking" }),
  ],
  "the result of another execution": [
    "foreign_tool_result",
    answered({ correlation_ref: "exec_other" }),
  ],
  "a result without its tool": [
    "foreign_tool_result",
    answered({ tool: undefined }),
  ],
  "a result without its execution": [
    "foreign_tool_result",
    answered({ correlation_ref: undefined }),
  ],
  "no result on the connection": [
    "unmatched_tool_result",
    ({ observation }) => {
      observation.events = observation.events
        .filter(({ event_type }) => event_type !== "tool_result_sent")
        .map((record, at) => ({ ...record, sequence: at + 1 }));
    },
  ],
  "a result beside the model's calls": [
    "unmatched_tool_result",
    ({ observation }) => {
      const { events } = observation;
      const at = events.findIndex(
        ({ event_type }) => event_type === "tool_result_sent",
      );
      const other = { ...events[at], call_id_sha256: id("other") };
      events.splice(at + 1, 0, other);
      events.forEach((record, index) => (record.sequence = index + 1));
    },
  ],
  "a result for another call": [
    "unmatched_tool_result",
    (facts) => {
      event(facts, "tool_result_sent").call_id_sha256 = id("other");
    },
  ],
  "another output than the API's": [
    "changed_tool_result",
    ({ exchanges }) => {
      exchanges[0].data.data.zulu = "另一個答案";
    },
  ],
  "an output without a digest": [
    "changed_tool_result",
    (facts) => {
      delete event(facts, "tool_result_sent").output_sha256;
    },
  ],
};
for (const [name, [code, change]] of Object.entries(refusals)) {
  test(`${name} is refused as ${code}`, () => {
    for (const provider of providers) {
      const facts = factsOf(provider);
      change(facts);
      assert.throws(() => judgeTools(facts), { code }, provider);
    }
  });
}

test("an answer that the API refused is not a successful tool", () => {
  for (const provider of providers) {
    const facts = factsOf(provider);
    answered({ outcome: "unavailable" })(facts);
    assert.throws(() => judgeTools(facts), { code: "tool_not_ok" });
  }
});

/** Only OpenAI has response IDs and can change what one response has loaded. */
const openAiRefusals = {
  "another provider turn": [
    "foreign_provider_turn",
    ({ exchanges }) => {
      exchanges[0].context.providerResponseId = "resp-2";
    },
  ],
  "a result bound to another turn": [
    "unbound_tool_result",
    (facts) => {
      event(facts, "tool_result_sent").provider_turn_sha256 = id("other");
    },
  ],
  "a result that the model did not continue from": [
    "result_not_continued",
    ({ observation }) => {
      const at = observation.events.findIndex(
        ({ event_type }) => event_type === "tool_result_sent",
      );
      observation.events.length = at + 1;
    },
  ],
  "a response that had to use a tool": [
    "forced_tool_choice",
    (facts) => {
      event(facts, "response_create").tool_choice = "named";
    },
  ],
  "a response with its own prompt": [
    "changed_instructions",
    (facts) => {
      event(facts, "response_create").instructions_sha256 = id("other");
    },
  ],
  "a response with its own tools": [
    "changed_tools",
    (facts) => {
      event(facts, "response_create").tool_schema_sha256 = id("other");
    },
  ],
};
for (const [name, [code, change]] of Object.entries(openAiRefusals)) {
  test(`${name} is refused as ${code}`, () => {
    const facts = factsOf("openai_realtime");
    change(facts);
    assert.throws(() => judgeTools(facts), { code });
  });
}

/** Gemini's call ID in the API request carries the connection's number too. */
for (const [name, generation, providerCallId] of [
  ["another number before the call ID", 1, "2:call-1"],
  ["both numbers of a later connection", 2, "2:call-1"],
  ["a number that is written differently", 1, "01:call-1"],
]) {
  test(`gemini_live: ${name} is refused as foreign_native_generation`, () => {
    const facts = factsOf("gemini_live");
    const [{ context }] = facts.exchanges;
    context.providerConnectionGeneration = generation;
    context.providerCallId = providerCallId;
    context.executionRef = `exec_${providerCallId}`;
    answered({ correlation_ref: context.executionRef })(facts);
    assert.throws(() => judgeTools(facts), {
      code: "foreign_native_generation",
    });
  });
}

test("the real Worker code sends on a mismatched API answer with an equal digest, and the judge refuses it", async () => {
  await Promise.all(
    [
      ["openai", { tool: "get_booking" }],
      ["openai", { correlation_ref: "exec_call-2" }],
      ["gemini", { tool: "get_booking" }],
      ["gemini", { correlation_ref: "exec_1:call-2" }],
    ].map(async ([name, answer]) => {
      const facts = {
        ...factsOf(name === "openai" ? "openai_realtime" : "gemini_live"),
        ...(await record(name, { answer })),
      };
      const [{ data }] = facts.exchanges;
      assert.equal(
        event(facts, "tool_result_sent").output_sha256,
        digest(JSON.stringify(data)),
      );
      assert.throws(() => judgeTools(facts), { code: "foreign_tool_result" });
    }),
  );
});

test("the same call ID twice is ambiguous, and an update without content is not a session", () => {
  const facts = factsOf("openai_realtime");
  const { events, sessions } = facts.observation;
  const at = events.findIndex(
    ({ event_type }) => event_type === "arguments_complete",
  );
  events.splice(at, 0, structuredClone(events[at]));
  events.forEach((record, index) => (record.sequence = index + 1));
  assert.throws(() => judgeTools(facts), { code: "duplicate_tool_call" });

  const partial = factsOf("openai_realtime");
  const { provider, connection_sha256, after_sequence, at_ms } = sessions[0];
  const update = {
    provider,
    connection_sha256,
    after_sequence,
    at_ms,
    tool_choice: "unset",
  };
  // Together with the full acknowledgement it changes nothing.
  partial.observation.sessions.push(update);
  assert.equal(judgeTools(partial).tools.length, 1);
  partial.observation.sessions = [update];
  assert.throws(() => judgeTools(partial), {
    code: "session_not_acknowledged",
  });
});

test("a socket on another address is refused even if it speaks the protocol", async () => {
  const { observation } = await record("openai", {
    env: { SCRIPT_URL: "ws://127.0.0.1:18094/v1/realtime" },
  });
  assert.equal(observation.sessions[0].endpoint_host, "127.0.0.1:18094");
  assert.throws(
    () => judgeConnection(observation, approvedScope("openai_realtime"), build),
    { code: "endpoint_host_mismatch" },
  );
});

// ---------------------------------------------------------------------------
// The connection between the Worker and the harness
// ---------------------------------------------------------------------------

const hello = (key, n = 1) =>
  JSON.stringify({ n, type: "hello", key, worker: { entry: "synthetic" } });
async function speak(port, ...lines) {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  await once(socket, "connect");
  socket.write(lines.map((line) => `${line}\n`).join(""));
  return socket;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const eventLine = (n) =>
  JSON.stringify({ n, type: "event", at_ms: 1, event: { sequence: 1 } });

for (const [name, code, talk] of [
  ["the key of another run", "foreign_worker", [hello("other")]],
  ["a record before the key", "foreign_worker", [eventLine(1)]],
  ["a missing record", "missing_record", [hello("key"), eventLine(3)]],
  ["a repeated record", "missing_record", [hello("key"), hello("key")]],
  ["a broken record", "malformed_record", [hello("key"), "{"]],
  [
    "an unknown record",
    "malformed_record",
    [hello("key"), JSON.stringify({ n: 2, type: "tool_call" })],
  ],
]) {
  test(`${name} on the observer port is a lasting ${code}`, async () => {
    const listener = await listenNativeWorker({ key: "key", port: 0 });
    const socket = await speak(listener.port, ...talk);
    await settle();
    assert.equal(listener.observation.failures[0], code);
    assert.equal(
      workerIdentityProblem(listener.observation, {
        observerUrl: NATIVE_OBSERVER_URL,
      }),
      code,
    );
    socket.destroy();
    await listener.close();
  });
}

test("a second Worker and a lost one are lasting failures, an ordinary close is none", async () => {
  const listener = await listenNativeWorker({ key: "key", port: 0 });
  const first = await speak(listener.port, hello("key"), eventLine(2));
  await settle();
  assert.deepEqual(listener.observation.failures, []);
  assert.equal(listener.observation.events.length, 1);
  await speak(listener.port, hello("key"));
  await settle();
  assert.deepEqual(listener.observation.failures, ["second_worker"]);
  first.destroy();
  await settle();
  assert.deepEqual(listener.observation.failures, [
    "second_worker",
    "worker_lost",
  ]);
  await listener.close();

  const ordinary = await listenNativeWorker({ key: "key", port: 0 });
  await speak(ordinary.port, hello("key"));
  await settle();
  await ordinary.close();
  await settle(); // The Worker's socket reports its end after the server's.
  assert.deepEqual(ordinary.observation.failures, []);
});

// ---------------------------------------------------------------------------
// The production main() behind the real stage
// ---------------------------------------------------------------------------

/** The stage of an approved run. Its Worker is the transpiled production one. */
async function mainStage({ start = spawnNativeWorker } = {}) {
  const ari = await startAriLoopbackServer({
    ariUsername: "media-spike",
    ariPassword: "synthetic-ari-password",
    stasisAppName: "media-spike",
    carrierEndpointName: "spike-endpoint",
    dnis: "0900000000",
  });
  const port = await freePort();
  const now = Date.now();
  const scope = approvedScope("openai_realtime");
  const run = {
    scope,
    cases: ["VA-R03"],
    projectIdHash: id("project"),
    runnerIdHash: id("runner"),
    runtimePrincipalHash: id("principal"),
    dataScope: "isolated_synthetic",
    validFrom: new Date(now - 60_000).toISOString(),
    validUntil: new Date(now + 600_000).toISOString(),
  };
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("approver"),
    run,
  };
  const executionAuthorization = artifactRef(manifestSha256(receipt));
  let child;
  let status = {};
  const stage = createNativeWorkerStageFactory({
    stasisApp: "media-spike",
    ariUsername: "media-spike",
    secrets: () => ({
      ariPassword: "synthetic-ari-password",
      internalKey: "synthetic-internal-key",
    }),
    env: {
      NODE_ENV: "test",
      VOICE_MEDIA_PORT: String(port),
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
      VOICE_NATIVE_PROVIDER: "openai_realtime",
      VOICE_NATIVE_REALTIME_API_KEY: "synthetic-no-provider",
      VOICE_PBX_CARRIER_ENDPOINT_NAME: "spike-endpoint",
      VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
    },
    approval: {
      request: { run, output: [] },
      controller: {
        now: new Date(now).toISOString(),
        receipt,
        executionAuthorization,
      },
    },
    readWorkerProgram: async () => ({
      candidateSha,
      workerImageDigest: scope.workerImageDigest,
      ...readProgram(approvedBuild),
    }),
    // The table of these refusals is in native-worker-stage.test.mjs.
    checkWorkerProfileConsistency: () => ({
      reason: "region_unconfirmed",
      fields: { region: { status: "unconfirmed" } },
      routeEnabled: true,
      hostedTransportConfigured: true,
    }),
    readPlatformRegion: async () => "us-central1",
    readAsteriskInfo: async () => ({
      system: { version: PINS.asteriskVersion, entity_id: ENTITY_ID },
    }),
    startWorker: (request) =>
      (child = start({
        ...request,
        entry: production,
        cwd: scratch,
        stdio: ["ignore", "ignore", "ignore"],
      })),
    async probeReady({ stasisApp }) {
      status = await readStatus(port);
      return {
        ariSubscribed: status.pbx?.ariConnected === true,
        stasisApplication: stasisApp,
      };
    },
    observeResources: async () => ({}),
    observerPort: 0,
    // On a busy host the real main() can need more than 20 s to be ready.
    timeoutMs: 60_000,
  })({
    runId,
    candidateSha,
    profile: LIVE,
    approvedScope: {
      ...scope,
      executionAuthorization,
      budgetReservation: artifactRef(id("reservation")),
    },
  });
  const ctx = {
    cancelled: () => false,
    resources: new Map([
      ["api_db", { api: { baseUrl: "http://127.0.0.1:9/api" } }],
      [
        "asterisk",
        {
          build: { asteriskVersion: PINS.asteriskVersion },
          ari: { httpBaseUrl: ari.httpBaseUrl, wsBaseUrl: ari.wsBaseUrl },
        },
      ],
    ]),
  };
  return { stage, ctx, ari, child: () => child, status: () => status };
}
async function readStatus(port) {
  const { get } = await import("node:http");
  const request = get(`http://127.0.0.1:${port}/status`);
  const [response] = await once(request, "response");
  let body = "";
  for await (const chunk of response) body += chunk;
  return JSON.parse(body);
}

/** If the stage accepts after all, this fails and still leaves nothing open. */
const refuses = (stage, ctx, expected) =>
  assert.rejects(async () => {
    const resource = await stage.acquireResource(ctx);
    await stage.releaseResource(resource, {});
  }, expected);

test("the real main() starts under the observer, subscribes to ARI and drains on release", async () => {
  const { stage, ctx, ari, child, status } = await mainStage();
  let resource;
  try {
    resource = await stage.acquireResource(ctx);
    const { worker, events, sessions, failures } = resource.native.observation;
    assert.deepEqual(worker, {
      exec_argv: ["--import", NATIVE_OBSERVER_URL],
      entry: production,
      // As in the approved build, which nothing has started.
      entry_sha256: digest(readFileSync(approvedBuild)),
      program_sha256: readProgram(approvedBuild).programSha256,
      observer_sha256: observerSha256(),
      redirects: [],
    });
    assert.equal(status().pbx.ariConnected, true);
    // Without a call it opens no connection to a provider.
    assert.deepEqual([events, sessions, failures], [[], [], []]);
    await stage.releaseResource(resource, {});
    assert.equal(child().exitCode, 0);
  } finally {
    if (resource) await stage.releaseResource(resource, {});
    child()?.kill("SIGKILL");
    await ari.close();
  }
});

test("a main() that is started with an injected transport is refused", async () => {
  // What isolated-wiring.mjs does for the deterministic run.
  const { stage, ctx, ari, child } = await mainStage({
    start: ({ nodeArgs, entry, cwd, env, stdio }) =>
      spawn(
        process.execPath,
        [
          ...nodeArgs,
          "--eval",
          `require(${JSON.stringify(entry)}).main({ nativeVoiceTransportFactory: () => {} })`,
          entry,
        ],
        { cwd, env, stdio },
      ),
  });
  try {
    await refuses(stage, ctx, {
      code: "native_worker_refused",
      reason: "injected_worker_command",
    });
    assert.notEqual(child().exitCode ?? child().signalCode, null);
  } finally {
    child()?.kill("SIGKILL");
    await ari.close();
  }
});

/** Another build under the same name. `change` makes it hand over a double. */
function doubleBuild(name, change) {
  const entry = join(scratch, name, "dist/server.js");
  cpSync(dirname(production), dirname(entry), { recursive: true });
  symlinkSync(
    join(workerRoot, "node_modules"),
    join(scratch, name, "node_modules"),
  );
  change(entry);
  return entry;
}
const injected = {
  "a wrapper of the same name that injects a transport into main()": [
    "unknown_worker_entry",
    (entry) =>
      writeFileSync(
        entry,
        `require(${JSON.stringify(production)}).main({
           nativeVoiceTransportFactory: () => { throw Error("synthetic"); } });`,
      ),
  ],
  "the approved entry beside a module that was replaced": [
    "changed_worker_program",
    (entry) => {
      const module = join(
        dirname(entry),
        "providers/native-voice/hosted-native-websocket.js",
      );
      writeFileSync(
        module,
        `${readFileSync(module, "utf8")}
         exports.createHostedNativeVoiceTransportFactory = () => () => {
           throw Error("synthetic"); };`,
      );
    },
  ],
};
for (const [name, [reason, change]] of Object.entries(injected)) {
  test(`${name} is refused as ${reason} and leaves nothing behind`, async () => {
    const entry = doubleBuild(reason, change);
    let request;
    const { stage, ctx, ari, child, status } = await mainStage({
      start: (given) => spawnNativeWorker((request = { ...given, entry })),
    });
    try {
      await refuses(stage, ctx, {
        code: "native_worker_refused",
        reason,
      });
      // It did run, and only its content gives it away.
      assert.equal(status().pbx.ariConnected, true);
      assert.deepEqual(request.nodeArgs, ["--import", NATIVE_OBSERVER_URL]);
      assert.notEqual(child().exitCode ?? child().signalCode, null);
      const socket = connect(request.env[OBSERVER_ENV.port], "127.0.0.1");
      await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" });
    } finally {
      child()?.kill("SIGKILL");
      await ari.close();
    }
  });
}

test("a program is all of its build, and a link in it is no file of it", () => {
  const same = doubleBuild("same", () => {});
  assert.deepEqual(readProgram(same), readProgram(approvedBuild));
  // The entry counts as the file that Node loads, wherever its link lies.
  mkdirSync(join(scratch, "linked/dist"), { recursive: true });
  const link = join(scratch, "linked/dist/server.js");
  symlinkSync(same, link);
  assert.deepEqual(readProgram(link), readProgram(approvedBuild));

  const { programSha256 } = readProgram(same);
  writeFileSync(join(dirname(same), "extra.js"), "");
  assert.notEqual(readProgram(same).programSha256, programSha256);
  rmSync(join(dirname(same), "extra.js"));
  assert.equal(readProgram(same).programSha256, programSha256);
  // A linked module loads its neighbours from where the link leads.
  const module = "providers/native-voice/hosted-native-websocket.js";
  const inside = join(dirname(same), module);
  rmSync(inside);
  symlinkSync(join(dirname(production), module), inside);
  assert.notEqual(readProgram(same).programSha256, programSha256);
  rmSync(inside);
  cpSync(join(dirname(production), module), inside);
  assert.equal(readProgram(same).programSha256, programSha256);
  rmSync(join(dirname(same), "providers"), { recursive: true });
  symlinkSync(
    join(dirname(production), "providers"),
    join(dirname(same), "providers"),
  );
  assert.notEqual(readProgram(same).programSha256, programSha256);
});

// ---------------------------------------------------------------------------
// The call driver
// ---------------------------------------------------------------------------

const manifestUrl = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.json",
  import.meta.url,
);
const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));
const speech = readFileSync(
  new URL(
    manifest.utterances.find(
      ({ turn_id }) => turn_id === CANARY_QUESTION.turnId,
    ).transcoded.location,
    manifestUrl,
  ),
);
/** The real corpus, checked once. That takes most of the time of a call. */
let checkedCorpus;
const checkCorpus = (...given) => (checkedCorpus ??= validateCorpus(...given));
const SILENCE = Buffer.alloc(160, 0xff);
/** 1 s of speech from the middle of the clip, so that every frame is audible. */
const spokenFrames = Array.from({ length: 50 }, (_, at) =>
  speech.subarray((60 + at) * 160, (61 + at) * 160),
);

function udp([atUs, from, to, payload]) {
  const head = Buffer.alloc(16 + 42);
  const size = 42 + payload.length;
  head.writeUInt32LE(Math.floor(atUs / 1_000_000), 0);
  head.writeUInt32LE(atUs % 1_000_000, 4);
  head.writeUInt32LE(size, 8);
  head.writeUInt32LE(size, 12);
  head.writeUInt16BE(0x0800, 28);
  head[30] = 0x45;
  head[39] = 17;
  head.writeUInt32BE(0x7f000001, 42);
  head.writeUInt32BE(0x7f000001, 46);
  head.writeUInt16BE(from, 50);
  head.writeUInt16BE(to, 52);
  head.writeUInt16BE(8 + payload.length, 54);
  return Buffer.concat([head, payload]);
}
function pcapOf(datagrams) {
  const header = Buffer.alloc(24);
  header.writeUInt32LE(0xa1b2c3d4, 0);
  header.writeUInt32LE(1, 20);
  return Buffer.concat([
    header,
    ...datagrams.toSorted(([a], [b]) => a - b).map(udp),
  ]);
}
function sip(startLine, method, callId, port) {
  const body = port
    ? `v=0\r\nc=IN IP4 127.0.0.1\r\nm=audio ${port} RTP/AVP 0\r\n`
    : "";
  return Buffer.from(
    `${startLine}\r\nCall-ID: ${callId}\r\nCSeq: 1 ${method}\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
  );
}
/** One call: a question of 1 s before the tool call, 1 s of answer after it. */
function capturedCall(
  { askedByMs, answeredFromMs },
  { callId, question = spokenFrames, answer = spokenFrames, lost, late } = {},
) {
  const startUs = Math.floor((askedByMs - 1200) * 1000);
  const [ua, pbx] = [16000, 16010];
  const datagrams = [
    [startUs, 15061, 15060, sip("INVITE sip:a SIP/2.0", "INVITE", callId, ua)],
    [startUs + 100, 15060, 15061, sip("SIP/2.0 200 OK", "INVITE", callId, pbx)],
    [startUs + 200, 15061, 15060, sip("ACK sip:a SIP/2.0", "ACK", callId)],
  ];
  const slots = 120 + Math.ceil((answeredFromMs - askedByMs) / 20);
  const answerSlot = 62 + Math.ceil((answeredFromMs - askedByMs) / 20);
  for (let slot = 0; slot < slots; slot += 1) {
    if (slot === lost) continue;
    const atUs = startUs + 1000 + slot * 20_000;
    for (const [from, to, ssrc, payload] of [
      [ua, pbx, 11, question[slot - 5]],
      [pbx, ua, 22, answer[slot - answerSlot]],
    ])
      datagrams.push([
        atUs,
        from,
        to,
        encodeRtpPacket({
          sequenceNumber: slot,
          timestamp: slot * 160,
          ssrc,
          payload: payload ?? SILENCE,
        }),
      ]);
  }
  const endUs = startUs + 1000 + slots * 20_000;
  datagrams.push(
    [endUs, 15061, 15060, sip("BYE sip:a SIP/2.0", "BYE", callId)],
    [endUs + 100, 15060, 15061, sip("SIP/2.0 200 OK", "BYE", callId)],
  );
  if (late)
    datagrams.push([
      endUs + 40_000,
      pbx,
      ua,
      encodeRtpPacket({
        sequenceNumber: slots,
        timestamp: slots * 160,
        ssrc: 22,
        payload: SILENCE,
      }),
    ]);
  return pcapOf(datagrams);
}

/**
 * The surroundings of one call, in the shapes of isolated-wiring.mjs. The
 * records are those of the real Worker code above, delivered as the call goes.
 */
function callWorld(provider, change = {}) {
  const facts = factsOf(provider);
  const { askedByMs, answeredFromMs } = judgeTools(facts);
  const scope = approvedScope(provider);
  const all = facts.observation;
  const observation = {
    worker: {
      entry_sha256: id("entry"),
      program_sha256: id("program"),
      observer_sha256: id("observer"),
    },
    events: (change.earlier ?? []).map((record) => ({
      provider: all.events[0].provider,
      sequence: 1,
      at_ms: askedByMs - 50_000,
      ...record,
    })),
    sessions: [],
    failures: [],
  };
  // The window that native-worker-stage.mjs has pinned. Its own check is in
  // native-worker-stage.test.mjs.
  const approval = { problem: null };
  // As readSlot() reads a session that has only been asked for information.
  const slot = {
    voice_session_id: VOICE_SESSION,
    handoff_queued: false,
    confirmation_state: "absent",
    active_confirmation_id: null,
    confirmation_id: null,
    order_id: null,
    ...change.slot,
  };
  const confirmations = change.confirmations ?? [];
  const callId = `${runId}@native-readonly`;
  const logs = mkdtempSync(join(scratch, "logs-"));
  const pcap = `${logs}/native-${runId}/call.pcap`;
  const log = [];
  const current = {
    settings: { logs },
    corpus: { manifest },
    events: [],
    observer: { exchanges: [] },
    emptyPbx: async () => true,
  };
  const effects = {
    orders: 0,
    jobs: 0,
    assignments: 0,
    tasks: 0,
    dispatch: 0,
    receipts: 0,
    consumed: 0,
  };
  const system = {
    // The two quiet seconds after the answer pass in 40 ms.
    now: () => performance.now() * 50,
    loadProduct: () => ({
      loadCallModules: () => ({
        buildMainDialogueSystemInstructions: build,
        effects: async () => ({ ...effects }),
        VoiceBookingRepository,
        readSlot: async (_run, _fixture, channel) => {
          assert.equal(channel, "channel");
          return { ...slot };
        },
        ...change.modules?.({ log, effects, observation }),
      }),
    }),
    spawn(file, args) {
      assert.equal(file, "tcpdump");
      assert.equal(args.at(-2), pcap);
      log.push("capture");
      change.capturing?.({ observation, approval });
      const child = Object.assign(new EventEmitter(), {
        pid: 1,
        exitCode: null,
        signalCode: null,
        stderr: new EventEmitter(),
        kill() {
          log.push("capture stopped");
          writeFileSync(
            pcap,
            capturedCall(
              { askedByMs, answeredFromMs },
              { callId, ...change.capture },
            ),
          );
          child.exitCode = 0;
          child.emit("exit", 0, null);
        },
      });
      setImmediate(() => child.stderr.emit("data", "listening on lo"));
      return child;
    },
  };
  const createUaCaller = ({ onFrame, directory }) => {
    assert.equal(directory, dirname(pcap));
    const exited = Promise.withResolvers();
    return {
      dial(id) {
        log.push("dial");
        assert.equal(id, callId);
        writeFileSync(
          pcap,
          capturedCall({ askedByMs, answeredFromMs }, { callId }),
        );
        const at = all.events.findIndex(
          ({ event_type }) => event_type === "arguments_complete",
        );
        observation.events.push(...all.events.splice(0, at));
        observation.sessions.push(...all.sessions);
        onFrame({ type: "answered" });
        const started = (name, channel) => ({
          type: "StasisStart",
          asterisk_id: ENTITY_ID,
          channel: { id: channel, name, protocol_id: callId },
        });
        const entered = (channel) => ({
          type: "ChannelEnteredBridge",
          channel: { id: channel },
          bridge: { id: "bridge" },
        });
        current.events.push(
          started("PJSIP/spike-endpoint-1", "channel"),
          started("WebSocket/media", "media"),
          entered("channel"),
          entered("media"),
        );
      },
      play({ transcoded_sha256: sha256, overlays }) {
        log.push("play");
        assert.deepEqual(overlays, []);
        onFrame({ type: "played", sha256 });
        current.observer.exchanges.push(...facts.exchanges);
        observation.events.push(...all.events.splice(0, all.events.length - 1));
        change.answering?.({
          observation,
          current,
          effects,
          onFrame,
          approval,
          slot,
        });
        setTimeout(() => {
          onFrame({ type: "speech_started" });
          onFrame({ type: "speech_ended" });
        }, 50);
      },
      hangup() {
        log.push("hangup");
        observation.events.push(...all.events.splice(0));
        change.ended?.({
          observation,
          effects,
          approval,
          slot,
          confirmations,
        });
        onFrame({ type: "closed" });
        exited.resolve({ code: change.callerExit ?? 0 });
      },
      exited: exited.promise,
    };
  };
  const ctx = {
    cancelled: () => false,
    resources: new Map([
      [
        "api_db",
        {
          dbRunId: "db-run",
          api: { fixture: { providerAccountId: "spike-endpoint" } },
          database: {
            isEnabled: () => change.database !== false,
            query: async (sql, values) => {
              if (/FROM voice\.confirmation\b/u.test(sql)) {
                assert.deepEqual(values, [VOICE_SESSION]);
                if (!log.includes("hangup"))
                  await change.reading?.({ approval, observation });
                return { rows: confirmations };
              }
              assert.deepEqual(values, [
                VOICE_SESSION,
                "spike-endpoint",
                "channel",
              ]);
              return { rows: [{ leg_id: "leg", ended: true }] };
            },
          },
        },
      ],
      ["asterisk", {}],
      [
        "worker",
        {
          native: {
            runId,
            candidateSha,
            approvedSessions: 1,
            authorizationProblem(input) {
              assert.deepEqual(input, {
                runId,
                candidateSha,
                approvedScope: scope,
              });
              return approval.problem;
            },
            observation,
            ...change.native,
          },
        },
      ],
    ]),
  };
  const receiptPath = `${dirname(pcap)}/native-readonly.json`;
  return {
    log,
    ctx,
    scope,
    approval,
    observation,
    receipt: () => JSON.parse(readFileSync(receiptPath, "utf8")),
    stage: () =>
      createNativeProviderStageFactory({
        open: (input) =>
          openNativeReadonlyCall({
            ...input,
            current,
            system,
            parts: { createUaCaller, validateCorpus: checkCorpus },
          }),
        // The other pinned fields are read by the merged readers. Here they
        // only have to be there.
        observeResources: async (call) => ({
          ...scope,
          promptSha256: undefined,
          toolSchemaSha256: undefined,
          audioProfile: call.audioProfile(),
          ...call.profile(),
        }),
      })({ runId, candidateSha, profile: LIVE, approvedScope: scope }),
  };
}
const smokeStep = (index) => ({ id: SMOKE_STEP_IDS[index], order: index + 1 });
const drive = (call, index = 0, { signal } = new AbortController()) =>
  driveCall({
    step: smokeStep(index),
    resources: new Map([["provider", call]]),
    runId,
    candidateSha,
    signal,
  });

for (const provider of providers) {
  test(`${provider}: the merged pins and driveCall() accept the call, and its receipt claims no case`, async () => {
    const world = callWorld(provider);
    const pinned = createPinnedResourceStage({
      id: "provider",
      ...world.stage(),
      approvedScope: world.scope,
      dueFields: dueFieldsByStage(REQUIRED_STAGE_IDS, FIELD_STAGES).provider,
    });
    const call = await pinned.acquire(world.ctx);
    assert.deepEqual(world.log, ["capture", "dial"]);
    assert.deepEqual(call.profile(), PROFILES[provider]);
    assert.deepEqual(call.contentDigests(), { promptSha256, toolSchemaSha256 });

    assert.deepEqual(await drive(call), { status: "passed" });
    // Nothing but the read-only call is available, whatever the plan asks.
    for (const index of [1, 2, 3])
      assert.deepEqual(await drive(call, index), {
        status: "blocked",
        reason: "live_not_authorized",
      });
    assert.deepEqual(world.log, [
      "capture",
      "dial",
      "play",
      "hangup",
      "capture stopped",
    ]);
    const receipt = world.receipt();
    assert.equal(receipt.selection, "model");
    assert.equal(receipt.caseResult, null);
    assert.equal(receipt.livePasses, 0);
    assert.equal(receipt.candidateSha, candidateSha);
    assert.deepEqual(receipt.sessions, { approved: 1, used: 1 });
    const [{ data }] = factsOf(provider).exchanges;
    assert.equal(receipt.tools[0].output_sha256, digest(JSON.stringify(data)));
    assert.deepEqual(receipt.worker, {
      entrySha256: id("entry"),
      programSha256: id("program"),
      observerSha256: id("observer"),
    });
    assert.ok(receipt.rtp.askedFrames >= 25 && receipt.rtp.answerFrames >= 25);
    assert.ok(Object.values(receipt.effects).every((count) => count === 0));
    const text = JSON.stringify(receipt);
    for (const raw of [VOICE_SESSION, runId, "取消", "call-1"])
      assert.equal(text.includes(raw), false, raw);
    // Releasing again does not hang up twice.
    await call.close();
    assert.equal(world.log.filter((entry) => entry === "hangup").length, 1);
    await assert.rejects(drive(call), { code: "call_already_ended" });
  });
}

const closed = (label) => [
  { connection_sha256: id(label), event_type: "provider_connected" },
  {
    connection_sha256: id(label),
    event_type: "provider_disconnected",
    termination: "close",
    sequence: 2,
  },
];
test("a second connection within the call ends it at once if only one is approved", async () => {
  const world = callWorld("openai_realtime", {
    answering: ({ observation }) => observation.events.push(...closed("more")),
  });
  const call = await world.stage().acquireResource(world.ctx);
  await assert.rejects(drive(call), { code: "no_approved_session" });
  await call.close();
  assert.throws(world.receipt, { code: "ENOENT" });
});

test("two connections at once end the call even if two are approved", async () => {
  const world = callWorld("openai_realtime", {
    native: { approvedSessions: 2 },
    answering: ({ observation }) => observation.events.push(closed("more")[0]),
  });
  const call = await world.stage().acquireResource(world.ctx);
  await assert.rejects(drive(call), { code: "overlapping_connection" });
  await call.close();
  assert.throws(world.receipt, { code: "ENOENT" });
});

test("a connection that an earlier call has closed stays spent", async () => {
  const world = callWorld("openai_realtime", {
    native: { approvedSessions: 2 },
    earlier: closed("earlier"),
  });
  const call = await world.stage().acquireResource(world.ctx);
  assert.deepEqual(await drive(call), { status: "passed" });
  assert.deepEqual(world.receipt().sessions, { approved: 2, used: 2 });
});

/** What has to hold at the last moment before the call costs anything. */
const refusedDials = {
  "one approved connection that an earlier call has used": [
    "no_approved_session",
    { earlier: closed("earlier") },
  ],
  "one approved connection that an earlier call failed to open": [
    "no_approved_session",
    { earlier: closed("earlier").slice(1) },
  ],
  "two approved connections that earlier calls have used": [
    "no_approved_session",
    {
      native: { approvedSessions: 2 },
      earlier: [...closed("first"), ...closed("second")],
    },
  ],
  "an approved connection that is used while the capture starts": [
    "no_approved_session",
    {
      capturing: ({ observation }) =>
        observation.events.push(...closed("late")),
    },
  ],
  // The total alone would leave one for this call.
  "a connection of an earlier call that is still open": [
    "overlapping_connection",
    {
      native: { approvedSessions: 2 },
      earlier: closed("earlier").slice(0, 1),
    },
  ],
  "one closed and one open connection of earlier calls": [
    "overlapping_connection",
    {
      native: { approvedSessions: 3 },
      earlier: [...closed("first"), ...closed("second").slice(0, 1)],
    },
  ],
  "a connection that opens while the capture starts": [
    "overlapping_connection",
    {
      native: { approvedSessions: 2 },
      capturing: ({ observation }) =>
        observation.events.push(closed("late")[0]),
    },
  ],
  "an approval without a number of connections": [
    "no_approved_session",
    { native: { approvedSessions: undefined } },
  ],
  "a window that closes while the capture starts": [
    "outside_authorization_window",
    {
      capturing: ({ approval }) =>
        (approval.problem = "outside_authorization_window"),
    },
  ],
  "a Worker that is lost while the capture starts": [
    "worker_lost",
    {
      capturing: ({ observation }) => observation.failures.push("worker_lost"),
    },
  ],
};
for (const [name, [code, change]] of Object.entries(refusedDials)) {
  test(`${name}: ${code}, and nobody dials`, async () => {
    const world = callWorld("openai_realtime", change);
    await assert.rejects(world.stage().acquireResource(world.ctx), { code });
    // What is known beforehand does not even start a capture.
    assert.deepEqual(
      world.log,
      change.capturing ? ["capture", "capture stopped"] : [],
    );
    assert.throws(world.receipt, { code: "ENOENT" });
  });
}

/** A row of voice.confirmation that asks to cancel a booking. */
const openConfirmation = (state = "awaiting_answer") => ({
  confirmation_id: "7d3c3a52-4f0e-4b0a-9f3a-0c6d5b1c2a11",
  voice_session_id: VOICE_SESSION,
  action: "cancel_booking",
  confirmation_purpose: "cancel_booking",
  confirmation_method: "speech_llm",
  state,
  expires_at: new Date(),
  created_at: new Date(),
});
const openSlot = {
  active_confirmation_id: openConfirmation().confirmation_id,
  confirmation_state: "awaiting_answer",
};
const noSlot = { active_confirmation_id: null, confirmation_state: "absent" };

const failedCalls = {
  "a Worker of another run": [
    "foreign_worker",
    { native: { runId: "another-run" } },
  ],
  "a run without a paid session": [
    "no_approved_session",
    { native: { approvedSessions: 0 } },
  ],
  "an order that appears during the call": [
    "side_effect",
    { ended: ({ effects }) => (effects.orders = 1) },
  ],
  "a confirmation on the session": [
    "side_effect",
    { slot: { confirmation_id: "confirmation" } },
  ],
  "an order of the session": ["side_effect", { slot: { order_id: "order" } }],
  "a handoff of the session": [
    "side_effect",
    { slot: { handoff_queued: true } },
  ],
  // readSlot() joins only a confirmation of a new booking.
  "an open confirmation of a cancellation": [
    "side_effect",
    {
      slot: {
        active_confirmation_id: openConfirmation().confirmation_id,
        confirmation_state: "readback_playing",
      },
      confirmations: [openConfirmation("readback_playing")],
    },
  ],
  "a session that only names a confirmation": [
    "side_effect",
    { slot: { active_confirmation_id: openSlot.active_confirmation_id } },
  ],
  "a session that only waits for an answer": [
    "side_effect",
    { slot: { confirmation_state: "awaiting_answer" } },
  ],
  "a session that has settled a confirmation": [
    "side_effect",
    { slot: { confirmation_state: "invalidated" } },
  ],
  "a session that does not say whether it waits": [
    "side_effect",
    { slot: { confirmation_state: undefined } },
  ],
  "a session that does not say what it waits for": [
    "side_effect",
    { slot: { active_confirmation_id: undefined } },
  ],
  "a confirmation record that the session does not name": [
    "side_effect",
    { confirmations: [openConfirmation("accepted")] },
  ],
  "a session whose confirmation records cannot be read": [
    "side_effect",
    { database: false },
  ],
  "a confirmation that is gone after the hangup": [
    "side_effect",
    {
      answering: ({ slot }) => Object.assign(slot, openSlot),
      ended: ({ slot }) => Object.assign(slot, noSlot),
    },
  ],
  "a confirmation that opens with the hangup": [
    "side_effect",
    { ended: ({ slot }) => Object.assign(slot, openSlot) },
  ],
  "a confirmation record that appears with the hangup": [
    "side_effect",
    { ended: ({ confirmations }) => confirmations.push(openConfirmation()) },
  ],
  "a window that closes during the call": [
    "outside_authorization_window",
    {
      answering: ({ approval }) =>
        (approval.problem = "outside_authorization_window"),
    },
  ],
  "a request of another connection of the Worker": [
    "foreign_native_generation",
    {
      answering: ({ current }) => {
        current.observer.exchanges[0].context.providerCallId = "2:call-1";
      },
    },
    "gemini_live",
  ],
  // Without waiting for an answer that cannot be observed any more.
  "a Worker that is lost before its result": [
    "worker_lost",
    {
      answering: ({ observation: { events, failures } }) => {
        events.length = events.findIndex(
          ({ event_type }) => event_type === "tool_result_sent",
        );
        failures.push("worker_lost");
      },
    },
  ],
  "a silent caller": ["no_question_audio", { capture: { question: [] } }],
  "an answer that nobody hears": [
    "no_answer_audio",
    { capture: { answer: [] } },
  ],
  "lost RTP": ["lost_rtp", { capture: { lost: 30 } }],
  "RTP after the hangup": ["rtp_after_hangup", { capture: { late: true } }],
  "the capture of another call": [
    "foreign_sip_call",
    { capture: { callId: "another-call" } },
  ],
  "a caller that crashed": ["caller_failed", { callerExit: 1 }],
  "an observer that is lost during the call": [
    "worker_lost",
    {
      answering: ({ observation }) => observation.failures.push("worker_lost"),
    },
  ],
  "PBX events that are lost during the call": [
    "pbx_events_lost",
    { answering: ({ current }) => (current.gap = true) },
  ],
  "a call that drops": [
    "call_dropped",
    { answering: ({ onFrame }) => onFrame({ type: "closed" }) },
  ],
  "a provider that breaks the connection": [
    "native_connection_broken",
    {
      ended: ({ observation }) => {
        observation.events.at(-1).termination = "error";
      },
    },
  ],
  "another output than the API's": [
    "changed_tool_result",
    {
      answering: ({ current }) => {
        current.observer.exchanges[0].data.outcome = "changed";
      },
    },
  ],
};
for (const [name, [code, change, provider]] of Object.entries(failedCalls)) {
  test(`${name} fails the step as ${code} and leaves no receipt`, async () => {
    const world = callWorld(provider ?? "openai_realtime", change);
    let call;
    await assert.rejects(
      async () => {
        call = await world.stage().acquireResource(world.ctx);
        return drive(call);
      },
      { code },
    );
    // The release that follows a failed step. It needs no approval.
    await call?.close().catch(() => {});
    assert.equal(world.log.includes("dial"), world.log.includes("hangup"));
    assert.throws(world.receipt, { code: "ENOENT" });
  });
}

const expire = ({ approval }) =>
  (approval.problem = "outside_authorization_window");

test("a window that closes after the setup plays no question", async () => {
  const world = callWorld("openai_realtime");
  const call = await world.stage().acquireResource(world.ctx);
  expire(world);
  await assert.rejects(drive(call), { code: "outside_authorization_window" });
  await call.close();
  assert.deepEqual(world.log, ["capture", "dial", "hangup", "capture stopped"]);
  assert.throws(world.receipt, { code: "ENOENT" });
});

for (const [name, code, change] of [
  ["window that closes", "outside_authorization_window", expire],
  [
    "Worker that is lost",
    "worker_lost",
    ({ observation }) => observation.failures.push("worker_lost"),
  ],
]) {
  test(`a ${name} ends the call although nobody drives it`, async () => {
    const world = callWorld("openai_realtime");
    const call = await world.stage().acquireResource(world.ctx);
    change(world);
    for (let i = 0; i < 40 && !world.log.includes("hangup"); i += 1)
      await settle();
    assert.deepEqual(world.log.slice(0, 3), ["capture", "dial", "hangup"]);
    await assert.rejects(drive(call), { code });
    await call.close();
    assert.equal(world.log.includes("play"), false);
  });

  // The read is the last one before the hangup.
  test(`a ${name} during the last read before the hangup leaves no receipt`, async () => {
    const world = callWorld("openai_realtime", { reading: change });
    const call = await world.stage().acquireResource(world.ctx);
    await assert.rejects(drive(call), { code });
    await call.close();
    assert.equal(world.log.filter((entry) => entry === "hangup").length, 1);
    assert.throws(world.receipt, { code: "ENOENT" });
  });

  test(`a ${name} does not wait for a read that never ends`, async () => {
    const world = callWorld("openai_realtime", {
      reading(given) {
        change(given);
        return new Promise(() => {});
      },
    });
    const call = await world.stage().acquireResource(world.ctx);
    const late = new Promise((resolve) => setTimeout(resolve, 5000, "late"));
    const outcome = await Promise.race([
      drive(call).catch((e) => e.code),
      late,
    ]);
    assert.equal(outcome, code);
    // Before the harness releases anything.
    assert.equal(world.log.includes("hangup"), true);
    await call.close();
    assert.throws(world.receipt, { code: "ENOENT" });
  });
}

test("a call that is released during its last read is no success", async () => {
  let call;
  const world = callWorld("openai_realtime", { reading: () => call.close() });
  call = await world.stage().acquireResource(world.ctx);
  await assert.rejects(drive(call), { code: "call_already_ended" });
  assert.throws(world.receipt, { code: "ENOENT" });
});

/** The counts are the last read. `lost` happens before they are answered. */
const atLastRead = (lost) => ({
  modules: ({ log, effects, observation }) => ({
    effects: async () => {
      if (log.includes("hangup")) await lost({ observation });
      return { ...effects };
    },
  }),
});
for (const [name, code, lost] of [
  [
    "a Worker that is lost",
    "worker_lost",
    ({ observation }) => observation.failures.push("worker_lost"),
  ],
  [
    "another connection of the Worker",
    "second_native_connection",
    ({ observation }) =>
      observation.events.push(
        ...closed("more").map((record) => ({ provider: "openai", ...record })),
      ),
  ],
  [
    "another event of the connection",
    "native_connection_broken",
    ({ observation: { events } }) =>
      events.push({
        ...events.at(-1),
        sequence: events.at(-1).sequence + 1,
        event_type: "response_created",
      }),
  ],
]) {
  test(`${name} during the last read leaves no receipt`, async () => {
    const world = callWorld("openai_realtime", {
      native: { approvedSessions: 2 },
      ...atLastRead(lost),
    });
    const call = await world.stage().acquireResource(world.ctx);
    await assert.rejects(drive(call), { code });
    await call.close();
    assert.throws(world.receipt, { code: "ENOENT" });
  });
}

test("a real observer connection that ends during the last read leaves no receipt", async () => {
  const listener = await listenNativeWorker({ key: "key", port: 0 });
  const socket = await speak(listener.port, hello("key"));
  try {
    const { failures } = listener.observation;
    const world = callWorld(
      "openai_realtime",
      atLastRead(async () => {
        assert.deepEqual(failures, []);
        socket.end();
        for (let i = 0; i < 40 && failures.length === 0; i += 1) await settle();
      }),
    );
    world.observation.failures = failures;
    const call = await world.stage().acquireResource(world.ctx);
    await assert.rejects(drive(call), { code: "worker_lost" });
    await call.close();
    assert.throws(world.receipt, { code: "ENOENT" });
  } finally {
    socket.destroy();
    await listener.close();
  }
});

test("a run that is stopped during the last read leaves no receipt", async () => {
  for (const stop of ["signal", "context"]) {
    const controller = new AbortController();
    let cancelled = false;
    const world = callWorld(
      "openai_realtime",
      atLastRead(() => {
        if (stop === "signal") controller.abort();
        else cancelled = true;
      }),
    );
    world.ctx.cancelled = () => cancelled;
    const call = await world.stage().acquireResource(world.ctx);
    await assert.rejects(
      drive(call, 0, controller),
      stop === "signal" ? { name: "AbortError" } : { code: "cancelled" },
    );
    await call.close();
    assert.throws(world.receipt, { code: "ENOENT" });
  }
});

test("a window that closes once the caller has hung up does not undo the call", async () => {
  const world = callWorld("openai_realtime", {
    ended: ({ approval }) =>
      (approval.problem = "outside_authorization_window"),
  });
  const call = await world.stage().acquireResource(world.ctx);
  assert.deepEqual(await drive(call), { status: "passed" });
});

test("the provider stage refuses a deterministic scope and an unchecked Worker", async () => {
  const world = callWorld("openai_realtime");
  assert.throws(
    () =>
      createNativeProviderStageFactory({})({
        runId,
        candidateSha,
        profile: LIVE,
        approvedScope: { ...world.scope, provider: "deterministic" },
      }),
    { code: "not_a_native_provider" },
  );
  const offline = "media_only_deterministic";
  for (const [profile, approvedProfile] of [
    [offline, LIVE],
    [LIVE, offline],
    [offline, offline],
    [undefined, LIVE],
  ])
    assert.throws(
      () =>
        createNativeProviderStageFactory({})({
          runId,
          candidateSha,
          profile,
          approvedScope: { ...world.scope, profile: approvedProfile },
        }),
      { code: "invalid_profile" },
    );
  const stage = world.stage();
  // The resource of worker-stage.mjs alone says nothing about an approval.
  world.ctx.resources.set("worker", { pid: 1 });
  await assert.rejects(stage.acquireResource(world.ctx), {
    code: "worker_not_approved",
  });
  world.ctx.resources.delete("worker");
  await assert.rejects(stage.acquireResource(world.ctx), {
    code: "missing_dependency",
  });
  assert.deepEqual(world.log, []);
});

test("an effect that cannot be counted is not zero", () => {
  assert.throws(() => judgeEffects({}), { code: "side_effect" });
  assert.throws(
    () =>
      judgeMedia({
        call: { callId: "a", afterBye: 0, packets: [] },
        tracks: { callId: "a", hangupCause: 34 },
        callId: "a",
      }),
    { code: "abnormal_hangup" },
  );
});
