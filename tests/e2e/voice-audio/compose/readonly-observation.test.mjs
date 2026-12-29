import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { tone } from "../asterisk/isolated/provider-double.mjs";
import { digestBytes } from "../evidence/format.mjs";
import { observeBookingApi } from "./drive-call.mjs";
import { isolatedSystem } from "./isolated-wiring.mjs";
import { listenProvider } from "./provider-stage.mjs";
import {
  createReadonlyTools,
  readonlyReceipt,
} from "./readonly-observation.mjs";

const candidateSha = "a".repeat(40);
const name = "search_service_knowledge";
const channel = "private-channel";
const session = "private-session";
const requestId = "private-request";
const clock = () => Math.floor(performance.now());
let modules;

// Drive the Worker's end of the actual local socket and stand in for the
// upstream HTTP service. The projection, peer, API observer and join run intact.
async function sample({ status = 201, attempts = 1, mutate = () => {} } = {}) {
  modules ??= isolatedSystem.loadProduct().loadCallModules();
  const result = {
    tool: name,
    outcome: "ok",
    correlation_ref: "private-execution",
    data: {
      status: "no_answer",
      evidence: [],
      correlation_id: "private-result",
    },
  };
  const upstream = createServer((req, res) => {
    req.resume();
    const admission = req.url.endsWith("/pbx/admissions");
    res.writeHead(admission ? 201 : status, {
      "content-type": "application/json",
      "x-drts-candidate-sha": candidateSha,
    });
    res.end(
      JSON.stringify({
        data: admission ? { session_id: session } : result,
        meta: { request_id: requestId },
      }),
    );
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  let observer, peer, client;
  try {
    observer = await observeBookingApi({
      baseUrl: "http://127.0.0.1:" + upstream.address().port + "/api",
      candidateSha,
      port: 0,
    });
    const post = async (path, body) => {
      const response = await fetch(
        "http://127.0.0.1:" + observer.port + "/api/callcenter/voice/" + path,
        {
          method: "POST",
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        },
      );
      return (await response.json()).data;
    };
    await post("pbx/admissions", { providerCallId: channel });
    peer = await listenProvider({
      listenPort: 0,
      key: "local",
      profile: modules.resolveWorkerProfile({
        NODE_ENV: "test",
        VOICE_NATIVE_ROUTE_ENABLED: "true",
        VOICE_NATIVE_PROVIDER: "openai_realtime",
        VOICE_NATIVE_REALTIME_API_KEY: "synthetic",
      }),
      tools: createReadonlyTools(modules, clock),
      formatTime: modules.formatTaipeiCurrentTimeContext,
    });
    client = createConnection(peer.port, "127.0.0.1");
    client.setTimeout(5000, () => client.destroy());
    const lines = createInterface({ input: client })[Symbol.asyncIterator]();
    const send = (frame) => client.write(JSON.stringify(frame) + "\n");
    const read = async () => JSON.parse((await lines.next()).value);
    send({ key: "local", model: "gpt-realtime" });
    assert.equal((await lines.next()).value, "open");
    assert.equal((await read()).type, "session.created");
    const side = { format: { type: "audio/pcmu" } };
    send({
      type: "session.update",
      session: {
        type: "realtime",
        audio: { input: side, output: side },
        instructions: modules.buildMainDialogueSystemInstructions(),
        tools: [
          {
            type: "function",
            name,
            description: "private-definition",
            parameters: { type: "object" },
          },
        ],
      },
    });
    assert.equal((await read()).type, "session.updated");
    peer.activate();
    send({
      type: "input_audio_buffer.append",
      audio: Buffer.concat([
        tone(450, 8),
        Buffer.alloc(160 * 16, 255),
      ]).toString("base64"),
    });
    let call;
    do {
      call = await read();
    } while (call.type !== "response.function_call_arguments.done");
    assert.equal(call.name, name);
    const request = {
      toolCall: { name: call.name, args: JSON.parse(call.arguments) },
      trustedContext: {
        voiceSessionId: session,
        providerConnectionGeneration: 1,
        providerCallId: call.call_id,
        providerResponseId: call.response_id,
        executionRef: result.correlation_ref,
      },
    };
    const wire = { call_id: call.call_id, output: structuredClone(result) };
    mutate({ request, result, wire });
    for (let i = 0; i < attempts; i++)
      await post("sessions/" + session + "/tool-executions", request);
    send({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: wire.call_id,
        output: JSON.stringify(wire.output),
      },
    });
    send({ type: "response.create" });
    while ((await read()).type !== "response.output_audio.done") {
      /* drain */
    }
    const closed = once(peer.state.socket, "close");
    client.end();
    await closed;
    return {
      state: peer.state,
      api: await observer.readonly(),
      candidateSha,
      session,
      channel,
    };
  } finally {
    client?.destroy();
    await peer?.close();
    await observer?.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
}

test("one acknowledged deterministic tool pair matches the formal admission, execution and complete output", async () => {
  const input = await sample();
  const proof = readonlyReceipt(input);
  assert.equal(proof.selection, "deterministic_peer_rewrite");
  assert.equal(proof.from, "request_handoff");
  assert.equal(proof.to, name);
  assert.equal(proof.modelSelected, false);
  assert.equal(proof.api.source, "formal_api");
  assert.equal(proof.api.executedTool, name);
  assert.equal(proof.api.requestIdHash, digestBytes(requestId));
  assert.equal(proof.api.sessionHash, digestBytes(session));
  assert.equal(proof.admission.channelHash, digestBytes(channel));
  assert.equal(proof.api.sessionHash, proof.admission.sessionHash);
  assert.equal(proof.connectionHash, input.state.tools.events[0].sessionIdHash);
  assert.equal(proof.api.toolCallIdHash, proof.toolCallIdHash);
  assert.equal(
    proof.outputHash,
    digestBytes(JSON.stringify(input.api.exchanges[0].data)),
  );
  assert.equal(proof.api.resultHash, proof.outputHash);
  assert.doesNotMatch(
    JSON.stringify(proof),
    /private-|如何查詢|call_1_|resp_1_|instructions|arguments/u,
  );
});

for (const [label, options, code = "readonly_api_mismatch"] of [
  ["peer-only success", { attempts: 0 }],
  ["duplicate API execution", { attempts: 2 }],
  ["failed HTTP status despite ok payload", { status: 403 }],
  [
    "another trusted session",
    {
      mutate: ({ request }) =>
        (request.trustedContext.voiceSessionId = "another"),
    },
  ],
  [
    "wrong trusted call ID",
    {
      mutate: ({ request }) =>
        (request.trustedContext.providerCallId = "another"),
    },
  ],
  [
    "wrong trusted response ID",
    {
      mutate: ({ request }) =>
        (request.trustedContext.providerResponseId = "another"),
    },
  ],
  [
    "different generation",
    {
      mutate: ({ request }) =>
        request.trustedContext.providerConnectionGeneration++,
    },
  ],
  [
    "different requested tool",
    { mutate: ({ request }) => (request.toolCall.name = "resolve_location") },
  ],
  [
    "different query",
    { mutate: ({ request }) => (request.toolCall.args.query = "another") },
  ],
  [
    "different executed tool despite ok",
    { mutate: ({ result }) => (result.tool = "resolve_location") },
  ],
  [
    "unsuccessful execution",
    { mutate: ({ result }) => (result.outcome = "unavailable") },
  ],
  ["empty knowledge payload", { mutate: ({ result }) => (result.data = {}) }],
  ["missing execution result", { mutate: ({ result }) => delete result.data }],
  [
    "unrelated execution reference",
    { mutate: ({ result }) => (result.correlation_ref = "another") },
  ],
  [
    "wrong output call ID",
    { mutate: ({ wire }) => (wire.call_id = "another") },
    "readonly_socket_mismatch",
  ],
  [
    "different output tool",
    { mutate: ({ wire }) => (wire.output.tool = "resolve_location") },
    "readonly_socket_mismatch",
  ],
  [
    "different output payload despite ok",
    { mutate: ({ wire }) => (wire.output.data.status = "conflict") },
    "readonly_result_mismatch",
  ],
]) {
  test("read-only join rejects " + label, async () => {
    const input = await sample(options);
    assert.throws(() => readonlyReceipt(input), { code });
  });
}

test("reject missing, foreign, reordered and duplicate observations even with one successful exchange", async () => {
  const input = await sample();
  readonlyReceipt(input);
  const { hook, ...tools } = input.state.tools;
  assert.equal(typeof hook, "function");
  for (const edit of [
    (t) => t.failures.push({}),
    (t) => t.events.pop(),
    (t) => t.events.push(t.events[1]),
    (t) => t.events.reverse(),
    (t) => (t.events[1].sessionIdHash = digestBytes("another")),
    (t) => (t.native[1].event.connection_sha256 = digestBytes("another")),
    (t) => (t.native[0].acknowledged = undefined),
    (t) =>
      (t.native[0].acknowledged.after_sequence = t.native[0].event.sequence),
    (t) =>
      (t.native[0].acknowledged.connection_sha256 = digestBytes("another")),
    (t) =>
      (t.native[0].acknowledged.tool_schema_sha256 = digestBytes("another")),
    (t) => (t.outputs.length = 0),
    (t) => t.outputs.push(t.outputs[0]),
  ]) {
    const copy = structuredClone(tools);
    edit(copy);
    assert.throws(
      () =>
        readonlyReceipt({ ...input, state: { ...input.state, tools: copy } }),
      /readonly_(ack|socket)_mismatch/u,
    );
  }
  for (const edit of [
    (a) => (a.sha.sha_mismatch_detected = true),
    (a) => (a.admissions[0].provider_call_sha256 = digestBytes("another")),
    (a) => (a.admissions[0].admitted_session_sha256 = digestBytes("another")),
    (a) => a.requests.push(0),
    (a) => (a.executions.length = 0),
    (a) => (a.executions[0].atMs = Number.MAX_SAFE_INTEGER),
    (a) => (a.executions[0].session_sha256 = digestBytes("another")),
    (a) => (a.executions[0].call_id_sha256 = digestBytes("another")),
    (a) => a.executions.push(a.executions[0]),
    (a) => (a.exchanges.length = 0),
    (a) => (a.exchanges[0].session_id = "another"),
    (a) => a.exchanges.push(a.exchanges[0]),
  ]) {
    const api = structuredClone(input.api);
    edit(api);
    assert.throws(() => readonlyReceipt({ ...input, api }), {
      code: "readonly_api_mismatch",
    });
  }
});
