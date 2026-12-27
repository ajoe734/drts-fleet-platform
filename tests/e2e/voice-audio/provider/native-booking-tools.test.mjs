// Synthetic provider/API/DB boundaries; real production Gemini session,
// hosted transport and projection. No dial, network, default tool or model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, mock, test } from "node:test";
import { extendProjection } from "../compose/native-readonly.mjs";
import { judgeNativeBooking } from "./native-booking-tools.mjs";
const h = (v) => createHash("sha256").update(v).digest("hex");
const require = createRequire(import.meta.url);
// Any unexpected default network path is a test failure, not a paid call.
mock.method(globalThis, "fetch", () => assert.fail("unexpected network"));
if (typeof globalThis.WebSocket === "function")
  mock.method(globalThis, "WebSocket", () => assert.fail("unexpected WebSocket"));
after(() => mock.restoreAll());
const ts = require("typescript");
require.extensions[".ts"] = (module, path) => module._compile(ts.transpileModule(readFileSync(path, "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, path);
const root = "../../../../apps/voice-media-worker/src/providers/native-voice/";
extendProjection(require(root + "native-provider-observation.ts"));
const { createHostedNativeVoiceTransportFactory, hostedNativeVoiceEndpoint, subscribeNativeProviderObservation } =
  require(root + "hosted-native-websocket.ts");
const { GeminiLiveDuplexSession } = require(root + "gemini-live-duplex-session.ts");
const loadWorker = createRequire(new URL("../../../../apps/voice-media-worker/package.json", import.meta.url));
const { VOICE_BASELINE_SYSTEM_INSTRUCTIONS } = loadWorker("@drts/contracts");
const { buildMainDialogueSystemInstructions } = require(root + "current-time-context.ts");
const next = () => new Promise((resolve) => setImmediate(resolve));
const target = { provider: "gemini_vertex", modelId: "gemini-live-2.5-flash-native-audio",
  project: "synthetic-project", location: "us-central1", apiVersion: "v1beta1" };
const sessionId = "test-session", requestId = "6ec71ea7-ca2f-4bce-9127-e5f155151143";
const proposalRef = "prop_unit", confirmation = "test-confirmation", source = "synthetic-utterance";

async function fixture(decision = "confirm", relay = false, mainTools = false) {
  const events = [], sessions = [], sockets = [], map = new Map(), proposals = [];
  // The transport observer runs synchronously during open. Keep the socket
  // identity on an object rather than aliasing `this` to a local variable.
  const transport = { openingSocket: undefined };
  const unsubscribe = subscribeNativeProviderObservation((e) => {
    events.push({ ...e, at_ms: Date.now() });
    if (e.event_type === "provider_connected") map.set(e.connection_sha256, transport.openingSocket);
  }, (s) => sessions.push({ ...s, at_ms: Date.now() }));
  class MemorySocket extends EventTarget {
    readyState = 0; bufferedAmount = 0; sent = []; received = [];
    constructor(url) { super(); this.url = url; sockets.push(this); }
    open() {
      transport.openingSocket = this;
      try { this.readyState = 1; this.dispatchEvent(new Event("open")); }
      finally { transport.openingSocket = undefined; }
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    frame(value) { this.received.push(value); this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event("close")); }
  }
  const factory = createHostedNativeVoiceTransportFactory(target, {
    expiresAt: Date.now() + 60_000, signal: new AbortController().signal, allowsTarget: () => true,
  }, MemorySocket, async () => "us-central1");
  const call = new GeminiLiveDuplexSession(factory, {
    url: hostedNativeVoiceEndpoint(target), voice: "Aoede", headers: { Authorization: "Bearer synthetic" },
    model: `projects/synthetic-project/locations/us-central1/publishers/google/models/${target.modelId}`,
  });
  call.onEvent((e) => { if (e.kind === "tool_proposal") proposals.push(e); });
  async function handshake() {
    await next(); const socket = sockets.at(-1); socket.open(); await next();
    socket.frame({ setupComplete: {} }); await next(); return socket;
  }
  try {
    const connecting = call.connect(); const parent = await handshake(); await connecting;
    let mainResult;
    if (mainTools) {
      parent.frame({ toolCall: { functionCalls: [{ id: "synthetic-main", name: "search_service_knowledge", args: { query: "synthetic query" } }] } });
      await next();
      const main = proposals.find((e) => e.callId === "1:synthetic-main");
      assert.ok(main);
      mainResult = { tool: "search_service_knowledge", outcome: "needs_input", data: { missing: ["pickup"] },
        correlation_ref: `exec_${main.callId}` };
      call.submitToolResult(main.callId, mainResult);
    }
    const judgePrompt = `Synthetic judge for ${proposalRef}`;
    call.requestConfirmationDecision({ requestId, audio: new Uint8Array(160).fill(255), instructions: judgePrompt },
      new AbortController().signal);
    const child = await handshake();
    assert.equal(transport.openingSocket, undefined);
    assert.equal(map.size, 2);
    assert.deepEqual([...map.values()], [parent, child]);
    const wireId = "synthetic-wire-confirmation";
    child.frame({ toolCall: { functionCalls: [{ id: wireId, name: "respond_to_confirmation",
      args: { proposal_ref: proposalRef, decision } }] } });
    await next();
    assert.equal(proposals.length, mainTools ? 2 : 1);
    const p = proposals.find((e) => e.confirmationRequestId === requestId);
    assert.equal(p.isConfirmationCurrent(), true);
    const appId = `confirmation_${requestId}`;
    assert.equal(p.callId, appId);
    assert.equal(p.itemId, `1:${wireId}`);
    const result = { tool: "respond_to_confirmation", outcome: "ok", data: { decision_status: decision },
      correlation_ref: `exec_${appId}` };
    call.submitToolResult(p.callId, result, relay); await next();
    const context = { voiceSessionId: sessionId, providerCallId: appId, providerResponseId: p.responseId,
      providerItemId: p.itemId, providerConnectionGeneration: 1, executionRef: `exec_${appId}`,
      sourceUtteranceRefs: [source], confirmationUtterance: {
        requestId, providerCallId: appId, providerResponseId: p.responseId, providerItemId: p.itemId,
        sourceUtteranceRef: source, callerLegId: sessionId, confirmationId: confirmation,
        startedAfterPlaybackSeq: 3, playbackGeneration: 2, echoFiltered: true,
      } };
    const s = sessions.find((x) => x.instructions_kind === "main_dialogue");
    assert.ok(s);
    const approved = { provider: "gemini_live", protocol: "v1beta1", region: "us-central1",
      model: target.modelId, promptSha256: h(VOICE_BASELINE_SYSTEM_INSTRUCTIONS.join("\n")),
      toolSchemaSha256: s.tool_schema_sha256, candidateSha: "ab".repeat(20) };
    const exchange = { kind: "tool_execution", session_id: sessionId, name: result.tool,
      statusCode: 200, requestIdHash: h("http-request"), context, decision, data: result };
    const mainExchange = mainTools ? { kind: "tool_execution", session_id: sessionId,
      name: "search_service_knowledge", statusCode: 200, requestIdHash: h("http-main"),
      context: { voiceSessionId: sessionId, providerCallId: "1:synthetic-main", providerConnectionGeneration: 1,
        executionRef: "exec_1:synthetic-main" }, data: mainResult } : null;
    const input = {
      observation: { events, sessions, failures: [] }, approved,
      buildInstructions: buildMainDialogueSystemInstructions, judgePromptSha256: h(judgePrompt),
      wire: [...map].map(([connection_sha256, socket]) => ({ connection_sha256, sent: socket.sent, received: socket.received })),
      exchanges: mainExchange ? [mainExchange, exchange] : [exchange], api: {
        sha: { sha_mismatch_detected: false, last_observed_api_sha: approved.candidateSha },
        admissions: [{ kind: "pbx_admission", status_code: 200, admitted_session_sha256: h(sessionId) }],
        requests: mainExchange ? [1, 1] : [1],
        executions: [...(mainExchange ? [{ kind: "tool_execution", status_code: 200, atMs: 2,
          tool_name: "search_service_knowledge", call_id_sha256: h("1:synthetic-main"), session_sha256: h(sessionId),
          generation: 1, outcome: "needs_input", error_code: null }] : []), { kind: "tool_execution", status_code: 200,
        atMs: 2, tool_name: result.tool, call_id_sha256: h(appId), session_sha256: h(sessionId),
        generation: 1, outcome: "ok", error_code: null }] }, voiceSessionId: sessionId,
      armed: { session: sessionId, callerLegId: sessionId, proposalRef, confirmation, requestId,
        sourceUtteranceRef: source, generation: 2, sequence: 3,
        ack: { kind: "confirmation_readback", session_id: sessionId, confirmation_id: confirmation,
          data: { armed: true, playback_sequence: 3, playback_generation: 2 } } },
      slot: { voice_session_id: sessionId, proposal_ref: proposalRef, confirmation_id: confirmation,
        playback_generation: 2, armed_after_playback_seq: 3, decision,
        state: decision === "confirm" ? "consumed" : "invalidated",
        receipt_status: decision === "confirm" ? "succeeded" : null,
        order_id: decision === "confirm" ? "test-order" : null },
      judgment: { ...context.confirmationUtterance, decision, confirmationId: confirmation },
    };
    // Real main socket receives an optional clientContent relay, never a
    // toolResponse for this child call. Its presence changes no count.
    assert.equal(parent.sent.filter((x) => x.clientContent).length, relay ? 1 : 0);
    assert.equal(parent.sent.filter((x) => x.toolResponse).length, mainTools ? 1 : 0);
    return input;
  } finally { call.terminate(); unsubscribe(); }
}
const rejected = (input, code) => assert.throws(() => judgeNativeBooking(input), (error) => error.code === code);

test("real Gemini sockets: affirmative/rejection, optional relay, independent API join", async () => {
  for (const d of ["confirm", "reject"]) for (const relay of [false, true]) {
    const input = await fixture(d, relay);
    const result = judgeNativeBooking(input);
    assert.equal(result.liveAuthorized, false);
    assert.equal(result.calls.length, 1);
    assert.equal(result.calls[0].role, "judge");
    assert.equal(result.calls[0].output, h(JSON.stringify(input.exchanges[0].data)));
    assert.notEqual(result.calls[0].call, h(input.exchanges[0].context.providerCallId));
  }
});

test("real main tool needs_input before isolated judgment: distinct native outputs", async () => {
  const input = await fixture("confirm", true, true);
  const result = judgeNativeBooking(input);
  assert.deepEqual(result.calls.map((c) => [c.role, c.outcome]), [["main", "needs_input"], ["judge", "ok"]]);
  assert.notEqual(result.calls[0].connection, result.calls[1].connection);
});

test("same actual session: refuse provenance, cross-line/turn, replay, cancellation, wrong readback and changed output", async () => {
  const base = await fixture();
  const cases = [
    ["second result", "native_sequence", (b) => b.observation.events.push({ ...b.observation.events.find((e) => e.event_type === "tool_result_sent"), sequence: 9 })],
    ["missing result", "native_sequence", (b) => { b.observation.events = b.observation.events.filter((e) => e.event_type !== "tool_result_sent"); }],
    ["third socket", "unbounded_connections", (b) => { b.observation.events.push({ ...b.observation.events[0], connection_sha256: h("third") }); }],
    ["wire id", "wire_call_unproven", (b) => { b.wire[1].received.find((e) => e.toolCall).toolCall.functionCalls[0].id = "other"; }],
    ["cross line", "native_sequence", (b) => { b.observation.events.find((e) => e.event_type === "tool_result_sent").connection_sha256 = b.wire[0].connection_sha256; }],
    ["wrong turn", "unbound_judgment_call", (b) => { b.exchanges[0].context.providerResponseId = "other"; }],
    ["interleaved call", "unmatched_execution", (b) => { b.wire[1].received.push({ toolCall: { functionCalls: [{ id: "other", name: "respond_to_confirmation", args: {} }] } }); }],
    ["cancelled before output", "unmatched_execution", (b) => { b.wire[1].sent = b.wire[1].sent.filter((e) => !e.toolResponse); }],
    ["provider cancellation", "cancelled_native_call", (b) => { b.wire[1].received.push({ toolCallCancellation: { ids: ["synthetic-wire-confirmation"] } }); }],
    ["replay", "unmatched_execution", (b) => { b.wire[1].sent.push(structuredClone(b.wire[1].sent.find((e) => e.toolResponse))); }],
    ["not played", "unbound_readback", (b) => { b.armed.ack.data.armed = false; }],
    ["wrong playback generation", "unbound_readback", (b) => { b.slot.playback_generation = 3; }],
    ["wrong API SHA", "unverified_api_origin", (b) => { b.api.sha.last_observed_api_sha = "other"; }],
    ["wrong confirmation", "unbound_decision", (b) => { b.judgment.confirmationId = "other"; }],
    ["changed digit", "changed_wire_result", (b) => { b.wire[1].sent.find((e) => e.toolResponse).toolResponse.functionResponses[0].response.data.decision_status = "confirn"; }],
    ["API disagrees", "unmatched_execution", (b) => { b.api.executions[0].outcome = "rejected"; }],
    ["missing API", "unmatched_execution", (b) => { b.api.executions = []; }],
    ["injected role", "judge_session_unproven", (b) => { b.wire[1].sent[0].setup.systemInstruction.parts[0].text = "different judge"; }],
  ];
  for (const [label, code, change] of cases) {
    const b = { ...structuredClone({ ...base, buildInstructions: undefined }), buildInstructions: base.buildInstructions }; change(b);
    try { rejected(b, code); } catch (e) { e.message = `${label}: ${e.message}`; throw e; }
  }
  rejected({ ...base, approved: { ...base.approved, provider: "openai_realtime" } }, "openai_transcription_unproven");
  rejected({ ...base, observation: { ...base.observation, failures: ["worker_lost"] } }, "incomplete_observation");
});
