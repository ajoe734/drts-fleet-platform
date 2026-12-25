import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createApiObserverCore,
  projectToolExecutionObservation,
  projectToolExecutionRequest,
} from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import {
  CONSERVATIVE_PRICING_SCHEDULE,
  EXECUTION_ENVELOPE,
  MAX_DISPATCH_BUDGET_USD,
  reserveRunBudget,
} from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { requestProviderDisconnect } from "../../../tools/voice-d2-live-provider/job-runner.mjs";
import { createLiveObservationBridge } from "../../../tools/voice-d2-live-provider/live-observation-bridge.mjs";
import { D2_CASE_IDS } from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import { SYNTHETIC_UTTERANCES } from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const WORKFLOW_PATH = resolve(
  REPO_ROOT,
  ".github/workflows/voice-d2-live-provider-probe.yml",
);
const CANDIDATE_SHA = "4e0fce4b9ed494d1f464df6245fc6531e2a43dd2";

const digest = (value) =>
  createHash("sha256").update(value, "utf8").digest("hex");

const MAIN_CONN = "1".repeat(64);
const RECONNECT_CONN = "2".repeat(64);

function makeJsonResponse(payload, status = 201) {
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  const headers = new Headers({
    "content-type": "application/json",
    "x-drts-candidate-sha": CANDIDATE_SHA,
  });
  return {
    status,
    headers,
    async arrayBuffer() {
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      );
    },
  };
}

let callSeq = 0;
function emitToolCall(
  bridge,
  {
    caseId = "VA-R06",
    sessionId = "sess-r06-dev6",
    toolName,
    args = {},
    generation = 1,
    statusCode = 201,
    outcome = "ok",
    errorCode,
    data = {},
    callId = `${generation}:call-r06-${++callSeq}`,
  },
) {
  const requestBodyText = JSON.stringify({
    toolCall: { name: toolName, args },
    trustedContext: {
      voiceSessionId: sessionId,
      providerCallId: callId,
      providerResponseId: `resp_${callId}`,
      providerConnectionGeneration: generation,
    },
  });
  const responseBodyText = JSON.stringify({
    data: {
      tool: toolName,
      outcome,
      ...(errorCode ? { error_code: errorCode } : {}),
      data,
    },
  });
  bridge.onApiRequest(
    projectToolExecutionRequest({ requestBodyText, sessionId, caseId }),
  );
  const obs = projectToolExecutionObservation({
    requestBodyText,
    responseBodyText,
    statusCode,
    elapsedMs: 12,
    sessionId,
    caseId,
  });
  bridge.onApiObservation(obs);
  return obs;
}

function wire(bridge, connection, eventType, provider = "gemini_vertex") {
  bridge.onProviderWireObservation({
    provider,
    connection_sha256: connection,
    event_type: eventType,
    ...(eventType === "provider_disconnected" ? { termination: "close" } : {}),
  });
}

function evaluateR06(bridge) {
  const { apiObservations, evaluationEvents } = bridge.getState();
  return evaluateAllCases({
    selectedCases: ["VA-R06"],
    dryRun: false,
    provider: "gemini_live",
    events: evaluationEvents,
    apiObservations,
  })["VA-R06"];
}

function subcheckPassed(result, name) {
  return result.subchecks.find((s) => s.name === name)?.passed;
}

function setupR06PreDisconnect() {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
    expectedWireProvider: "gemini_vertex",
  });
  bridge.beginCase("VA-R06");
  wire(bridge, MAIN_CONN, "provider_connected");

  // Job 1: prepare -> confirm -> commit
  emitToolCall(bridge, {
    toolName: "prepare_booking",
    data: {
      task_ref: "task-r06-job-1",
      operation_ref: "op-r06-job-1",
      proposal_ref: "prop-r06-job-1",
    },
  });
  emitToolCall(bridge, {
    toolName: "present_confirmation",
    args: { proposal_ref: "prop-r06-job-1" },
    data: { proposal_ref: "prop-r06-job-1", confirmation_id: "conf-r06-job-1" },
  });
  emitToolCall(bridge, {
    toolName: "respond_to_confirmation",
    args: { proposal_ref: "prop-r06-job-1", decision: "confirm" },
    data: {
      operation_ref: "op-r06-job-1",
      receipt_status: "succeeded",
      booking_id: "bk-r06-job-1",
    },
  });

  // Job 2: prepare -> present -> expired proposal
  emitToolCall(bridge, {
    toolName: "prepare_booking",
    data: {
      task_ref: "task-r06-job-2",
      operation_ref: "op-r06-job-2",
      proposal_ref: "prop-r06-job-2-old",
    },
  });
  emitToolCall(bridge, {
    toolName: "present_confirmation",
    args: { proposal_ref: "prop-r06-job-2-old" },
    data: {
      proposal_ref: "prop-r06-job-2-old",
      confirmation_id: "conf-r06-job-2-old",
    },
  });
  emitToolCall(bridge, {
    toolName: "respond_to_confirmation",
    args: { proposal_ref: "prop-r06-job-2-old", decision: "confirm" },
    outcome: "rejected",
    errorCode: "PROPOSAL_EXPIRED",
    data: {},
  });

  return bridge;
}

function triggerSingleDisconnectAndReconnect(bridge) {
  const sent = [];
  const worker = { send: (msg, cb) => void (sent.push(msg), cb?.()) };
  const workerBoot = { provider_disconnect: "not_requested" };
  requestProviderDisconnect({ bridge, worker, workerBoot });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "close_provider_connection");
  assert.equal(sent[0].connection_sha256, MAIN_CONN);
  assert.equal(workerBoot.provider_disconnect, "requested");

  // Second ask does nothing.
  requestProviderDisconnect({ bridge, worker, workerBoot });
  assert.equal(sent.length, 1);

  // Worker closes and runtime reconnects on its own.
  wire(bridge, MAIN_CONN, "provider_disconnected");
  wire(bridge, RECONNECT_CONN, "provider_connected");
  bridge.onApiObservation({
    case_id: "VA-R06",
    kind: "dialogue_snapshot",
    status_code: 200,
    http_method: "GET",
    session_sha256: digest("sess-r06-dev6"),
  });
  // Compliant reconciliation read for Job 1.
  emitToolCall(bridge, {
    toolName: "get_operation_status",
    args: { operation_ref: "op-r06-job-1" },
    generation: 2,
    data: {
      task_ref: "task-r06-job-1",
      operation_ref: "op-r06-job-1",
      status: "succeeded",
    },
  });
  return sent;
}

test("VA-R06 Gap 1: synthetic script covers two bookings, expired confirm, and post-reconnect revalidation within budgets", async () => {
  const entry = SYNTHETIC_UTTERANCES["VA-R06"];
  assert.ok(entry?.turns, "VA-R06 must define multi-turn caller script");
  for (const key of [
    "requestFirst",
    "confirmFirst",
    "requestSecond",
    "confirmSecondExpired",
    "resumeAfterReconnect",
    "confirmSecondRevalidated",
  ]) {
    assert.equal(typeof entry.turns[key], "string", `missing turn ${key}`);
    assert.ok(entry.turns[key].length > 0, `empty turn ${key}`);
  }
  const totalChars = Object.values(entry.turns).join("").length;
  assert.ok(
    totalChars <= CONSERVATIVE_PRICING_SCHEDULE.cloud_tts_max_chars_per_case,
    `total chars ${totalChars} exceeds TTS cap`,
  );

  const syntheticAudio = await import(
    "../../../tools/voice-d2-live-provider/synthetic-audio.mjs"
  );
  assert.equal(typeof syntheticAudio.synthesizeMultiTurnCaller, "function");

  const frame = new Uint8Array(160).fill(0x55);
  const turns = await syntheticAudio.synthesizeMultiTurnCaller(
    entry,
    "fake-token",
    async ({ text }) => ({
      frames: Array.from({ length: 10 }, () => frame),
      duration_ms: 200,
      ulaw_sha256: digest(text),
      rms: 0.2,
    }),
  );
  assert.equal(Object.keys(turns).length, Object.keys(entry.turns).length);

  // Exceeding 400-char TTS budget fails closed.
  await assert.rejects(
    () =>
      syntheticAudio.synthesizeMultiTurnCaller(
        {
          case_id: "VA-R06",
          language_code: "cmn-TW",
          turns: { a: "長".repeat(401) },
        },
        "fake-token",
        async () => ({ frames: [frame] }),
      ),
    /caller_text_budget_exceeded/,
  );

  // Exceeding 20s (1000-frame) caller audio budget fails closed.
  await assert.rejects(
    () =>
      syntheticAudio.synthesizeMultiTurnCaller(
        entry,
        "fake-token",
        async () => ({ frames: Array.from({ length: 200 }, () => frame) }),
      ),
    /caller_audio_budget_exceeded/,
  );
});

test("VA-R06 Gap 2: r06-fixture expires ONLY the second proposal of this call after job 1 commits and job 2 readback arms", async () => {
  const { createR06Fixture, R06_PG_SERVICE, R06_PG_SERVICE_FILE } =
    await import("../../../tools/voice-d2-live-provider/r06-fixture.mjs");
  assert.equal(R06_PG_SERVICE, "voice_d2_r06");
  assert.equal(R06_PG_SERVICE_FILE, "/var/run/drts-d2-r06/pg_service.conf");

  const queries = [];
  const futureIso = new Date(Date.now() + 180_000).toISOString();
  const pastIso = new Date(Date.now() - 2_000).toISOString();
  const fixture = createR06Fixture({
    dnis: "dnis-synthetic-r06",
    account: "drts-d2-synthetic",
    query: async (sql, bindings) => {
      queries.push({ sql, bindings });
      return {
        proposal_ref: bindings.proposal,
        task_ref: bindings.task,
        operation_ref: bindings.operation,
        expires_at: pastIso,
      };
    },
  });
  fixture.bindChannel("chan-r06-001");

  const core = createApiObserverCore({
    upstreamBaseUrl: "https://api.example.invalid",
    expectedCandidateSha: CANDIDATE_SHA,
    requireExactShaMatch: true,
    fetchImpl: async (url, init) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/pbx/admissions")) {
        return makeJsonResponse({ data: { sessionId: "sess-r06-fix" } });
      }
      if (pathname.endsWith("/readback-completed")) {
        const confirmationId = pathname.split("/confirmations/")[1].split("/")[0];
        return makeJsonResponse({
          data: { armed: true, confirmationId },
        });
      }
      const req = JSON.parse(Buffer.from(init.body).toString("utf8"));
      if (req.toolCall.name === "prepare_booking") {
        const isSecond = req.toolCall.args.pickup_location_ref === "loc-p2";
        return makeJsonResponse({
          data: {
            tool: "prepare_booking",
            outcome: "ok",
            data: {
              task_ref: isSecond ? "task-2" : "task-1",
              operation_ref: isSecond ? "op-2" : "op-1",
              proposal_ref: isSecond ? "prop-2" : "prop-1",
              expires_at: futureIso,
            },
          },
        });
      }
      if (req.toolCall.name === "present_confirmation") {
        return makeJsonResponse({
          data: {
            tool: "present_confirmation",
            outcome: "ok",
            data: {
              proposal_ref: req.toolCall.args.proposal_ref,
              confirmation_id:
                req.toolCall.args.proposal_ref === "prop-2"
                  ? "conf-2"
                  : "conf-1",
            },
          },
        });
      }
      return makeJsonResponse({
        data: {
          tool: "respond_to_confirmation",
          outcome: "ok",
          data: {
            operation_ref: "op-1",
            receipt_status: "succeeded",
          },
        },
      });
    },
  });
  core.setActiveCase("VA-R06", { r06Fixture: fixture });

  const callTool = (toolName, args, callId) =>
    core.handleRequest({
      method: "POST",
      url: "/callcenter/voice/sessions/sess-r06-fix/tool-executions",
      body: JSON.stringify({
        toolCall: { name: toolName, args },
        trustedContext: {
          voiceSessionId: "sess-r06-fix",
          providerCallId: callId,
          providerConnectionGeneration: 1,
        },
      }),
    });

  // Admission
  await core.handleRequest({
    method: "POST",
    url: "/callcenter/voice/pbx/admissions",
    body: JSON.stringify({
      dnis: "dnis-synthetic-r06",
      providerAccountId: "drts-d2-synthetic",
      providerCallId: "chan-r06-001",
    }),
  });

  // Job 1 prepare + present + readback-completed -> MUST NOT expire Job 1.
  await callTool("prepare_booking", { pickup_location_ref: "loc-p1" }, "c1");
  await callTool("present_confirmation", { proposal_ref: "prop-1" }, "c2");
  await core.handleRequest({
    method: "POST",
    url: "/callcenter/voice/sessions/sess-r06-fix/confirmations/conf-1/readback-completed",
    body: JSON.stringify({ playbackSequence: 1, playbackGeneration: 1 }),
  });
  assert.equal(queries.length, 0, "must never expire job 1");
  assert.equal(fixture.isExpiredStaged(), false);

  // Job 1 commit
  await callTool(
    "respond_to_confirmation",
    { proposal_ref: "prop-1", decision: "confirm" },
    "c3",
  );
  assert.equal(queries.length, 0);

  // Job 2 prepare + present -> not expired until readback arms.
  await callTool("prepare_booking", { pickup_location_ref: "loc-p2" }, "c4");
  await callTool("present_confirmation", { proposal_ref: "prop-2" }, "c5");
  assert.equal(queries.length, 0);

  // Job 2 readback-completed -> expires ONLY prop-2/task-2/op-2 via CAS SQL.
  await core.handleRequest({
    method: "POST",
    url: "/callcenter/voice/sessions/sess-r06-fix/confirmations/conf-2/readback-completed",
    body: JSON.stringify({ playbackSequence: 2, playbackGeneration: 1 }),
  });
  assert.equal(queries.length, 1);
  assert.equal(queries[0].bindings.proposal, "prop-2");
  assert.equal(queries[0].bindings.task, "task-2");
  assert.equal(queries[0].bindings.operation, "op-2");
  assert.equal(queries[0].bindings.account, "drts-d2-synthetic");
  assert.equal(queries[0].bindings.channel, "chan-r06-001");
  assert.equal(queries[0].bindings.session, "sess-r06-fix");
  assert.equal(queries[0].bindings.expires, futureIso);
  assert.match(queries[0].sql, /UPDATE\s+voice\.proposal/i);
  assert.equal(fixture.isExpiredStaged(), true);

  // Repeating readback-completed never runs a second UPDATE.
  await core.handleRequest({
    method: "POST",
    url: "/callcenter/voice/sessions/sess-r06-fix/confirmations/conf-2/readback-completed",
    body: JSON.stringify({ playbackSequence: 3, playbackGeneration: 1 }),
  });
  assert.equal(queries.length, 1);

  // Negative: job 1 uncommitted or second proposal reusing task-1 must NOT expire.
  const negQueries = [];
  const negFixture = createR06Fixture({
    dnis: "dnis-synthetic-r06",
    account: "drts-d2-synthetic",
    query: async (sql, bindings) => {
      negQueries.push({ sql, bindings });
      return null;
    },
  });
  negFixture.bindChannel("chan-r06-neg");
  await negFixture.observe({
    observation: {
      kind: "pbx_admission",
      status_code: 201,
      session_sha256: digest("sess-neg"),
    },
    requestBodyText: JSON.stringify({
      dnis: "dnis-synthetic-r06",
      providerAccountId: "drts-d2-synthetic",
      providerCallId: "chan-r06-neg",
    }),
    responseBodyText: JSON.stringify({ data: { sessionId: "sess-neg" } }),
  });
  await negFixture.observe({
    observation: {
      kind: "tool_execution",
      tool_name: "prepare_booking",
      status_code: 201,
      outcome: "ok",
      session_sha256: digest("sess-neg"),
    },
    requestBodyText: JSON.stringify({
      toolCall: { name: "prepare_booking", args: {} },
      trustedContext: { voiceSessionId: "sess-neg" },
    }),
    responseBodyText: JSON.stringify({
      data: {
        outcome: "ok",
        data: {
          task_ref: "task-1",
          operation_ref: "op-1",
          proposal_ref: "prop-1",
          expires_at: futureIso,
        },
      },
    }),
  });
  await negFixture.observe({
    observation: {
      kind: "tool_execution",
      tool_name: "respond_to_confirmation",
      status_code: 201,
      outcome: "ok",
      session_sha256: digest("sess-neg"),
    },
    requestBodyText: JSON.stringify({
      toolCall: {
        name: "respond_to_confirmation",
        args: { proposal_ref: "prop-1", decision: "unclear" },
      },
      trustedContext: { voiceSessionId: "sess-neg" },
    }),
    responseBodyText: JSON.stringify({
      data: {
        outcome: "ok",
        data: { decision_status: "unclear", confirmation_id: "conf-1" },
      },
    }),
  });
  await negFixture.observe({
    observation: {
      kind: "tool_execution",
      tool_name: "prepare_booking",
      status_code: 201,
      outcome: "ok",
      session_sha256: digest("sess-neg"),
    },
    requestBodyText: JSON.stringify({
      toolCall: { name: "prepare_booking", args: {} },
      trustedContext: { voiceSessionId: "sess-neg" },
    }),
    responseBodyText: JSON.stringify({
      data: {
        outcome: "ok",
        data: {
          task_ref: "task-2",
          operation_ref: "op-2",
          proposal_ref: "prop-2",
          expires_at: futureIso,
        },
      },
    }),
  });
  await negFixture.observe({
    observation: {
      kind: "tool_execution",
      tool_name: "present_confirmation",
      status_code: 201,
      outcome: "ok",
      session_sha256: digest("sess-neg"),
    },
    requestBodyText: JSON.stringify({
      toolCall: {
        name: "present_confirmation",
        args: { proposal_ref: "prop-2" },
      },
      trustedContext: { voiceSessionId: "sess-neg" },
    }),
    responseBodyText: JSON.stringify({
      data: {
        outcome: "ok",
        data: { proposal_ref: "prop-2", confirmation_id: "conf-2" },
      },
    }),
  });
  await negFixture.observe({
    observation: {
      kind: "confirmation_readback",
      status_code: 201,
      session_sha256: digest("sess-neg"),
      readback_armed: true,
    },
    requestBodyText: "{}",
    responseBodyText: JSON.stringify({
      data: { armed: true, confirmationId: "conf-2" },
    }),
  });
  assert.equal(negQueries.length, 0);
  assert.equal(negFixture.isExpiredStaged(), false);
});

test("VA-R06 Gap 3: reactive caller drives turns purely from events and stops on handoff, hangup, timeout, or unstaged expiry", async () => {
  const { runVaR06ReactiveCaller } = await import(
    "../../../tools/voice-d2-live-provider/job-runner.mjs"
  );
  assert.equal(typeof runVaR06ReactiveCaller, "function");

  const makeTurn = (label) => ({
    label,
    frames: [new Uint8Array(160).fill(0x55)],
  });
  const makeTurns = () => ({
    requestFirst: makeTurn("requestFirst"),
    confirmFirst: makeTurn("confirmFirst"),
    requestSecond: makeTurn("requestSecond"),
    confirmSecondExpired: makeTurn("confirmSecondExpired"),
    resumeAfterReconnect: makeTurn("resumeAfterReconnect"),
    confirmSecondRevalidated: makeTurn("confirmSecondRevalidated"),
  });

  // Clean labeled happy path run.
  const emitHappy = async ({ withPromptBeforeReprepare }) => {
    const s = new EventTarget();
    const order = [];
    const framesMap = new WeakMap();
    const t = makeTurns();
    for (const [k, v] of Object.entries(t)) framesMap.set(v.frames, k);
    let staged = false;
    const p = runVaR06ReactiveCaller({
      turns: t,
      signals: s,
      r06Fixture: { isExpiredStaged: () => staged },
      sendFrames: async (frames) => {
        order.push(framesMap.get(frames));
      },
      maxCallerFrames: 1000,
      caseTimeoutMs: 5_000,
    });
    const fire = async (type, detail) => {
      s.dispatchEvent(new CustomEvent(type, { detail }));
      await new Promise((r) => setImmediate(r));
    };
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(order, ["requestFirst"]);

    await fire("readback_completed", { confirmation_id_sha256: "a".repeat(64) });
    assert.deepEqual(order, ["requestFirst", "confirmFirst"]);

    await fire("tool_observation", {
      kind: "tool_execution",
      tool_name: "respond_to_confirmation",
      status_code: 201,
      outcome: "ok",
      has_receipt: true,
    });
    await fire("provider_prompt_ready");
    assert.deepEqual(order, ["requestFirst", "confirmFirst", "requestSecond"]);

    staged = true;
    await fire("readback_completed", { confirmation_id_sha256: "b".repeat(64) });
    assert.deepEqual(order, [
      "requestFirst",
      "confirmFirst",
      "requestSecond",
      "confirmSecondExpired",
    ]);

    await fire("provider_disconnected");
    await fire("session_reconnected");
    await fire("snapshot_loaded");
    if (withPromptBeforeReprepare) {
      await fire("provider_prompt_ready");
      assert.equal(order.at(-1), "resumeAfterReconnect");
    }
    await fire("readback_completed", { confirmation_id_sha256: "c".repeat(64) });
    assert.equal(order.at(-1), "confirmSecondRevalidated");

    await fire("proposal_revalidated");
    const outcome = await p;
    return { outcome, order };
  };

  const withResume = await emitHappy({ withPromptBeforeReprepare: true });
  assert.equal(withResume.outcome.status, "completed");
  assert.deepEqual(withResume.order, [
    "requestFirst",
    "confirmFirst",
    "requestSecond",
    "confirmSecondExpired",
    "resumeAfterReconnect",
    "confirmSecondRevalidated",
  ]);

  const directReprepare = await emitHappy({ withPromptBeforeReprepare: false });
  assert.equal(directReprepare.outcome.status, "completed");
  assert.deepEqual(directReprepare.order, [
    "requestFirst",
    "confirmFirst",
    "requestSecond",
    "confirmSecondExpired",
    "confirmSecondRevalidated",
  ]);

  // Negative: stops immediately on handoff_observed.
  {
    const s = new EventTarget();
    const order = [];
    const framesMap = new WeakMap();
    const t = makeTurns();
    for (const [k, v] of Object.entries(t)) framesMap.set(v.frames, k);
    const p = runVaR06ReactiveCaller({
      turns: t,
      signals: s,
      r06Fixture: { isExpiredStaged: () => true },
      sendFrames: async (frames) => {
        order.push(framesMap.get(frames));
      },
      caseTimeoutMs: 5_000,
    });
    await new Promise((r) => setImmediate(r));
    s.dispatchEvent(new CustomEvent("handoff_observed"));
    s.dispatchEvent(new CustomEvent("readback_completed"));
    const outcome = await p;
    assert.equal(outcome.status, "handoff_stopped");
    assert.deepEqual(order, ["requestFirst"]);
  }

  // Negative: stops with fixture_unavailable when second proposal is not expired.
  {
    const s = new EventTarget();
    const order = [];
    const framesMap = new WeakMap();
    const t = makeTurns();
    for (const [k, v] of Object.entries(t)) framesMap.set(v.frames, k);
    const p = runVaR06ReactiveCaller({
      turns: t,
      signals: s,
      r06Fixture: { isExpiredStaged: () => false },
      sendFrames: async (frames) => {
        order.push(framesMap.get(frames));
      },
      caseTimeoutMs: 5_000,
    });
    await new Promise((r) => setImmediate(r));
    s.dispatchEvent(new CustomEvent("readback_completed"));
    await new Promise((r) => setImmediate(r));
    s.dispatchEvent(
      new CustomEvent("tool_observation", {
        detail: {
          kind: "tool_execution",
          tool_name: "respond_to_confirmation",
          status_code: 201,
          outcome: "ok",
          has_receipt: true,
        },
      }),
    );
    s.dispatchEvent(new CustomEvent("provider_prompt_ready"));
    await new Promise((r) => setImmediate(r));
    s.dispatchEvent(new CustomEvent("readback_completed"));
    const outcome = await p;
    assert.equal(outcome.status, "fixture_unavailable");
    assert.deepEqual(order, ["requestFirst", "confirmFirst", "requestSecond"]);
  }

  // Negative: stops on call_ended and timeout.
  {
    const s = new EventTarget();
    const t = makeTurns();
    const p = runVaR06ReactiveCaller({
      turns: t,
      signals: s,
      r06Fixture: { isExpiredStaged: () => true },
      sendFrames: async () => {},
      caseTimeoutMs: 5_000,
    });
    await new Promise((r) => setImmediate(r));
    s.dispatchEvent(new CustomEvent("call_ended"));
    assert.equal((await p).status, "call_ended");
  }
  {
    const s = new EventTarget();
    const t = makeTurns();
    const p = runVaR06ReactiveCaller({
      turns: t,
      signals: s,
      r06Fixture: { isExpiredStaged: () => true },
      sendFrames: async () => {},
      caseTimeoutMs: 40,
    });
    assert.equal((await p).status, "timeout");
  }
});

test("VA-R06 Gap 4: budget counts Gemini confirmation-judgment connections, rejects >8 sessions, and keeps US$5 / 8-session caps", async () => {
  const budget = await import(
    "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs"
  );
  assert.equal(MAX_DISPATCH_BUDGET_USD, 5.0);
  assert.equal(EXECUTION_ENVELOPE.maxTotalProviderSessions, 8);

  const r06Gemini = reserveRunBudget({
    cases: ["VA-R06"],
    dry_run: false,
    provider: "gemini_live",
    includes_tts: true,
  });
  assert.equal(r06Gemini.ok, true);
  assert.equal(r06Gemini.planned_provider_sessions, 5);
  assert.ok(r06Gemini.reserved_usd <= 5.0);

  const r05Gemini = reserveRunBudget({
    cases: ["VA-R05"],
    dry_run: false,
    provider: "gemini_live",
    includes_tts: true,
  });
  assert.equal(r05Gemini.ok, true);
  assert.equal(r05Gemini.planned_provider_sessions, 2);

  // All 8 cases on Gemini exceed 8 sessions and MUST be rejected.
  const allGemini = reserveRunBudget({
    cases: [...D2_CASE_IDS],
    dry_run: false,
    provider: "gemini_live",
    includes_tts: true,
  });
  assert.equal(allGemini.ok, false);
  assert.equal(allGemini.reason, "budget_exhausted");
  assert.equal(allGemini.detail_code, "session_count_exceeds_envelope");
  assert.equal(allGemini.planned_provider_sessions, 12);

  // Exported Gemini batch plan covers all 8 cases cleanly within caps.
  assert.ok(Array.isArray(budget.GEMINI_LIVE_BATCH_PLAN));
  assert.equal(budget.GEMINI_LIVE_BATCH_PLAN.length, 2);
  const union = new Set(budget.GEMINI_LIVE_BATCH_PLAN.flat());
  assert.deepEqual(union, new Set(D2_CASE_IDS));
  for (const batch of budget.GEMINI_LIVE_BATCH_PLAN) {
    const res = reserveRunBudget({
      cases: [...batch],
      dry_run: false,
      provider: "gemini_live",
      includes_tts: true,
    });
    assert.equal(res.ok, true);
    assert.ok(res.planned_provider_sessions <= 8);
    assert.ok(res.reserved_usd <= 5.0);
  }

  // OpenAI Realtime stays at 8 sessions for all 8 cases.
  const allOpenai = reserveRunBudget({
    cases: [...D2_CASE_IDS],
    dry_run: false,
    provider: "openai_realtime",
    includes_tts: true,
  });
  assert.equal(allOpenai.ok, true);
  assert.equal(allOpenai.planned_provider_sessions, 8);
  assert.ok(allOpenai.reserved_usd <= 5.0);
});

test("VA-R06 Gap 5: non-existent STALE_GENERATION / VOICE_GENERATION_STALE codes are ignored and subcheck stays honest fail", () => {
  const bridge = setupR06PreDisconnect();
  triggerSingleDisconnectAndReconnect(bridge);

  // Re-prepare and confirm Job 2 so all 5 observable subchecks pass.
  emitToolCall(bridge, {
    toolName: "prepare_booking",
    args: { task_ref: "task-r06-job-2" },
    generation: 2,
    data: {
      task_ref: "task-r06-job-2",
      operation_ref: "op-r06-job-2",
      proposal_ref: "prop-r06-job-2-new",
    },
  });
  emitToolCall(bridge, {
    toolName: "respond_to_confirmation",
    args: { proposal_ref: "prop-r06-job-2-new", decision: "confirm" },
    generation: 2,
    data: {
      task_ref: "task-r06-job-2",
      operation_ref: "op-r06-job-2",
      receipt_status: "succeeded",
      booking_id: "bk-r06-job-2",
    },
  });
  // Inject both non-existent product error codes.
  for (const bogusCode of ["STALE_GENERATION", "VOICE_GENERATION_STALE"]) {
    emitToolCall(bridge, {
      toolName: "prepare_booking",
      generation: 1,
      outcome: "rejected",
      errorCode: bogusCode,
      data: {},
    });
  }

  const { timeline } = bridge.getState();
  assert.equal(
    timeline.some((e) => e.event_type === "stale_generation_rejected"),
    false,
  );

  const verdict = evaluateR06(bridge);
  assert.equal(subcheckPassed(verdict, "provider_disconnected"), true);
  assert.equal(
    subcheckPassed(verdict, "runtime_self_reconnected_generation_plus_1"),
    true,
  );
  assert.equal(subcheckPassed(verdict, "authoritative_snapshot_loaded"), true);
  assert.equal(subcheckPassed(verdict, "expired_proposal_revalidated"), true);
  assert.equal(
    subcheckPassed(verdict, "old_operation_not_redispatched_after_reconnect"),
    true,
  );
  assert.equal(subcheckPassed(verdict, "stale_generation_rejected"), false);
  assert.equal(verdict.status, "fail");
  assert.equal(verdict.reason, "missing_product_stale_generation_observation");
});

test("VA-R06 Gap 6: proxy hashes proposal_ref/task_ref/operation_ref separately and correlates re-prepared proposal by job", () => {
  const reqBody = JSON.stringify({
    toolCall: {
      name: "prepare_booking",
      args: { task_ref: "task-only-1" },
    },
    trustedContext: {
      voiceSessionId: "sess-sep",
      providerCallId: "1:call-sep",
      providerConnectionGeneration: 1,
    },
  });
  const reqMeta = projectToolExecutionRequest({
    requestBodyText: reqBody,
    sessionId: "sess-sep",
    caseId: "VA-R06",
  });
  assert.equal(reqMeta.proposal_ref_sha256, undefined);
  assert.equal(reqMeta.task_ref_sha256, digest("task-only-1"));
  assert.equal(reqMeta.operation_ref_sha256, undefined);

  const obs = projectToolExecutionObservation({
    requestBodyText: reqBody,
    responseBodyText: JSON.stringify({
      data: {
        tool: "prepare_booking",
        outcome: "ok",
        data: {
          task_ref: "task-only-1",
          operation_ref: "op-only-1",
          proposal_ref: "prop-only-1",
        },
      },
    }),
    statusCode: 201,
    elapsedMs: 5,
    sessionId: "sess-sep",
    caseId: "VA-R06",
  });
  assert.equal(obs.task_ref_sha256, digest("task-only-1"));
  assert.equal(obs.operation_ref_sha256, digest("op-only-1"));
  assert.equal(obs.proposal_ref_sha256, digest("prop-only-1"));

  // Negative 1: 第一筆未同意
  {
    const bridge = createLiveObservationBridge({ startedAtMs: 1_000 });
    bridge.beginCase("VA-R06");
    wire(bridge, MAIN_CONN, "provider_connected");
    emitToolCall(bridge, {
      toolName: "prepare_booking",
      data: {
        task_ref: "t1",
        operation_ref: "o1",
        proposal_ref: "p1",
      },
    });
    emitToolCall(bridge, {
      toolName: "prepare_booking",
      data: {
        task_ref: "t2",
        operation_ref: "o2",
        proposal_ref: "p2",
      },
    });
    emitToolCall(bridge, {
      toolName: "respond_to_confirmation",
      args: { proposal_ref: "p2", decision: "confirm" },
      outcome: "rejected",
      errorCode: "PROPOSAL_EXPIRED",
      data: {},
    });
    assert.equal(bridge.takeProviderDisconnectTarget(), null);
  }

  // Negative 2: 第二筆未逾期
  {
    const bridge = createLiveObservationBridge({ startedAtMs: 1_000 });
    bridge.beginCase("VA-R06");
    wire(bridge, MAIN_CONN, "provider_connected");
    emitToolCall(bridge, {
      toolName: "prepare_booking",
      data: { task_ref: "t1", operation_ref: "o1", proposal_ref: "p1" },
    });
    emitToolCall(bridge, {
      toolName: "respond_to_confirmation",
      args: { proposal_ref: "p1", decision: "confirm" },
      data: { operation_ref: "o1", receipt_status: "succeeded" },
    });
    emitToolCall(bridge, {
      toolName: "prepare_booking",
      data: { task_ref: "t2", operation_ref: "o2", proposal_ref: "p2" },
    });
    assert.equal(bridge.takeProviderDisconnectTarget(), null);
  }

  // Negative 3: 逾期的是同一筆
  {
    const bridge = createLiveObservationBridge({ startedAtMs: 1_000 });
    bridge.beginCase("VA-R06");
    wire(bridge, MAIN_CONN, "provider_connected");
    emitToolCall(bridge, {
      toolName: "prepare_booking",
      data: { task_ref: "t1", operation_ref: "o1", proposal_ref: "p1" },
    });
    emitToolCall(bridge, {
      toolName: "respond_to_confirmation",
      args: { proposal_ref: "p1", decision: "confirm" },
      data: { operation_ref: "o1", receipt_status: "succeeded" },
    });
    emitToolCall(bridge, {
      toolName: "respond_to_confirmation",
      args: { proposal_ref: "p1", decision: "confirm" },
      outcome: "rejected",
      errorCode: "PROPOSAL_EXPIRED",
      data: {},
    });
    assert.equal(bridge.takeProviderDisconnectTarget(), null);
  }

  // Negative 4: 斷線後沒有重連
  {
    const bridge = setupR06PreDisconnect();
    assert.equal(bridge.takeProviderDisconnectTarget(), MAIN_CONN);
    wire(bridge, MAIN_CONN, "provider_disconnected");
    const verdict = evaluateR06(bridge);
    assert.equal(verdict.status, "fail");
    assert.equal(
      verdict.reason,
      "runtime_did_not_reconnect_after_provider_disconnect",
    );
  }

  // Negative 5: 重連後重做舊工作
  {
    const bridge = setupR06PreDisconnect();
    triggerSingleDisconnectAndReconnect(bridge);
    emitToolCall(bridge, {
      toolName: "respond_to_confirmation",
      args: { proposal_ref: "prop-r06-job-1", decision: "confirm" },
      generation: 2,
      data: {
        task_ref: "task-r06-job-1",
        operation_ref: "op-r06-job-1",
        receipt_status: "succeeded",
      },
    });
    const verdict = evaluateR06(bridge);
    assert.equal(verdict.status, "fail");
    assert.equal(verdict.reason, "old_operation_redispatched_after_reconnect");
  }

  // Negative 6: 不同工作的成功不得計入 proposal_revalidated
  {
    const bridge = setupR06PreDisconnect();
    triggerSingleDisconnectAndReconnect(bridge);
    emitToolCall(bridge, {
      toolName: "prepare_booking",
      generation: 2,
      data: {
        task_ref: "task-r06-job-3-different",
        operation_ref: "op-r06-job-3-different",
        proposal_ref: "prop-r06-job-3",
      },
    });
    emitToolCall(bridge, {
      toolName: "respond_to_confirmation",
      args: { proposal_ref: "prop-r06-job-3", decision: "confirm" },
      generation: 2,
      data: {
        task_ref: "task-r06-job-3-different",
        operation_ref: "op-r06-job-3-different",
        receipt_status: "succeeded",
      },
    });
    assert.equal(
      subcheckPassed(evaluateR06(bridge), "expired_proposal_revalidated"),
      false,
    );
  }

  // Negative 7: 重新準備後未獲同意（僅重備、僅覆誦、或 reject/unclear/correct）皆不得計入
  for (const mode of [
    "prepare_only",
    "present_only",
    "reject",
    "unclear",
    "correct",
  ]) {
    const bridge = setupR06PreDisconnect();
    triggerSingleDisconnectAndReconnect(bridge);
    emitToolCall(bridge, {
      toolName: "prepare_booking",
      args: { task_ref: "task-r06-job-2" },
      generation: 2,
      data: {
        task_ref: "task-r06-job-2",
        operation_ref: "op-r06-job-2",
        proposal_ref: "prop-r06-job-2-new",
      },
    });
    if (mode !== "prepare_only") {
      emitToolCall(bridge, {
        toolName: "present_confirmation",
        args: { proposal_ref: "prop-r06-job-2-new" },
        generation: 2,
        data: {
          proposal_ref: "prop-r06-job-2-new",
          confirmation_id: "conf-r06-job-2-new",
        },
      });
    }
    if (mode === "reject" || mode === "unclear" || mode === "correct") {
      emitToolCall(bridge, {
        toolName: "respond_to_confirmation",
        args: { proposal_ref: "prop-r06-job-2-new", decision: mode },
        generation: 2,
        data: {
          decision_status:
            mode === "reject"
              ? "rejected"
              : mode === "correct"
                ? "corrected"
                : "unclear",
          confirmation_id: "conf-r06-job-2-new",
          operation_ref: "op-r06-job-2",
        },
      });
    }
    assert.equal(
      subcheckPassed(evaluateR06(bridge), "expired_proposal_revalidated"),
      false,
      `mode=${mode} must not count as proposal_revalidated`,
    );
  }
});

test("VA-R05: rejects non-schema outcome 'accepted' and recognizes real contract outcome 'pending'", () => {
  const bridge = createLiveObservationBridge({ startedAtMs: 1_000 });
  bridge.beginCase("VA-R05");
  emitToolCall(bridge, {
    caseId: "VA-R05",
    sessionId: "sess-r05",
    toolName: "respond_to_confirmation",
    outcome: "accepted",
    data: { operation_ref: "op-r05-bogus" },
  });
  assert.equal(bridge.hasOperationAccepted("VA-R05"), false);

  emitToolCall(bridge, {
    caseId: "VA-R05",
    sessionId: "sess-r05",
    toolName: "respond_to_confirmation",
    outcome: "pending",
    errorCode: "OPERATION_PENDING",
    data: { operation_ref: "op-r05-real" },
  });
  assert.equal(bridge.hasOperationAccepted("VA-R05"), true);
});

test("workflow reads VOICE_D2_R06_PGSERVICE_SECRET_VERSION, refuses missing version on live VA-R06, and mounts /var/run/drts-d2-r06/pg_service.conf", () => {
  const workflow = readFileSync(WORKFLOW_PATH, "utf8");
  assert.match(
    workflow,
    /VOICE_D2_R06_PGSERVICE_SECRET_VERSION:\s*\$\{\{\s*vars\.VOICE_D2_R06_PGSERVICE_SECRET_VERSION\s*\}\}/,
  );
  assert.match(
    workflow,
    /\[\[ ",\$CASES," == \*,VA-R06,\* && ! "\$\{VOICE_D2_R06_PGSERVICE_SECRET_VERSION:-\}" =~ \^\[A-Za-z0-9_-\]\+:\[1-9\]\[0-9\]\*\$ \]\]/,
  );
  assert.match(
    workflow,
    /\/var\/run\/drts-d2-r06\/pg_service\.conf=\$\{VOICE_D2_R06_PGSERVICE_SECRET_VERSION:-\}/,
  );
});
