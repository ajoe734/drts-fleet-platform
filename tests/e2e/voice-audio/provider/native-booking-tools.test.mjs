// Synthetic provider/API/DB boundaries; real production Gemini session,
// hosted transport and projection. No dial, network, default tool or model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { extendProjection } from "../compose/native-readonly.mjs";
import { judgeNativeBooking } from "./native-booking-tools.mjs";
const h = (v) => createHash("sha256").update(v).digest("hex");
const require = createRequire(import.meta.url);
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

async function fixture(decision = "confirm", relay = false) {
  const events = [], sessions = [], sockets = [], map = new Map(), proposals = [];
  let opening;
  const unsubscribe = subscribeNativeProviderObservation((e) => {
    events.push({ ...e, at_ms: Date.now() });
    if (e.event_type === "provider_connected") map.set(e.connection_sha256, opening);
  }, (s) => sessions.push({ ...s, at_ms: Date.now() }));
  class MemorySocket extends EventTarget {
    readyState = 0; bufferedAmount = 0; sent = []; received = [];
    constructor(url) { super(); this.url = url; sockets.push(this); }
    open() { opening = this; this.readyState = 1; this.dispatchEvent(new Event("open")); opening = undefined; }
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
    const judgePrompt = `Synthetic judge for ${proposalRef}`;
    call.requestConfirmationDecision({ requestId, audio: new Uint8Array(160).fill(255), instructions: judgePrompt },
      new AbortController().signal);
    const child = await handshake();
    const wireId = "synthetic-wire-confirmation";
    child.frame({ toolCall: { functionCalls: [{ id: wireId, name: "respond_to_confirmation",
      args: { proposal_ref: proposalRef, decision } }] } });
    await next();
    assert.equal(proposals.length, 1);
    const p = proposals[0];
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
      toolSchemaSha256: s.tool_schema_sha256 };
    const exchange = { kind: "tool_execution", session_id: sessionId, name: result.tool,
      statusCode: 200, requestIdHash: h("http-request"), context, decision, data: result };
    const input = {
      observation: { events, sessions, failures: [] }, approved,
      buildInstructions: buildMainDialogueSystemInstructions, judgePromptSha256: h(judgePrompt),
      wire: [...map].map(([connection_sha256, socket]) => ({ connection_sha256, sent: socket.sent, received: socket.received })),
      exchanges: [exchange], api: { requests: [1], executions: [{ kind: "tool_execution", status_code: 200,
        atMs: 2, tool_name: result.tool, call_id_sha256: h(appId), session_sha256: h(sessionId),
        generation: 1, outcome: "ok", error_code: null }] }, voiceSessionId: sessionId,
      armed: { session: sessionId, callerLegId: sessionId, proposalRef, confirmation, requestId,
        sourceUtteranceRef: source, generation: 2, sequence: 3 },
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
    assert.equal(parent.sent.filter((x) => x.toolResponse).length, 0);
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

test("same actual session: refuse provenance, cross-line/turn, replay, cancellation, wrong readback and changed output", async () => {
  const base = await fixture();
  const cases = [
    ["second result", "native_sequence", (b) => b.observation.events.push({ ...b.observation.events.find((e) => e.event_type === "tool_result_sent"), sequence: 9 })],
    ["missing result", "native_sequence", (b) => { b.observation.events = b.observation.events.filter((e) => e.event_type !== "tool_result_sent"); }],
    ["wire id", "wire_call_unproven", (b) => { b.wire[1].received.find((e) => e.toolCall).toolCall.functionCalls[0].id = "other"; }],
    ["cross line", "native_sequence", (b) => { b.observation.events.find((e) => e.event_type === "tool_result_sent").connection_sha256 = b.wire[0].connection_sha256; }],
    ["wrong turn", "unbound_judgment_call", (b) => { b.exchanges[0].context.providerResponseId = "other"; }],
    ["interleaved call", "unmatched_execution", (b) => { b.wire[1].received.push({ toolCall: { functionCalls: [{ id: "other", name: "respond_to_confirmation", args: {} }] } }); }],
    ["cancelled before output", "unmatched_execution", (b) => { b.wire[1].sent = b.wire[1].sent.filter((e) => !e.toolResponse); }],
    ["replay", "unmatched_execution", (b) => { b.wire[1].sent.push(structuredClone(b.wire[1].sent.find((e) => e.toolResponse))); }],
    ["not played", "unbound_readback", (b) => { b.slot.armed_after_playback_seq = 4; }],
    ["wrong confirmation", "unbound_decision", (b) => { b.judgment.confirmationId = "other"; }],
    ["changed digit", "changed_wire_result", (b) => { b.wire[1].sent.find((e) => e.toolResponse).toolResponse.functionResponses[0].response.data.decision_status = "confirn"; }],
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
