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
import {
  AriLoopbackProtocolCore,
} from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import {
  createVaR06SignalRouter,
  requestProviderDisconnect,
  runVaR06ReactiveCaller,
  sendAbortableAudioFrames,
} from "../../../tools/voice-d2-live-provider/job-runner.mjs";
import { createLiveObservationBridge } from "../../../tools/voice-d2-live-provider/live-observation-bridge.mjs";
import { D2_CASE_IDS } from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import { createR06Fixture } from "../../../tools/voice-d2-live-provider/r06-fixture.mjs";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import {
  computeUlawRms,
  countTrailingQuietFrames,
  ensureTrailingSilenceFrames,
  linear16SampleToUlaw,
  MIN_TRAILING_SILENCE_FRAMES,
  QUIET_FRAME_RMS_THRESHOLD,
  SYNTHETIC_UTTERANCES,
  synthesizeMultiTurnCaller,
} from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";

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

function estimateProductReadbackMs(text) {
  let syllables = 0;
  let pauses = 0;
  for (const [part] of text.matchAll(/\d+|[a-z]+|\s+|\S/giu)) {
    if (/^\d/.test(part))
      syllables += part.length * 2 - (part.length > 4 ? 0 : 1);
    else if (/^[a-z]/i.test(part))
      syllables +=
        part.length > 2 && /[a-z]/.test(part)
          ? Math.ceil(part.length / 2)
          : part.length;
    else if (/^\s/.test(part)) pauses += 60;
    else if (/[。？！；?!;…]/u.test(part)) pauses += 600;
    else if (/[，、：（）／,:()/]/u.test(part)) pauses += 250;
    else syllables += 1;
  }
  return syllables * 230 + pauses;
}

function hanSyllables(text) {
  return [...text].filter((c) => /\p{Script=Han}/u.test(c)).length;
}

function makeLoudFrame() {
  const frame = new Uint8Array(160);
  for (let i = 0; i < 160; i += 1) {
    frame[i] = linear16SampleToUlaw(
      Math.round(12_000 * Math.sin((2 * Math.PI * 440 * i) / 8_000)),
    );
  }
  return frame;
}

test("VA-R06 Gap 1 (F1+F2): shortened script fits 20s cap at realistic speeds WITH 400ms trailing silence per turn", async () => {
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
  assert.equal(EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds, 20);
  assert.ok(MIN_TRAILING_SILENCE_FRAMES >= 15, "must exceed worker 300ms gate");

  const loudFrame = makeLoudFrame();
  assert.ok(computeUlawRms(loudFrame) > 0.1);

  // ensureTrailingSilenceFrames does not mutate input and pads to >=20 quiet frames.
  const rawTurn = [loudFrame, loudFrame];
  const paddedTurn = ensureTrailingSilenceFrames(rawTurn);
  assert.equal(rawTurn.length, 2);
  assert.equal(paddedTurn.length, 2 + MIN_TRAILING_SILENCE_FRAMES);
  assert.ok(countTrailingQuietFrames(paddedTurn) >= MIN_TRAILING_SILENCE_FRAMES);
  for (const f of paddedTurn.slice(-MIN_TRAILING_SILENCE_FRAMES)) {
    assert.ok(computeUlawRms(f) < QUIET_FRAME_RMS_THRESHOLD);
  }

  // Realistic speed #1: product's own conservative estimateReadbackMs (230ms/syll + 600ms pause).
  const conservativeTurns = await synthesizeMultiTurnCaller(
    entry,
    "fake-token",
    async ({ text }) => {
      const count = Math.ceil(estimateProductReadbackMs(text) / 20);
      return {
        frames: Array.from({ length: count }, () => loudFrame),
        duration_ms: count * 20,
        ulaw_sha256: digest(text),
        rms: computeUlawRms(loudFrame),
      };
    },
  );
  const conservativeFrames = Object.values(conservativeTurns).reduce(
    (sum, t) => sum + t.frames.length,
    0,
  );
  assert.ok(
    conservativeFrames <= 1000,
    `conservative estimate + trailing silence (${conservativeFrames} frames) must fit 1000-frame cap`,
  );
  for (const [k, t] of Object.entries(conservativeTurns)) {
    assert.ok(
      countTrailingQuietFrames(t.frames) >= MIN_TRAILING_SILENCE_FRAMES,
      `turn ${k} missing trailing silence`,
    );
  }

  // Realistic speed #2: 5.0 Han syll/s + 150ms per punctuation.
  const normalTurns = await synthesizeMultiTurnCaller(
    entry,
    "fake-token",
    async ({ text }) => {
      const syll = hanSyllables(text);
      const durMs = (syll / 5.0) * 1000 + 150 * (text.length - syll);
      const count = Math.ceil(durMs / 20);
      return {
        frames: Array.from({ length: count }, () => loudFrame),
        duration_ms: count * 20,
        ulaw_sha256: digest(text),
        rms: computeUlawRms(loudFrame),
      };
    },
  );
  const normalFrames = Object.values(normalTurns).reduce(
    (sum, t) => sum + t.frames.length,
    0,
  );
  assert.ok(
    normalFrames <= 900,
    `normal speed + trailing silence (${normalFrames} frames) should keep >=2s headroom`,
  );

  // Exceeding 400-char TTS budget fails closed.
  await assert.rejects(
    () =>
      synthesizeMultiTurnCaller(
        {
          case_id: "VA-R06",
          language_code: "cmn-TW",
          turns: { a: "長".repeat(401) },
        },
        "fake-token",
        async () => ({ frames: [loudFrame] }),
      ),
    /caller_text_budget_exceeded/,
  );

  // Exceeding 20s (1000-frame) caller audio budget fails closed (including trailing silence).
  await assert.rejects(
    () =>
      synthesizeMultiTurnCaller(entry, "fake-token", async () => ({
        frames: Array.from({ length: 160 }, () => loudFrame),
      })),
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

test("VA-R06 Gap 3 (F3+F4+F5): reactive caller buffers mid-turn events, aborts immediately on stop, enforces 60s+60s per-session timeouts, and routes prompts separately from readbacks", async () => {
  const makeTurn = (label, frameCount = 2) => ({
    label,
    frames: Array.from({ length: frameCount }, () => makeLoudFrame()),
  });
  const makeTurns = (frameCount = 2) => ({
    requestFirst: makeTurn("requestFirst", frameCount),
    confirmFirst: makeTurn("confirmFirst", frameCount),
    requestSecond: makeTurn("requestSecond", frameCount),
    confirmSecondExpired: makeTurn("confirmSecondExpired", frameCount),
    resumeAfterReconnect: makeTurn("resumeAfterReconnect", frameCount),
    confirmSecondRevalidated: makeTurn("confirmSecondRevalidated", frameCount),
  });

  // Clean labeled happy path run (both with and without post-reconnect prompt).
  const emitHappy = async ({ withPromptBeforeReprepare }) => {
    const s = new EventTarget();
    const order = [];
    const t = makeTurns();
    let staged = false;
    const p = runVaR06ReactiveCaller({
      turns: t,
      signals: s,
      r06Fixture: { isExpiredStaged: () => staged },
      sendFrames: async (_frames, meta) => {
        if (meta.frameIndex === 0) order.push(meta.turnKey);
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
    await fire("provider_prompt_completed");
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
      await fire("provider_prompt_completed");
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

  // F3: per-session 60s + 60s = 120s timeout handles ~78s call (46s Conn 1 + 32s Conn 2).
  {
    const S = 40;
    const waitScaled = (ms) => new Promise((r) => setTimeout(r, ms / S));
    const s = new EventTarget();
    let staged = false;
    const t = makeTurns(1);
    const p = runVaR06ReactiveCaller({
      turns: t,
      signals: s,
      r06Fixture: { isExpiredStaged: () => staged },
      preDisconnectTimeoutMs: 60_000 / S,
      postDisconnectTimeoutMs: 60_000 / S,
      minTrailingSilenceFrames: 0,
      sendFrames: async (_frames, meta) => {
        if (meta.turnKey === "requestFirst") {
          setTimeout(() => {
            s.dispatchEvent(new CustomEvent("readback_completed"));
          }, 18_000 / S);
        } else if (meta.turnKey === "confirmFirst") {
          setTimeout(() => {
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
            setTimeout(() => {
              s.dispatchEvent(new CustomEvent("provider_prompt_completed"));
            }, 3_000 / S);
          }, 2_000 / S);
        } else if (meta.turnKey === "requestSecond") {
          setTimeout(() => {
            staged = true;
            s.dispatchEvent(new CustomEvent("readback_completed"));
          }, 18_000 / S);
        } else if (meta.turnKey === "confirmSecondExpired") {
          setTimeout(() => {
            s.dispatchEvent(new CustomEvent("provider_disconnected"));
            setTimeout(() => {
              s.dispatchEvent(new CustomEvent("session_reconnected"));
              s.dispatchEvent(new CustomEvent("snapshot_loaded"));
              setTimeout(() => {
                s.dispatchEvent(new CustomEvent("provider_prompt_completed"));
              }, 2_000 / S);
            }, 3_000 / S);
          }, 3_000 / S);
        } else if (meta.turnKey === "resumeAfterReconnect") {
          setTimeout(() => {
            s.dispatchEvent(new CustomEvent("readback_completed"));
          }, 18_000 / S);
        } else if (meta.turnKey === "confirmSecondRevalidated") {
          setTimeout(() => {
            s.dispatchEvent(new CustomEvent("proposal_revalidated"));
          }, 2_000 / S);
        }
        await waitScaled(1_500);
      },
    });
    const out = await p;
    assert.equal(out.status, "completed");
    assert.equal(out.sent_turns.length, 6);
  }

  // F3 negative: stalling past preDisconnectTimeoutMs times out before disconnect.
  {
    const s = new EventTarget();
    const out = await runVaR06ReactiveCaller({
      turns: makeTurns(1),
      signals: s,
      r06Fixture: { isExpiredStaged: () => true },
      sendFrames: async () => {},
      preDisconnectTimeoutMs: 40,
      postDisconnectTimeoutMs: 500,
    });
    assert.equal(out.status, "timeout");
  }

  // F4: signal router suppresses readback audio, waits for prompt playout+quiet,
  // and ignores Gemini confirmation-judgment side-connection disconnects.
  {
    const bridge = createLiveObservationBridge({
      startedAtMs: 1_000,
      expectedWireProvider: "gemini_vertex",
    });
    bridge.beginCase("VA-R06");
    wire(bridge, MAIN_CONN, "provider_connected");
    const router = createVaR06SignalRouter({
      bridge,
      promptQuietMs: 60,
    });
    const seen = [];
    for (const ev of [
      "readback_completed",
      "provider_prompt_completed",
      "provider_disconnected",
      "session_reconnected",
    ]) {
      router.signals.addEventListener(ev, () => seen.push(ev));
    }
    try {
      // Readback starts -> audible frames during readback MUST NOT emit prompt.
      router.onApiRequest({
        case_id: "VA-R06",
        kind: "tool_execution",
        tool_name: "present_confirmation",
      });
      router.onApiObservation({
        case_id: "VA-R06",
        kind: "tool_execution",
        tool_name: "present_confirmation",
        status_code: 201,
        outcome: "ok",
      });
      router.onAriOutboundAudio({ bytes: 160, rms: 0.2 });
      router.onAriOutboundAudio({ bytes: 160, rms: 0.2 });
      await new Promise((r) => setTimeout(r, 90));
      assert.deepEqual(seen, []);

      // Readback arms -> emits readback_completed only.
      router.onApiObservation({
        case_id: "VA-R06",
        kind: "confirmation_readback",
        status_code: 201,
        readback_armed: true,
        confirmation_id_sha256: digest("conf-r06"),
      });
      assert.deepEqual(seen, ["readback_completed"]);

      // Gemini side connection opens and closes -> NO provider_disconnected.
      const SIDE_CONN = "9".repeat(64);
      bridge.onProviderWireObservation({
        provider: "gemini_vertex",
        connection_sha256: SIDE_CONN,
        event_type: "provider_connected",
      });
      router.onProviderWireObservation({
        provider: "gemini_vertex",
        connection_sha256: SIDE_CONN,
        event_type: "provider_connected",
      });
      bridge.onProviderWireObservation({
        provider: "gemini_vertex",
        connection_sha256: SIDE_CONN,
        event_type: "provider_disconnected",
        termination: "close",
      });
      router.onProviderWireObservation({
        provider: "gemini_vertex",
        connection_sha256: SIDE_CONN,
        event_type: "provider_disconnected",
        termination: "close",
      });
      assert.equal(seen.includes("provider_disconnected"), false);

      // Spoken provider prompt after commit -> emits ONLY after quiet settle.
      router.onAriOutboundAudio({ bytes: 160, rms: 0.2 });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(seen.includes("provider_prompt_completed"), false);
      router.onAriOutboundAudio({ bytes: 160, rms: 0.2 });
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(seen, [
        "readback_completed",
        "provider_prompt_completed",
      ]);

      // response_done without any audible speech MUST NOT emit prompt_completed.
      const before = seen.length;
      router.onProviderWireObservation({
        provider: "openai",
        connection_sha256: MAIN_CONN,
        event_type: "response_done",
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(seen.length, before);
    } finally {
      router.dispose();
    }
  }

  // F5A: commit, readback_completed, and provider_disconnected arriving while
  // frames of the preceding turn are still being sent are NOT lost.
  {
    const s = new EventTarget();
    const fire = (type, detail) => s.dispatchEvent(new CustomEvent(type, { detail }));
    const t = makeTurns(4);
    const out = await runVaR06ReactiveCaller({
      turns: t,
      signals: s,
      r06Fixture: { isExpiredStaged: () => true },
      minTrailingSilenceFrames: 0,
      caseTimeoutMs: 1_500,
      sendFrames: async (_frames, meta) => {
        if (meta.frameIndex === 0) {
          if (meta.turnKey === "requestFirst") {
            fire("readback_completed");
          } else if (meta.turnKey === "confirmFirst") {
            fire("tool_observation", {
              kind: "tool_execution",
              tool_name: "respond_to_confirmation",
              status_code: 201,
              outcome: "ok",
              has_receipt: true,
            });
            setTimeout(() => fire("provider_prompt_completed"), 30);
          } else if (meta.turnKey === "requestSecond") {
            fire("readback_completed");
          } else if (meta.turnKey === "confirmSecondExpired") {
            fire("provider_disconnected");
            fire("snapshot_loaded");
            fire("session_reconnected");
            fire("readback_completed");
          } else if (meta.turnKey === "confirmSecondRevalidated") {
            fire("proposal_revalidated");
          }
        }
        await new Promise((r) => setTimeout(r, 5));
      },
    });
    assert.equal(out.status, "completed");
    assert.deepEqual(out.sent_turns, [
      "requestFirst",
      "confirmFirst",
      "requestSecond",
      "confirmSecondExpired",
      "confirmSecondRevalidated",
    ]);
  }

  // F5B: handoff, call_ended, and timeout mid-turn stop immediately (0 extra frames).
  for (const stopEvent of ["handoff_observed", "call_ended", "timeout"]) {
    const s = new EventTarget();
    let stoppedFlag = false;
    let sentTotal = 0;
    let sentAfterStop = 0;
    const t = makeTurns(100);
    const p = runVaR06ReactiveCaller({
      turns: t,
      signals: s,
      r06Fixture: { isExpiredStaged: () => true },
      minTrailingSilenceFrames: 0,
      caseTimeoutMs: stopEvent === "timeout" ? 30 : 5_000,
      preDisconnectTimeoutMs: stopEvent === "timeout" ? 30 : 5_000,
      sendFrames: async (_frames, meta) => {
        sentTotal += 1;
        if (stoppedFlag) sentAfterStop += 1;
        if (stopEvent !== "timeout" && meta.frameIndex === 14) {
          stoppedFlag = true;
          s.dispatchEvent(new CustomEvent(stopEvent));
        }
        await new Promise((r) => setTimeout(r, 2));
      },
    });
    const out = await p;
    assert.equal(
      out.status,
      stopEvent === "handoff_observed" ? "handoff_stopped" : stopEvent,
    );
    assert.equal(sentAfterStop, 0, `${stopEvent} must send 0 frames after stop`);
    assert.ok(sentTotal < 100, `${stopEvent} must abort mid-turn`);
  }

  // sendAbortableAudioFrames stops immediately when AbortSignal fires.
  {
    const sent = [];
    const fakeWs = {
      closed: false,
      sendBinary(frame) {
        sent.push(frame);
      },
    };
    const fakeAri = {
      core: { mediaSockets: new Map([["conn-abort", fakeWs]]) },
    };
    const ac = new AbortController();
    const frames = Array.from({ length: 20 }, () => makeLoudFrame());
    const task = sendAbortableAudioFrames(
      fakeAri,
      "conn-abort",
      frames,
      10,
      ac.signal,
    );
    await new Promise((r) => setTimeout(r, 25));
    ac.abort();
    const countAtAbort = sent.length;
    await task;
    assert.equal(sent.length, countAtAbort);
    assert.ok(countAtAbort > 0 && countAtAbort < 20);
  }

  // Negative: stops with fixture_unavailable when second proposal is not expired.
  {
    const s = new EventTarget();
    const order = [];
    const t = makeTurns(1);
    const p = runVaR06ReactiveCaller({
      turns: t,
      signals: s,
      r06Fixture: { isExpiredStaged: () => false },
      sendFrames: async (_frames, meta) => {
        if (meta.frameIndex === 0) order.push(meta.turnKey);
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
    s.dispatchEvent(new CustomEvent("provider_prompt_completed"));
    await new Promise((r) => setImmediate(r));
    s.dispatchEvent(new CustomEvent("readback_completed"));
    const outcome = await p;
    assert.equal(outcome.status, "fixture_unavailable");
    assert.deepEqual(order, ["requestFirst", "confirmFirst", "requestSecond"]);
  }
});

test("VA-R06 F6: integrated single-call offline simulator wires caller, router, ARI loopback, proxy, r06-fixture, bridge, single disconnect, and evaluator", async () => {
  const runIntegratedCall = async ({ withPromptBeforeReprepare }) => {
    const SCALE = 40;
    const scaleSleep = (ms) => new Promise((r) => setTimeout(r, ms / SCALE));
    const entry = SYNTHETIC_UTTERANCES["VA-R06"];
    const loudFrame = makeLoudFrame();
    const turns = await synthesizeMultiTurnCaller(
      entry,
      "fake-token",
      async ({ text }) => {
        const count = Math.ceil(estimateProductReadbackMs(text) / 20);
        return {
          frames: Array.from({ length: count }, () => loudFrame),
          duration_ms: count * 20,
          ulaw_sha256: digest(text),
          rms: computeUlawRms(loudFrame),
        };
      },
    );

    const sessionId = "sess-r06-sim";
    const channelId = "chan-r06-sim";
    const dnis = "dnis-synthetic-r06";
    const account = "drts-d2-synthetic";
    const futureIso = new Date(Date.now() + 180_000).toISOString();
    const proposals = new Map();
    const dbQueries = [];

    const bridge = createLiveObservationBridge({
      startedAtMs: Date.now(),
      expectedWireProvider: "gemini_vertex",
    });
    bridge.beginCase("VA-R06");
    const router = createVaR06SignalRouter({
      bridge,
      promptQuietMs: 25,
    });
    router.setChannelId(channelId);

    const ariCore = new AriLoopbackProtocolCore({
      ariUsername: "u",
      ariPassword: "p",
      stasisAppName: "stasis",
      carrierEndpointName: account,
    });
    const mediaCreated = ariCore.handleAriHttpRequest({
      method: "POST",
      path: "/ari/channels/externalMedia",
      query: { data: sessionId },
      authHeader: `Basic ${Buffer.from("u:p").toString("base64")}`,
    });
    const connectionId = mediaCreated.body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
    ariCore.on("observation", (obs) => {
      bridge.onAriObservation(obs);
      router.onAriObservation(obs);
    });
    ariCore.on("outbound_audio", (payload) => {
      bridge.onAriOutboundAudio(payload);
      router.onAriOutboundAudio(payload);
    });
    bridge.onMediaConnected({ caseId: "VA-R06", connectionId });

    const closeRequests = [];
    const workerBoot = { provider_disconnect: "not_requested" };
    let workerClosedMain = false;
    const worker = {
      send(msg, cb) {
        closeRequests.push(msg);
        cb?.();
        setTimeout(() => {
          if (msg.connection_sha256 === MAIN_CONN && !workerClosedMain) {
            workerClosedMain = true;
            workerBoot.provider_disconnect = "closed";
            wireEvent(MAIN_CONN, "provider_disconnected", {
              termination: "close",
            });
            // Product self-reconnects on generation 2 and restores snapshot.
            setTimeout(async () => {
              wireEvent(RECONNECT_CONN, "provider_connected");
              await proxy.handleRequest({
                method: "GET",
                url: `/callcenter/voice/sessions/${sessionId}/dialogue-snapshot`,
                body: "",
              });
              await callTool(
                "get_operation_status",
                { operation_ref: "op-sim-1" },
                2,
                "g2-reconcile",
              );
              if (withPromptBeforeReprepare) {
                await streamPrompt(2_000);
              } else {
                await runReprepareAndReadback();
              }
            }, 2_000 / SCALE);
          }
        }, 10);
      },
    };

    const wireEvent = (connection, eventType, extra = {}) => {
      const ev = {
        provider: "gemini_vertex",
        connection_sha256: connection,
        event_type: eventType,
        ...extra,
      };
      bridge.onProviderWireObservation(ev);
      router.onProviderWireObservation(ev);
    };

    const fixture = createR06Fixture({
      dnis,
      account,
      query: async (sql, bindings) => {
        dbQueries.push({ sql, bindings });
        const row = proposals.get(bindings.proposal);
        if (!row) return null;
        if (
          row.status === "awaiting_confirmation" &&
          row.task_ref === bindings.task &&
          row.operation_ref === bindings.operation &&
          row.expires_at === bindings.expires
        ) {
          row.expires_at = new Date(Date.now() - 2_000).toISOString();
          return {
            proposal_ref: row.proposal_ref,
            task_ref: row.task_ref,
            operation_ref: row.operation_ref,
            expires_at: row.expires_at,
          };
        }
        return null;
      },
    });
    fixture.bindChannel(channelId);

    const proxy = createApiObserverCore({
      upstreamBaseUrl: "https://api.example.invalid",
      expectedCandidateSha: CANDIDATE_SHA,
      requireExactShaMatch: true,
      onRequest: (reqMeta) => {
        bridge.onApiRequest(reqMeta);
        router.onApiRequest(reqMeta);
      },
      onObservation: (obs) => {
        bridge.onApiObservation(obs);
        requestProviderDisconnect({ bridge, worker, workerBoot });
        router.onApiObservation(obs);
      },
      fetchImpl: async (url, init) => {
        const pathname = new URL(url).pathname;
        if (pathname.endsWith("/pbx/admissions")) {
          return makeJsonResponse({ data: { sessionId } });
        }
        if (pathname.endsWith("/dialogue-snapshot")) {
          return makeJsonResponse({ data: { restored: true } }, 200);
        }
        if (pathname.endsWith("/readback-completed")) {
          const confirmationId = pathname
            .split("/confirmations/")[1]
            .split("/")[0];
          return makeJsonResponse({ data: { armed: true, confirmationId } });
        }
        const req = JSON.parse(Buffer.from(init.body).toString("utf8"));
        const name = req.toolCall.name;
        const args = req.toolCall.args ?? {};
        if (name === "prepare_booking") {
          const isJob2 = args.task_ref === "task-sim-2" || args.leg === 2;
          const isReprepare = Boolean(args.reprepare);
          const propRef = isJob2
            ? isReprepare
              ? "prop-sim-2-new"
              : "prop-sim-2-old"
            : "prop-sim-1";
          const taskRef = isJob2 ? "task-sim-2" : "task-sim-1";
          const opRef = isJob2 ? "op-sim-2" : "op-sim-1";
          proposals.set(propRef, {
            proposal_ref: propRef,
            task_ref: taskRef,
            operation_ref: opRef,
            status: "awaiting_confirmation",
            expires_at: futureIso,
          });
          return makeJsonResponse({
            data: {
              tool: name,
              outcome: "ok",
              data: {
                task_ref: taskRef,
                operation_ref: opRef,
                proposal_ref: propRef,
                expires_at: futureIso,
              },
            },
          });
        }
        if (name === "present_confirmation") {
          return makeJsonResponse({
            data: {
              tool: name,
              outcome: "ok",
              data: {
                proposal_ref: args.proposal_ref,
                confirmation_id: `conf-${args.proposal_ref}`,
              },
            },
          });
        }
        if (name === "get_operation_status") {
          return makeJsonResponse({
            data: {
              tool: name,
              outcome: "ok",
              data: {
                task_ref: "task-sim-1",
                operation_ref: "op-sim-1",
                status: "succeeded",
              },
            },
          });
        }
        if (name === "respond_to_confirmation") {
          const row = proposals.get(args.proposal_ref);
          if (row && Date.parse(row.expires_at) <= Date.now()) {
            return makeJsonResponse({
              data: {
                tool: name,
                outcome: "rejected",
                error_code: "PROPOSAL_EXPIRED",
                data: {},
              },
            });
          }
          if (row) row.status = "committed";
          return makeJsonResponse({
            data: {
              tool: name,
              outcome: "ok",
              data: {
                task_ref: row?.task_ref,
                operation_ref: row?.operation_ref,
                receipt_status: "succeeded",
                booking_id: `bk-${row?.operation_ref}`,
              },
            },
          });
        }
        return makeJsonResponse({ data: { tool: name, outcome: "ok", data: {} } });
      },
    });
    proxy.setActiveCase("VA-R06", { r06Fixture: fixture });

    const callTool = (toolName, args, generation, callId) =>
      proxy.handleRequest({
        method: "POST",
        url: `/callcenter/voice/sessions/${sessionId}/tool-executions`,
        body: JSON.stringify({
          toolCall: { name: toolName, args },
          trustedContext: {
            voiceSessionId: sessionId,
            providerCallId: `${generation}:${callId}`,
            providerConnectionGeneration: generation,
          },
        }),
      });

    // Worker substitute state tracking F1 (quiet gap), F4 (readback barge-in),
    // and Gemini side connections.
    let sideSeq = 0;
    let activeReadback = false;
    let readbackAborted = false;
    let currentTurn = null;
    let consecutiveQuiet = 0;
    let job1CommitStarted = false;
    const turnQuietAtEnd = {};

    const runGeminiJudgment = async () => {
      const sideConn = `a${String(++sideSeq).padStart(63, "0")}`;
      wireEvent(sideConn, "provider_connected");
      await scaleSleep(400);
      wireEvent(sideConn, "provider_disconnected", { termination: "close" });
    };

    const streamReadback = async (proposalRef, durationMs, generation) => {
      await callTool(
        "present_confirmation",
        { proposal_ref: proposalRef },
        generation,
        `pres-${proposalRef}`,
      );
      activeReadback = true;
      readbackAborted = false;
      const ticks = Math.max(3, Math.round(durationMs / 3_000));
      for (let i = 0; i < ticks; i += 1) {
        ariCore.handleWorkerMediaFrame(connectionId, loudFrame);
        await scaleSleep(durationMs / ticks);
        if (readbackAborted) {
          activeReadback = false;
          throw new Error(`caller_barged_into_readback:${proposalRef}`);
        }
      }
      activeReadback = false;
      await proxy.handleRequest({
        method: "POST",
        url: `/callcenter/voice/sessions/${sessionId}/confirmations/conf-${proposalRef}/readback-completed`,
        body: JSON.stringify({ playbackSequence: sideSeq + 1, playbackGeneration: generation }),
      });
    };

    const streamPrompt = async (durationMs) => {
      const ticks = Math.max(3, Math.round(durationMs / 500));
      for (let i = 0; i < ticks; i += 1) {
        ariCore.handleWorkerMediaFrame(connectionId, loudFrame);
        await scaleSleep(durationMs / ticks);
      }
    };

    const runReprepareAndReadback = async () => {
      await callTool(
        "prepare_booking",
        { task_ref: "task-sim-2", leg: 2, reprepare: true },
        2,
        "prep-2-new",
      );
      await streamReadback("prop-sim-2-new", 14_840, 2);
    };

    // Start session & admission.
    wireEvent(MAIN_CONN, "provider_connected");
    await proxy.handleRequest({
      method: "POST",
      url: "/callcenter/voice/pbx/admissions",
      body: JSON.stringify({
        dnis,
        providerAccountId: account,
        providerCallId: channelId,
      }),
    });

    const onTurnFinished = async (turnKey, quietFrames) => {
      turnQuietAtEnd[turnKey] = quietFrames;
      if (turnKey === "requestFirst") {
        await callTool("prepare_booking", { leg: 1 }, 1, "prep-1");
        await streamReadback("prop-sim-1", 15_300, 1);
      } else if (turnKey === "confirmFirst") {
        assert.ok(quietFrames >= 15, "F1: confirmFirst must end with >=300ms quiet");
        if (!job1CommitStarted) {
          job1CommitStarted = true;
          await runGeminiJudgment();
          await callTool(
            "respond_to_confirmation",
            { proposal_ref: "prop-sim-1", decision: "confirm" },
            1,
            "resp-1",
          );
        }
        await streamPrompt(2_500);
      } else if (turnKey === "requestSecond") {
        await callTool("prepare_booking", { leg: 2 }, 1, "prep-2-old");
        await streamReadback("prop-sim-2-old", 14_840, 1);
      } else if (turnKey === "confirmSecondExpired") {
        assert.ok(
          quietFrames >= 15,
          "F1: confirmSecondExpired must end with >=300ms quiet",
        );
        await runGeminiJudgment();
        await callTool(
          "respond_to_confirmation",
          { proposal_ref: "prop-sim-2-old", decision: "confirm" },
          1,
          "resp-2-old",
        );
      } else if (turnKey === "resumeAfterReconnect") {
        await runReprepareAndReadback();
      } else if (turnKey === "confirmSecondRevalidated") {
        assert.ok(
          quietFrames >= 15,
          "F1: confirmSecondRevalidated must end with >=300ms quiet",
        );
        await runGeminiJudgment();
        await callTool(
          "respond_to_confirmation",
          { proposal_ref: "prop-sim-2-new", decision: "confirm" },
          2,
          "resp-2-new",
        );
      }
    };

    try {
      let virtualNextFrameMs = performance.now();
      const outcome = await runVaR06ReactiveCaller({
        turns,
        signals: router.signals,
        r06Fixture: fixture,
        preDisconnectTimeoutMs: 60_000 / SCALE,
        postDisconnectTimeoutMs: 60_000 / SCALE,
        sendFrames: async (frames, meta) => {
          const frame = frames[0];
          const isQuiet = computeUlawRms(frame) < QUIET_FRAME_RMS_THRESHOLD;
          if (!isQuiet && activeReadback) {
            readbackAborted = true;
          }
          if (currentTurn !== meta.turnKey) {
            currentTurn = meta.turnKey;
            consecutiveQuiet = 0;
            virtualNextFrameMs = performance.now();
          }
          consecutiveQuiet = isQuiet ? consecutiveQuiet + 1 : 0;

          // F5: trigger Job 1 commit while confirmFirst's trailing quiet frames are still going out.
          if (
            meta.turnKey === "confirmFirst" &&
            !job1CommitStarted &&
            meta.frameIndex === meta.frameCount - 10
          ) {
            job1CommitStarted = true;
            void callTool(
              "respond_to_confirmation",
              { proposal_ref: "prop-sim-1", decision: "confirm" },
              1,
              "resp-1-midturn",
            );
          }

          if (meta.frameIndex === meta.frameCount - 1) {
            const q = consecutiveQuiet;
            void onTurnFinished(meta.turnKey, q);
          }
          virtualNextFrameMs += 20 / SCALE;
          const remainingMs = virtualNextFrameMs - performance.now();
          if (remainingMs >= 1) {
            await new Promise((r) => setTimeout(r, remainingMs));
          }
        },
      });

      assert.equal(outcome.status, "completed");
      assert.equal(outcome.frames_sent <= 1000, true);
      assert.equal(dbQueries.length, 1);
      assert.equal(dbQueries[0].bindings.proposal, "prop-sim-2-old");
      assert.equal(proposals.get("prop-sim-1").status, "committed");
      assert.equal(proposals.get("prop-sim-2-new").status, "committed");
      assert.equal(fixture.isExpiredStaged(), true);
      assert.equal(closeRequests.length, 1, "controlled disconnect must fire exactly once");
      assert.equal(closeRequests[0].connection_sha256, MAIN_CONN);
      assert.equal(workerBoot.provider_disconnect, "closed");
      assert.equal(
        outcome.sent_turns.includes("resumeAfterReconnect"),
        withPromptBeforeReprepare,
      );
      for (const [k, q] of Object.entries(turnQuietAtEnd)) {
        assert.ok(q >= MIN_TRAILING_SILENCE_FRAMES, `turn ${k} ended with only ${q} quiet frames`);
      }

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
      assert.equal(verdict.reason, "missing_product_stale_generation_observation");
    } finally {
      router.dispose();
    }
  };

  await runIntegratedCall({ withPromptBeforeReprepare: false });
  await runIntegratedCall({ withPromptBeforeReprepare: true });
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
