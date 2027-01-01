// Synthetic provider/API/DB boundaries; real production Gemini session,
// hosted transport and projection. No dial, network, default tool or model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, mock, test as register } from "node:test";
import { extendProjection } from "../compose/native-readonly.mjs";
import { judgeNativeBooking } from "./native-booking-tools.mjs";
import { projectToolExecutionObservation } from "../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
const h = (v) => createHash("sha256").update(v).digest("hex");
const require = createRequire(import.meta.url);
// Any unexpected default network path is a test failure, not a paid call.
mock.method(globalThis, "fetch", () => assert.fail("unexpected network"));
if (typeof globalThis.WebSocket === "function")
  mock.method(globalThis, "WebSocket", () =>
    assert.fail("unexpected WebSocket"),
  );
after(() => mock.restoreAll());
const ts = require("typescript");
require.extensions[".ts"] = (module, path) =>
  module._compile(
    ts.transpileModule(readFileSync(path, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    }).outputText,
    path,
  );
const root = "../../../../apps/voice-media-worker/src/providers/native-voice/";
extendProjection(require(root + "native-provider-observation.ts"));
const {
  createHostedNativeVoiceTransportFactory,
  hostedNativeVoiceEndpoint,
  subscribeNativeProviderObservation,
} = require(root + "hosted-native-websocket.ts");
const { GeminiLiveDuplexSession } = require(
  root + "gemini-live-duplex-session.ts",
);
const loadWorker = createRequire(
  new URL("../../../../apps/voice-media-worker/package.json", import.meta.url),
);
const { VOICE_BASELINE_SYSTEM_INSTRUCTIONS, trustedExecutionContextSchema } =
  loadWorker("@drts/contracts");
const { buildMainDialogueSystemInstructions } = require(
  root + "current-time-context.ts",
);
const next = () => new Promise((resolve) => setImmediate(resolve));
const target = {
  provider: "gemini_vertex",
  modelId: "gemini-live-2.5-flash-native-audio",
  project: "synthetic-project",
  location: "us-central1",
  apiVersion: "v1beta1",
};
const sessionId = "test-session",
  requestId = "6ec71ea7-ca2f-4bce-9127-e5f155151143";
const proposalRef = "prop_unit",
  confirmation = "test-confirmation",
  source = "synthetic-utterance";

const defaults = {
  sessionId,
  source,
  confirmation,
  proposalRef,
  generation: 2,
};
function context(
  callId,
  responseId,
  utterance,
  { sessionId, source } = defaults,
) {
  return trustedExecutionContextSchema.parse({
    voiceSessionId: sessionId,
    resourceScopeId: "synthetic-scope",
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 0,
    sessionVersion: 1,
    inputEpoch: utterance && sessionId === "session" ? 1 : 0,
    lastProcessedInputSequence: 0,
    providerCallId: callId,
    providerResponseId: responseId ?? `resp_${callId}`,
    providerConnectionGeneration: 1,
    executionRef: `exec_${callId}`,
    sourceUtteranceRefs: [source],
    ...(utterance ? { confirmationUtterance: utterance } : {}),
  });
}
function execution(exchange) {
  const row = projectToolExecutionObservation({
    requestBodyText: JSON.stringify({
      toolCall: {
        name: exchange.name,
        args:
          exchange.name === "respond_to_confirmation"
            ? { decision: exchange.decision }
            : {},
      },
      trustedContext: exchange.context,
    }),
    responseBodyText: JSON.stringify({ data: exchange.data }),
    statusCode: exchange.statusCode,
    elapsedMs: 1,
    sessionId: exchange.session_id,
    caseId: "va_b01",
  });
  assert.equal(row.outcome, exchange.data.outcome);
  assert.equal(row.error_code, undefined); // real observer omits absent error_code
  return { ...row, atMs: 2 };
}
export async function fixture(
  decision = "confirm",
  relay = false,
  mainTools = false,
  hooks,
) {
  const bridge = mainTools === "bridge";
  const ids = bridge
    ? {
        sessionId: "session",
        source: "caller",
        confirmation: "id",
        proposalRef: "ref",
        generation: 4,
      }
    : defaults;
  const { sessionId, source, confirmation, proposalRef, generation } = ids;
  const events = [],
    sessions = [],
    sockets = [],
    map = new Map(),
    proposals = [];
  // The transport observer runs synchronously during open. Keep the socket
  // identity on an object rather than aliasing `this` to a local variable.
  const transport = { openingSocket: undefined };
  const unsubscribe = subscribeNativeProviderObservation(
    (e) => {
      events.push({ ...e, at_ms: Date.now() });
      if (e.event_type === "provider_connected")
        map.set(e.connection_sha256, transport.openingSocket);
    },
    (s) => sessions.push({ ...s, at_ms: Date.now() }),
  );
  class MemorySocket extends EventTarget {
    readyState = 0;
    bufferedAmount = 0;
    sent = [];
    received = [];
    constructor(url) {
      super();
      this.url = url;
      sockets.push(this);
    }
    open() {
      transport.openingSocket = this;
      try {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      } finally {
        transport.openingSocket = undefined;
      }
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    frame(value) {
      this.received.push(value);
      this.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(value) }),
      );
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }
  const factory = createHostedNativeVoiceTransportFactory(
    target,
    {
      expiresAt: Date.now() + 60_000,
      signal: new AbortController().signal,
      allowsTarget: () => true,
    },
    MemorySocket,
    async () => "us-central1",
  );
  const call = new GeminiLiveDuplexSession(
    hooks ? hooks.wrap(factory) : factory,
    {
      url: hostedNativeVoiceEndpoint(target),
      voice: "Aoede",
      headers: { Authorization: "Bearer synthetic" },
      model: `projects/synthetic-project/locations/us-central1/publishers/google/models/${target.modelId}`,
    },
  );
  call.onEvent((e) => {
    if (e.kind === "tool_proposal") proposals.push(e);
  });
  async function handshake() {
    await next();
    const socket = sockets.at(-1);
    socket.open();
    await next();
    socket.frame({ setupComplete: {} });
    await next();
    return socket;
  }
  try {
    const connecting = call.connect();
    const parent = await handshake();
    await connecting;
    const mainExchanges = [];
    const mainNames = bridge
      ? (hooks?.names ?? [
          "resolve_location",
          "prepare_booking",
          "present_confirmation",
        ])
      : mainTools === "booking"
        ? ["prepare_booking", "present_confirmation"]
        : mainTools
          ? ["search_service_knowledge"]
          : [];
    for (const [i, name] of mainNames.entries()) {
      const wireId = `synthetic-main-${i}`;
      if (name === "prepare_booking") {
        const askId = `${wireId}-n1-ask`;
        parent.frame({
          toolCall: {
            functionCalls: [
              {
                id: askId,
                name,
                args: {
                  pickup_location_ref: "synthetic-pickup",
                  dropoff_location_ref: "synthetic-dropoff",
                  timing: { mode: "on_demand" },
                  passenger_count: 1,
                },
              },
            ],
          },
        });
        await next();
        assert.equal(
          proposals.some((e) => e.callId === `1:${askId}`),
          false,
        );
        const askResp = parent.sent
          .flatMap((f) => f.toolResponse?.functionResponses ?? [])
          .find((r) => r.id === askId);
        assert.ok(askResp);
        assert.equal(askResp.response.outcome, "needs_input");
        assert.equal(askResp.response.data.reason, "timing_mode_mismatch");
        assert.equal(askResp.response.correlation_ref, `1:${askId}`);
        const modelPcm = Buffer.from(
          Int16Array.from({ length: 480 }, (_, idx) =>
            idx % 2 === 0 ? 4_000 : -4_000,
          ).buffer,
        ).toString("base64");
        parent.frame({
          serverContent: {
            modelTurn: {
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/pcm;rate=24000",
                    data: modelPcm,
                  },
                },
              ],
            },
            turnComplete: true,
          },
        });
        await next();
        call.sendAudioFrame(new Uint8Array(160).fill(0x20));
        call.sendAudioFrame(new Uint8Array(160).fill(0xff));
        await next();
      }
      parent.frame({
        toolCall: {
          functionCalls: [
            {
              id: wireId,
              name,
              args:
                name === "resolve_location"
                  ? {
                      mode: "search",
                      field: "pickup",
                      description: "synthetic pickup",
                    }
                  : name === "present_confirmation"
                    ? { proposal_ref: proposalRef }
                    : name === "prepare_booking"
                      ? {
                          pickup_location_ref: "synthetic-pickup",
                          dropoff_location_ref: "synthetic-dropoff",
                          timing: { mode: "on_demand" },
                          passenger_count: 1,
                        }
                      : { query: "synthetic query" },
            },
          ],
        },
      });
      await next();
      const main = proposals.find((e) => e.callId === `1:${wireId}`);
      assert.ok(main);
      const result =
        name === "resolve_location"
          ? {
              tool: name,
              outcome: "ok",
              data: { location_ref: "synthetic-pickup" },
              correlation_ref: `exec_${main.callId}`,
            }
          : name === "search_service_knowledge"
            ? {
                tool: name,
                outcome: "needs_input",
                data: { missing: ["pickup"] },
                correlation_ref: `exec_${main.callId}`,
              }
            : {
                tool: name,
                outcome: "ok",
                data: {
                  proposal_ref: proposalRef,
                  authoritative_readback: "synthetic audio",
                  readback_summary: "synthetic summary",
                },
                correlation_ref: `exec_${main.callId}`,
              };
      // NativeVoiceRoute.mainDialogueResult sends only this projection to the
      // main socket. The HTTP observer still records the unprojected result.
      const data = { ...result.data };
      if (name !== "search_service_knowledge" && name !== "resolve_location") {
        delete data.authoritative_readback;
        delete data.readback_summary;
        data.readback_instruction =
          name === "present_confirmation"
            ? "確認摘要由系統播放。請靜待來電者回答，不要重述摘要，也不要再呼叫 present_confirmation。"
            : "確認摘要由系統播放。請立即呼叫 present_confirmation，不要自行朗讀摘要。";
      }
      call.submitToolResult(main.callId, { ...result, data });
      mainExchanges.push({
        kind: "tool_execution",
        session_id: sessionId,
        name,
        statusCode: 200,
        requestIdHash: h(`http-main-${i}`),
        context: context(main.callId, undefined, undefined, ids),
        data: result,
      });
    }
    const readback = {
      kind: "confirmation_readback",
      session_id: sessionId,
      confirmation_id: confirmation,
      statusCode: 200,
      requestIdHash: h("http-readback"),
      data: {
        armed: true,
        playback_sequence: 3,
        playback_generation: generation,
      },
    };
    if (hooks) await hooks.beforeAnswer(readback);
    const judgePrompt = `Synthetic judge for ${proposalRef}`;
    call.requestConfirmationDecision(
      {
        requestId,
        audio: new Uint8Array(160).fill(255),
        instructions: judgePrompt,
      },
      new AbortController().signal,
    );
    const child = await handshake();
    assert.equal(transport.openingSocket, undefined);
    assert.equal(map.size, 2);
    assert.deepEqual([...map.values()], [parent, child]);
    const wireId = "synthetic-wire-confirmation";
    child.frame({
      toolCall: {
        functionCalls: [
          {
            id: wireId,
            name: "respond_to_confirmation",
            args: { proposal_ref: proposalRef, decision },
          },
        ],
      },
    });
    await next();
    assert.equal(proposals.length, mainNames.length + 1);
    const p = proposals.find((e) => e.confirmationRequestId === requestId);
    assert.equal(p.isConfirmationCurrent(), true);
    const appId = `confirmation_${requestId}`;
    assert.equal(p.callId, appId);
    assert.equal(p.itemId, `1:${wireId}`);
    const result = {
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: { decision_status: decision },
      correlation_ref: `exec_${appId}`,
    };
    if (!hooks?.omitOutput) call.submitToolResult(p.callId, result, relay);
    await next();
    const utterance = {
      requestId,
      providerCallId: appId,
      providerResponseId: p.responseId,
      providerItemId: p.itemId,
      sourceUtteranceRef: source,
      callerLegId: sessionId,
      confirmationId: confirmation,
      startedAfterPlaybackSeq: 3,
      playbackGeneration: generation,
      echoFiltered: true,
    };
    const trusted = context(
      appId,
      decision === "confirm" ? p.responseId : undefined,
      decision === "confirm" ? utterance : undefined,
      ids,
    );
    const s = sessions.find((x) => x.instructions_kind === "main_dialogue");
    assert.ok(s);
    const approved = {
      provider: "gemini_live",
      protocol: "v1beta1",
      region: "us-central1",
      model: target.modelId,
      promptSha256: h(VOICE_BASELINE_SYSTEM_INSTRUCTIONS.join("\n")),
      toolSchemaSha256: s.tool_schema_sha256,
      candidateSha: bridge
        ? "b31d3cb8eb0c905a3028c0bf51c71a66f071a16b"
        : "ab".repeat(20),
    };
    const exchange = {
      kind: "tool_execution",
      session_id: sessionId,
      name: result.tool,
      statusCode: 200,
      requestIdHash: h("http-request"),
      context: trusted,
      decision,
      data: result,
    };
    const input = {
      observation: { events, sessions, failures: [] },
      approved,
      buildInstructions: buildMainDialogueSystemInstructions,
      judgePromptSha256: h(judgePrompt),
      wire: [...map].map(([connection_sha256, socket]) => ({
        connection_sha256,
        sent: socket.sent,
        received: socket.received,
      })),
      exchanges: [...mainExchanges, readback, exchange],
      api: {
        sha: {
          sha_mismatch_detected: false,
          last_observed_api_sha: approved.candidateSha,
        },
        admissions: [
          {
            kind: "pbx_admission",
            status_code: 200,
            admitted_session_sha256: h(sessionId),
          },
        ],
        requests: [...mainExchanges, exchange].map(() => 1),
        executions: [...mainExchanges, exchange].map(execution),
      },
      voiceSessionId: sessionId,
      armed: {
        session: sessionId,
        callerLegId: sessionId,
        proposalRef,
        confirmation,
        requestId,
        sourceUtteranceRef: source,
        generation,
        sequence: 3,
        ack: { ...readback, data: { ...readback.data } },
      },
      slot: {
        voice_session_id: sessionId,
        proposal_ref: proposalRef,
        confirmation_id: confirmation,
        playback_generation: generation,
        armed_after_playback_seq: "3",
        decision,
        state: decision === "confirm" ? "consumed" : "invalidated",
        receipt_status: decision === "confirm" ? "succeeded" : null,
        order_id:
          decision === "confirm" ? (bridge ? "order" : "test-order") : null,
      },
      judgment: { ...utterance, decision, confirmationId: confirmation },
    };
    // Real main socket receives an optional clientContent relay, never a
    // toolResponse for this child call. Its presence changes no count.
    assert.equal(
      parent.sent.filter((x) => x.clientContent).length,
      relay && !hooks?.omitOutput ? 1 : 0,
    );
    assert.equal(
      parent.sent.filter((x) => x.toolResponse).length,
      mainNames.length +
        mainNames.filter((n) => n === "prepare_booking").length,
    );
    return input;
  } finally {
    call.terminate();
    unsubscribe();
  }
}
const rejected = (input, code) =>
  assert.throws(
    () => judgeNativeBooking(input),
    (error) => error.code === code,
  );

// The bridge imports this file for its fixtures. Keep each case under its
// own entry point during both offline collection and node:test execution.
function test(...args) {
  if (import.meta.main) return register(...args);
}

test("real Gemini sockets: affirmative/rejection, optional relay, independent API join", async () => {
  for (const d of ["confirm", "reject"])
    for (const relay of [false, true]) {
      const input = await fixture(d, relay);
      const result = judgeNativeBooking(input);
      assert.equal(result.liveAuthorized, false);
      assert.equal(result.calls.length, 1);
      assert.equal(result.calls[0].role, "judge");
      assert.equal(
        result.calls[0].output,
        h(
          JSON.stringify(
            input.exchanges.find((e) => e.kind === "tool_execution").data,
          ),
        ),
      );
      assert.notEqual(
        result.calls[0].call,
        h(
          input.exchanges.find((e) => e.kind === "tool_execution").context
            .providerCallId,
        ),
      );
    }
});

test("real main tool needs_input before isolated judgment: distinct native outputs", async () => {
  const input = await fixture("confirm", true, true);
  const result = judgeNativeBooking(input);
  assert.deepEqual(
    result.calls.map((c) => [c.role, c.outcome]),
    [
      ["main", "needs_input"],
      ["judge", "ok"],
    ],
  );
  assert.notEqual(result.calls[0].connection, result.calls[1].connection);
});

test("real main socket prepare_booking and present_confirmation: HTTP original vs exact projected wire", async () => {
  const input = await fixture("confirm", true, "booking");
  const result = judgeNativeBooking(input);
  assert.deepEqual(
    result.calls.map((c) => [c.role, c.outcome]),
    [
      ["main", "needs_input"],
      ["main", "ok"],
      ["main", "ok"],
      ["judge", "ok"],
    ],
  );
  for (const name of ["prepare_booking", "present_confirmation"]) {
    const e = input.exchanges.find((x) => x.name === name);
    const output = input.wire
      .flatMap((w) => w.sent)
      .flatMap((f) => f.toolResponse?.functionResponses ?? [])
      .find((r) => r.name === name && r.response?.outcome === "ok");
    assert.ok(e.data.data.authoritative_readback);
    assert.equal(output.response.data.authoritative_readback, undefined);
    assert.ok(output.response.data.readback_instruction);
    assert.notEqual(JSON.stringify(e.data), JSON.stringify(output.response));
    const changed = structuredClone({ ...input, buildInstructions: undefined });
    changed.buildInstructions = input.buildInstructions;
    changed.exchanges.find((x) => x.name === name).data.data.proposal_ref +=
      "x";
    rejected(changed, "foreign_api_result");
  }
});

test("same actual session: refuse provenance, cross-line/turn, replay, cancellation, wrong readback and changed output", async () => {
  const base = await fixture();
  const cases = [
    [
      "second result",
      "native_sequence",
      (b) =>
        b.observation.events.push({
          ...b.observation.events.find(
            (e) => e.event_type === "tool_result_sent",
          ),
          sequence: 9,
        }),
    ],
    [
      "missing result",
      "native_sequence",
      (b) => {
        b.observation.events = b.observation.events.filter(
          (e) => e.event_type !== "tool_result_sent",
        );
      },
    ],
    [
      "third socket",
      "unbounded_connections",
      (b) => {
        b.observation.events.push({
          ...b.observation.events[0],
          connection_sha256: h("third"),
        });
      },
    ],
    [
      "wire id",
      "wire_call_unproven",
      (b) => {
        b.wire[1].received.find(
          (e) => e.toolCall,
        ).toolCall.functionCalls[0].id = "other";
      },
    ],
    [
      "cross line",
      "native_sequence",
      (b) => {
        b.observation.events.find(
          (e) => e.event_type === "tool_result_sent",
        ).connection_sha256 = b.wire[0].connection_sha256;
      },
    ],
    [
      "wrong turn",
      "unbound_judgment_call",
      (b) => {
        b.exchanges.find(
          (e) => e.kind === "tool_execution",
        ).context.providerResponseId = "other";
      },
    ],
    [
      "wrong child item",
      "unbound_judgment_call",
      (b) => {
        b.judgment.providerItemId = "1:other";
      },
    ],
    [
      "bad DB bigint",
      "unbound_readback",
      (b) => {
        b.slot.armed_after_playback_seq = "03";
      },
    ],
    [
      "unsafe DB bigint",
      "unbound_readback",
      (b) => {
        b.slot.armed_after_playback_seq = "9007199254740992";
      },
    ],
    [
      "interleaved call",
      "unmatched_execution",
      (b) => {
        b.wire[1].received.push({
          toolCall: {
            functionCalls: [
              { id: "other", name: "respond_to_confirmation", args: {} },
            ],
          },
        });
      },
    ],
    [
      "cancelled before output",
      "unmatched_execution",
      (b) => {
        b.wire[1].sent = b.wire[1].sent.filter((e) => !e.toolResponse);
      },
    ],
    [
      "provider cancellation",
      "cancelled_native_call",
      (b) => {
        b.wire[1].received.push({
          toolCallCancellation: { ids: ["synthetic-wire-confirmation"] },
        });
      },
    ],
    [
      "replay",
      "unmatched_execution",
      (b) => {
        b.wire[1].sent.push(
          structuredClone(b.wire[1].sent.find((e) => e.toolResponse)),
        );
      },
    ],
    [
      "not played",
      "unbound_readback",
      (b) => {
        b.armed.ack.data.armed = false;
      },
    ],
    [
      "wrong playback generation",
      "unbound_readback",
      (b) => {
        b.slot.playback_generation = 3;
      },
    ],
    [
      "wrong API SHA",
      "unverified_api_origin",
      (b) => {
        b.api.sha.last_observed_api_sha = "other";
      },
    ],
    [
      "wrong confirmation",
      "unbound_decision",
      (b) => {
        b.judgment.confirmationId = "other";
      },
    ],
    [
      "changed digit",
      "changed_wire_result",
      (b) => {
        b.wire[1].sent.find(
          (e) => e.toolResponse,
        ).toolResponse.functionResponses[0].response.data.decision_status =
          "confirn";
      },
    ],
    [
      "API disagrees",
      "unmatched_execution",
      (b) => {
        b.api.executions[0].outcome = "rejected";
      },
    ],
    [
      "missing readback exchange",
      "unbound_readback",
      (b) => {
        b.exchanges = b.exchanges.filter(
          (e) => e.kind !== "confirmation_readback",
        );
      },
    ],
    [
      "changed readback exchange",
      "unbound_readback",
      (b) => {
        b.exchanges.find(
          (e) => e.kind === "confirmation_readback",
        ).data.playback_sequence = 4;
      },
    ],
    [
      "missing API",
      "unmatched_execution",
      (b) => {
        b.api.executions = [];
      },
    ],
    [
      "injected role",
      "judge_session_unproven",
      (b) => {
        b.wire[1].sent[0].setup.systemInstruction.parts[0].text =
          "different judge";
      },
    ],
  ];
  for (const [label, code, change] of cases) {
    const b = {
      ...structuredClone({ ...base, buildInstructions: undefined }),
      buildInstructions: base.buildInstructions,
    };
    change(b);
    try {
      rejected(b, code);
    } catch (e) {
      e.message = `${label}: ${e.message}`;
      throw e;
    }
  }
  const reject = await fixture("reject");
  const rejectTool = reject.exchanges.find((e) => e.kind === "tool_execution");
  rejectTool.context.sourceUtteranceRefs.unshift("synthetic-previous-turn");
  assert.equal(judgeNativeBooking(reject).liveAuthorized, false);
  const wrongSource = structuredClone({
    ...reject,
    buildInstructions: undefined,
  });
  wrongSource.buildInstructions = reject.buildInstructions;
  wrongSource.exchanges.find(
    (e) => e.kind === "tool_execution",
  ).context.sourceUtteranceRefs = ["unrelated"];
  rejected(wrongSource, "unbound_judgment_call");
  assert.equal(rejectTool.context.confirmationUtterance, undefined);
  assert.equal(
    rejectTool.context.providerResponseId,
    `resp_${rejectTool.context.providerCallId}`,
  );
  assert.equal(
    trustedExecutionContextSchema.safeParse({
      ...rejectTool.context,
      providerItemId: "forged",
    }).success,
    false,
  );
  const fabricated = { ...reject.judgment };
  delete fabricated.decision;
  rejectTool.context.confirmationUtterance = fabricated;
  rejected(reject, "unbound_judgment_call");
  rejected(
    { ...base, approved: { ...base.approved, provider: "openai_realtime" } },
    "openai_transcription_unproven",
  );
  rejected(
    {
      ...base,
      observation: { ...base.observation, failures: ["worker_lost"] },
    },
    "incomplete_observation",
  );
});
