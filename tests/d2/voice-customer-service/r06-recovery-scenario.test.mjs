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
  startApiObserverProxy,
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
  countLeadingQuietFrames,
  countTrailingQuietFrames,
  ensureLeadingSilenceFrames,
  ensureTrailingSilenceFrames,
  linear16SampleToUlaw,
  MIN_LEADING_SILENCE_FRAMES,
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

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}

async function pumpFakeTimersUntil(
  t,
  isDone,
  { stepMs = 20, maxSteps = 15_000 } = {},
) {
  for (let i = 0; i < maxSteps; i += 1) {
    await flushMicrotasks(2);
    if (isDone()) return;
    t.mock.timers.tick(stepMs);
  }
  throw new Error(`fake_timer_pump_exceeded_${maxSteps * stepMs}ms`);
}

test("VA-R06 Gap 1 (F1+F2+R2+R3): script restores specific locations, fits 20s cap with leading+trailing silence per turn, and pads raw turns at send time", async () => {
  const entry = SYNTHETIC_UTTERANCES["VA-R06"];
  assert.ok(entry?.turns, "VA-R06 must define multi-turn caller script");
  for (const key of [
    "requestFirst",
    "confirmFirst",
    "requestSecond",
    "confirmSecondExpired",
    "resumeAfterReconnect",
    "confirmSecondRevalidated",
    "clarifyLocation",
  ]) {
    assert.equal(typeof entry.turns[key], "string", `missing turn ${key}`);
    assert.ok(entry.turns[key].length > 0, `empty turn ${key}`);
  }
  // R3: unambiguous entrance / terminal restored.
  assert.match(entry.turns.requestFirst, /東三門/);
  assert.match(entry.turns.requestSecond, /第一航廈/);
  const totalChars = Object.values(entry.turns).join("").length;
  assert.ok(
    totalChars <= CONSERVATIVE_PRICING_SCHEDULE.cloud_tts_max_chars_per_case,
    `total chars ${totalChars} exceeds TTS cap`,
  );
  assert.equal(EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds, 20);
  assert.ok(MIN_LEADING_SILENCE_FRAMES >= 5, "must clear HTTP/WS race window");
  assert.ok(MIN_TRAILING_SILENCE_FRAMES >= 15, "must exceed worker 300ms gate");

  const loudFrame = makeLoudFrame();
  assert.ok(computeUlawRms(loudFrame) > 0.1);

  // ensureLeadingSilenceFrames and ensureTrailingSilenceFrames do not mutate input.
  const rawTurn = [loudFrame, loudFrame];
  const leadingTurn = ensureLeadingSilenceFrames(rawTurn);
  assert.equal(rawTurn.length, 2);
  assert.equal(leadingTurn.length, 2 + MIN_LEADING_SILENCE_FRAMES);
  assert.ok(countLeadingQuietFrames(leadingTurn) >= MIN_LEADING_SILENCE_FRAMES);
  for (const f of leadingTurn.slice(0, MIN_LEADING_SILENCE_FRAMES)) {
    assert.ok(computeUlawRms(f) < QUIET_FRAME_RMS_THRESHOLD);
  }
  const paddedTurn = ensureTrailingSilenceFrames(leadingTurn);
  assert.equal(leadingTurn.length, 2 + MIN_LEADING_SILENCE_FRAMES);
  assert.equal(
    paddedTurn.length,
    2 + MIN_LEADING_SILENCE_FRAMES + MIN_TRAILING_SILENCE_FRAMES,
  );
  assert.ok(countLeadingQuietFrames(paddedTurn) >= MIN_LEADING_SILENCE_FRAMES);
  assert.ok(countTrailingQuietFrames(paddedTurn) >= MIN_TRAILING_SILENCE_FRAMES);
  for (const f of paddedTurn.slice(-MIN_TRAILING_SILENCE_FRAMES)) {
    assert.ok(computeUlawRms(f) < QUIET_FRAME_RMS_THRESHOLD);
  }

  // Realistic speed #1: 230ms/Han speech + explicit leading/trailing silence
  // (no double-counted 600ms period pause on top of trailing silence).
  const conservativeTurns = await synthesizeMultiTurnCaller(
    entry,
    "fake-token",
    async ({ text }) => {
      const count = Math.ceil((hanSyllables(text) * 230) / 20);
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
    `230ms/Han + leading+trailing silence (${conservativeFrames} frames) must fit 1000-frame cap`,
  );
  for (const [k, t] of Object.entries(conservativeTurns)) {
    assert.ok(
      countLeadingQuietFrames(t.frames) >= MIN_LEADING_SILENCE_FRAMES,
      `turn ${k} missing leading silence`,
    );
    assert.ok(
      countTrailingQuietFrames(t.frames) >= MIN_TRAILING_SILENCE_FRAMES,
      `turn ${k} missing trailing silence`,
    );
  }

  // Realistic speed #2: 4.5 Han syll/s + 150ms per punctuation + leading/trailing silence.
  const slowerTurns = await synthesizeMultiTurnCaller(
    entry,
    "fake-token",
    async ({ text }) => {
      const syll = hanSyllables(text);
      const durMs = (syll / 4.5) * 1000 + 150 * (text.length - syll);
      const count = Math.ceil(durMs / 20);
      return {
        frames: Array.from({ length: count }, () => loudFrame),
        duration_ms: count * 20,
        ulaw_sha256: digest(text),
        rms: computeUlawRms(loudFrame),
      };
    },
  );
  const slowerFrames = Object.values(slowerTurns).reduce(
    (sum, t) => sum + t.frames.length,
    0,
  );
  assert.ok(
    slowerFrames <= 1000,
    `4.5 syll/s + leading+trailing silence (${slowerFrames} frames) must fit 1000-frame cap`,
  );

  // Realistic speed #3: 5.0 Han syll/s + 150ms per punctuation + leading/trailing silence.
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
    `normal speed + leading+trailing silence (${normalFrames} frames) should keep >=2s headroom`,
  );

  // Sending unpadded raw frames directly through runVaR06ReactiveCaller must
  // still pad BOTH leading and trailing silence before emitting frames.
  {
    const s = new EventTarget();
    const captured = [];
    const rawTurns = {
      requestFirst: { frames: [loudFrame] },
    };
    const p = runVaR06ReactiveCaller({
      turns: rawTurns,
      signals: s,
      r06Fixture: { isExpiredStaged: () => true },
      caseTimeoutMs: 1_000,
      sendFrames: async (fr, meta) => {
        if (meta.turnKey === "requestFirst") captured.push(fr[0]);
        if (meta.frameIndex === meta.frameCount - 1) {
          s.dispatchEvent(new CustomEvent("call_ended"));
        }
      },
    });
    const out = await p;
    assert.equal(out.status, "call_ended");
    assert.ok(
      countLeadingQuietFrames(captured) >= MIN_LEADING_SILENCE_FRAMES,
      "sendTurn must guarantee leading silence even for unpadded caller turns",
    );
    assert.ok(
      countTrailingQuietFrames(captured) >= MIN_TRAILING_SILENCE_FRAMES,
      "sendTurn must guarantee trailing silence even for unpadded caller turns",
    );
  }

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

  // Exceeding 20s (1000-frame) caller audio budget fails closed (including leading+trailing silence).
  await assert.rejects(
    () =>
      synthesizeMultiTurnCaller(entry, "fake-token", async () => ({
        frames: Array.from({ length: 140 }, () => loudFrame),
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

test("VA-R06 Gap 3 (F3+F4+F5+R1+R3+R4+R7): reactive caller enforces 120s+120s VA-R06 timeouts with fake timers, handles clarification once, requires receipt/prompt/snapshot guards, buffers mid-turn events, and aborts immediately", async (t) => {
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
    clarifyLocation: makeTurn("clarifyLocation", frameCount),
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

  // R1 (F3) + R4: deterministic fake-timer check at 1:1 measured run 33 timings
  // using default 120s pre/post-disconnect VA-R06 conversation session timeouts.
  {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      const startMs = Date.now();
      let disconnectAtMs = null;
      const s = new EventTarget();
      let staged = false;
      let done = false;
      let out;
      const p = runVaR06ReactiveCaller({
        turns: makeTurns(1),
        signals: s,
        r06Fixture: { isExpiredStaged: () => staged },
        minLeadingSilenceFrames: 0,
        minTrailingSilenceFrames: 0,
        sendFrames: async (_frames, meta) => {
          const turnSpeechMs =
            meta.turnKey === "requestFirst" || meta.turnKey === "requestSecond"
              ? 4_500
              : 1_500;
          await new Promise((r) => setTimeout(r, turnSpeechMs));
          if (meta.turnKey === "requestFirst") {
            // 3s model prep + 18s readback playout/ack (run 33 measured: 15.46s audio, ~16.5s total)
            setTimeout(() => {
              s.dispatchEvent(new CustomEvent("readback_completed"));
            }, 21_000);
          } else if (meta.turnKey === "confirmFirst") {
            // 1.3s judgment + 3.6s result speech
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
              }, 3_600);
            }, 1_300);
          } else if (meta.turnKey === "requestSecond") {
            setTimeout(() => {
              staged = true;
              s.dispatchEvent(new CustomEvent("readback_completed"));
            }, 21_000);
          } else if (meta.turnKey === "confirmSecondExpired") {
            setTimeout(() => {
              disconnectAtMs = Date.now();
              s.dispatchEvent(new CustomEvent("provider_disconnected"));
              setTimeout(() => {
                s.dispatchEvent(new CustomEvent("session_reconnected"));
                s.dispatchEvent(new CustomEvent("snapshot_loaded"));
                setTimeout(() => {
                  s.dispatchEvent(new CustomEvent("provider_prompt_completed"));
                }, 3_600);
              }, 1_000);
            }, 1_300);
          } else if (meta.turnKey === "resumeAfterReconnect") {
            setTimeout(() => {
              s.dispatchEvent(new CustomEvent("readback_completed"));
            }, 17_500);
          } else if (meta.turnKey === "confirmSecondRevalidated") {
            setTimeout(() => {
              s.dispatchEvent(new CustomEvent("proposal_revalidated"));
            }, 1_300);
          }
        },
      }).then((res) => {
        out = res;
        done = true;
      });
      await pumpFakeTimersUntil(t, () => done, { stepMs: 250, maxSteps: 1_000 });
      await p;
      assert.equal(out.status, "completed");
      assert.equal(out.sent_turns.length, 6);
      assert.ok(disconnectAtMs !== null);
      const beforeDisconnectMs = disconnectAtMs - startMs;
      assert.ok(
        beforeDisconnectMs > 60_000 &&
          beforeDisconnectMs <=
            EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds * 1_000 -
              10_000,
        `measured pre-disconnect ${beforeDisconnectMs}ms must exceed 60s and leave >=10s before 120s`,
      );
    } finally {
      t.mock.timers.reset();
    }
  }

  // R7: Guard tests killing commit_any, no_wait_prompt_after_commit, and no_wait_snap.
  {
    // Guard 1 (has_receipt === true) & Guard 2 (wait for provider_prompt_completed after commit).
    const s = new EventTarget();
    const order = [];
    const p = runVaR06ReactiveCaller({
      turns: makeTurns(1),
      signals: s,
      r06Fixture: { isExpiredStaged: () => true },
      caseTimeoutMs: 5_000,
      sendFrames: async (_frames, meta) => {
        if (meta.frameIndex === 0) order.push(meta.turnKey);
      },
    });
    const fire = async (type, detail) => {
      s.dispatchEvent(new CustomEvent(type, { detail }));
      await flushMicrotasks();
    };
    await flushMicrotasks();
    await fire("readback_completed");
    assert.deepEqual(order, ["requestFirst", "confirmFirst"]);

    // respond_to_confirmation WITHOUT receipt + prompt -> MUST NOT advance.
    await fire("tool_observation", {
      kind: "tool_execution",
      tool_name: "respond_to_confirmation",
      status_code: 201,
      outcome: "ok",
      has_receipt: false,
    });
    await fire("provider_prompt_completed");
    assert.deepEqual(order, ["requestFirst", "confirmFirst"]);

    // respond_to_confirmation WITH receipt, BEFORE prompt -> MUST NOT advance.
    await fire("tool_observation", {
      kind: "tool_execution",
      tool_name: "respond_to_confirmation",
      status_code: 201,
      outcome: "ok",
      has_receipt: true,
    });
    assert.deepEqual(order, ["requestFirst", "confirmFirst"]);

    // Now system finishes speaking -> MUST advance to requestSecond.
    await fire("provider_prompt_completed");
    assert.deepEqual(order, ["requestFirst", "confirmFirst", "requestSecond"]);

    // Guard 3 (wait for snapshot_loaded after disconnect).
    await fire("readback_completed");
    assert.deepEqual(order, [
      "requestFirst",
      "confirmFirst",
      "requestSecond",
      "confirmSecondExpired",
    ]);
    await fire("provider_disconnected");
    await fire("session_reconnected");
    // Readback & prompt BEFORE snapshot_loaded -> MUST NOT advance.
    await fire("readback_completed");
    await fire("provider_prompt_completed");
    assert.deepEqual(order, [
      "requestFirst",
      "confirmFirst",
      "requestSecond",
      "confirmSecondExpired",
    ]);

    // Once snapshot_loaded arrives, post-reconnect readback lets caller confirm.
    await fire("snapshot_loaded");
    await fire("readback_completed");
    assert.equal(order.at(-1), "confirmSecondRevalidated");
    await fire("proposal_revalidated");
    const out = await p;
    assert.equal(out.status, "completed");
  }

  // R3: Clarifying question before readback on Step 1 or Step 3 gets one fixed
  // reply; a repeated prompt or missing clarifyLocation stops immediately.
  for (const clarifyStep of ["first", "second"]) {
    const s = new EventTarget();
    const order = [];
    const p = runVaR06ReactiveCaller({
      turns: makeTurns(1),
      signals: s,
      r06Fixture: { isExpiredStaged: () => true },
      caseTimeoutMs: 5_000,
      sendFrames: async (_frames, meta) => {
        if (meta.frameIndex === 0) order.push(meta.turnKey);
      },
    });
    const fire = async (type, detail) => {
      s.dispatchEvent(new CustomEvent(type, { detail }));
      await flushMicrotasks();
    };
    await flushMicrotasks();
    if (clarifyStep === "first") {
      await fire("provider_prompt_completed");
      assert.deepEqual(order, ["requestFirst", "clarifyLocation"]);
    }
    await fire("readback_completed");
    await fire("tool_observation", {
      kind: "tool_execution",
      tool_name: "respond_to_confirmation",
      status_code: 201,
      outcome: "ok",
      has_receipt: true,
    });
    await fire("provider_prompt_completed");
    if (clarifyStep === "second") {
      await fire("provider_prompt_completed");
      assert.equal(order.at(-1), "clarifyLocation");
    }
    await fire("readback_completed");
    await fire("provider_disconnected");
    await fire("session_reconnected");
    await fire("snapshot_loaded");
    await fire("readback_completed");
    await fire("proposal_revalidated");
    const out = await p;
    assert.equal(out.status, "completed");
    assert.equal(
      order.filter((k) => k === "clarifyLocation").length,
      1,
      `step ${clarifyStep} must reply once to clarification`,
    );
  }
  for (const mode of ["repeated_prompt", "missing_clarify_turn"]) {
    const s = new EventTarget();
    const turns = makeTurns(1);
    if (mode === "missing_clarify_turn") delete turns.clarifyLocation;
    const order = [];
    const p = runVaR06ReactiveCaller({
      turns,
      signals: s,
      r06Fixture: { isExpiredStaged: () => true },
      caseTimeoutMs: 5_000,
      sendFrames: async (_frames, meta) => {
        if (meta.frameIndex === 0) order.push(meta.turnKey);
      },
    });
    await flushMicrotasks();
    s.dispatchEvent(new CustomEvent("provider_prompt_completed"));
    await flushMicrotasks();
    if (mode === "repeated_prompt") {
      assert.deepEqual(order, ["requestFirst", "clarifyLocation"]);
      s.dispatchEvent(new CustomEvent("provider_prompt_completed"));
    }
    const out = await p;
    assert.equal(out.status, "unexpected_followup_prompt");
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

test("VA-R06 F6 (R1+R4): integrated single-call offline simulator runs 1:1 measured run 33 timings on fake timers with >=10s headroom", async (t) => {
  const runIntegratedCall = async ({ withPromptBeforeReprepare }) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try {
      const startMs = Date.now();
      let disconnectAtMs = null;
      const scaleSleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const entry = SYNTHETIC_UTTERANCES["VA-R06"];
      const loudFrame = makeLoudFrame();
      const turns = await synthesizeMultiTurnCaller(
        entry,
        "fake-token",
        async ({ text }) => {
          const syll = hanSyllables(text);
          const count = Math.ceil(((syll / 5.0) * 1000) / 20);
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
        promptQuietMs: 600,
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
      const connectionId =
        mediaCreated.body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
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
              disconnectAtMs = Date.now();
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
                  await streamPrompt(3_000);
                } else {
                  await runReprepareAndReadback();
                }
              }, 1_000);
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
          return makeJsonResponse({
            data: { tool: name, outcome: "ok", data: {} },
          });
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
      const turnFramesByKey = {};

      const runGeminiJudgment = async () => {
        const sideConn = `a${String(++sideSeq).padStart(63, "0")}`;
        wireEvent(sideConn, "provider_connected");
        await scaleSleep(1_300);
        wireEvent(sideConn, "provider_disconnected", { termination: "close" });
      };

      const streamReadback = async (proposalRef, durationMs, generation) => {
        await callTool(
          "present_confirmation",
          { proposal_ref: proposalRef },
          generation,
          `pres-${proposalRef}`,
        );
        // R6: real NativeVoiceCallRoute sends FLUSH_MEDIA at start of every readback.
        const flushObs = { kind: "external_media_flush" };
        bridge.onAriObservation(flushObs);
        router.onAriObservation(flushObs);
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
          body: JSON.stringify({
            playbackSequence: sideSeq + 1,
            playbackGeneration: generation,
          }),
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
        await streamReadback("prop-sim-2-new", 15_460, 2);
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
          await scaleSleep(3_000);
          await callTool("prepare_booking", { leg: 1 }, 1, "prep-1");
          await streamReadback("prop-sim-1", 15_460, 1);
        } else if (turnKey === "confirmFirst") {
          assert.ok(
            quietFrames >= 15,
            "F1: confirmFirst must end with >=300ms quiet",
          );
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
          await streamPrompt(3_000);
        } else if (turnKey === "requestSecond") {
          await scaleSleep(3_000);
          await callTool("prepare_booking", { leg: 2 }, 1, "prep-2-old");
          await streamReadback("prop-sim-2-old", 15_460, 1);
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
          await scaleSleep(1_000);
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
        let done = false;
        let outcome;
        const callPromise = runVaR06ReactiveCaller({
          turns,
          signals: router.signals,
          r06Fixture: fixture,
          sendFrames: async (frames, meta) => {
            const frame = frames[0];
            const isQuiet = computeUlawRms(frame) < QUIET_FRAME_RMS_THRESHOLD;
            if (!isQuiet && activeReadback) {
              readbackAborted = true;
            }
            if (currentTurn !== meta.turnKey) {
              currentTurn = meta.turnKey;
              consecutiveQuiet = 0;
              turnFramesByKey[meta.turnKey] = [];
            }
            turnFramesByKey[meta.turnKey].push(frame);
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
            await new Promise((r) => setTimeout(r, 20));
          },
        }).then((res) => {
          outcome = res;
          done = true;
        });

        await pumpFakeTimersUntil(t, () => done, {
          stepMs: 20,
          maxSteps: 12_500,
        });
        await callPromise;

        assert.equal(outcome.status, "completed");
        assert.equal(outcome.frames_sent <= 1000, true);
        assert.ok(disconnectAtMs !== null);
        const beforeDisconnectMs = disconnectAtMs - startMs;
        assert.ok(
          beforeDisconnectMs <=
            EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds * 1_000 -
              10_000,
          `beforeDisconnect=${beforeDisconnectMs}ms must leave >=10s headroom inside 120s`,
        );
        assert.equal(dbQueries.length, 1);
        assert.equal(dbQueries[0].bindings.proposal, "prop-sim-2-old");
        assert.equal(proposals.get("prop-sim-1").status, "committed");
        assert.equal(proposals.get("prop-sim-2-new").status, "committed");
        assert.equal(fixture.isExpiredStaged(), true);
        assert.equal(
          closeRequests.length,
          1,
          "controlled disconnect must fire exactly once",
        );
        assert.equal(closeRequests[0].connection_sha256, MAIN_CONN);
        assert.equal(workerBoot.provider_disconnect, "closed");
        assert.equal(
          outcome.sent_turns.includes("resumeAfterReconnect"),
          withPromptBeforeReprepare,
        );
        for (const [k, q] of Object.entries(turnQuietAtEnd)) {
          assert.ok(
            q >= MIN_TRAILING_SILENCE_FRAMES,
            `turn ${k} ended with only ${q} quiet frames`,
          );
        }
        for (const [k, frames] of Object.entries(turnFramesByKey)) {
          assert.ok(
            countLeadingQuietFrames(frames) >= MIN_LEADING_SILENCE_FRAMES,
            `turn ${k} started with fewer than ${MIN_LEADING_SILENCE_FRAMES} quiet frames`,
          );
        }

        const verdict = evaluateR06(bridge);
        assert.equal(subcheckPassed(verdict, "provider_disconnected"), true);
        assert.equal(
          subcheckPassed(verdict, "runtime_self_reconnected_generation_plus_1"),
          true,
        );
        assert.equal(
          subcheckPassed(verdict, "authoritative_snapshot_loaded"),
          true,
        );
        assert.equal(
          subcheckPassed(verdict, "expired_proposal_revalidated"),
          true,
        );
        assert.equal(
          subcheckPassed(
            verdict,
            "old_operation_not_redispatched_after_reconnect",
          ),
          true,
        );
        assert.equal(
          subcheckPassed(verdict, "stale_generation_rejected"),
          false,
        );
        assert.equal(
          verdict.reason,
          "missing_product_stale_generation_observation",
        );
      } finally {
        router.dispose();
      }
    } finally {
      t.mock.timers.reset();
    }
  };

  await runIntegratedCall({ withPromptBeforeReprepare: false });
  await runIntegratedCall({ withPromptBeforeReprepare: true });
});

test("VA-R06 R2: startApiObserverProxy flushes HTTP response before calling onObservation", async () => {
  const { createServer } = await import("node:http");
  const upstream = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("x-drts-candidate-sha", CANDIDATE_SHA);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          data: {
            armed: true,
            confirmationId: "c1",
            playbackSequence: 1,
            playbackGeneration: 1,
          },
        }),
      );
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const timeline = [];
  const proxy = await startApiObserverProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upstream.address().port}`,
    expectedCandidateSha: CANDIDATE_SHA,
    requireExactShaMatch: true,
    onObservation: (obs) => {
      if (obs.kind === "confirmation_readback") timeline.push("onObservation");
    },
  });
  proxy.setActiveCase("VA-R06", {});
  try {
    const res = await fetch(
      `${proxy.baseUrl}/callcenter/voice/sessions/s1/confirmations/c1/readback-completed`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ playbackSequence: 1, playbackGeneration: 1 }),
      },
    );
    await res.json();
    // waitForIdle only settles after flushObservations runs post-res.end.
    await proxy.waitForIdle();
    assert.deepEqual(timeline, ["onObservation"]);
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }

  // Also prove createApiObserverCore({ deferObservation: true }) holds observation until flushObservations.
  const coreOrder = [];
  const core = createApiObserverCore({
    upstreamBaseUrl: "https://api.example.invalid",
    expectedCandidateSha: CANDIDATE_SHA,
    requireExactShaMatch: true,
    onObservation: () => coreOrder.push("obs"),
    fetchImpl: async () =>
      makeJsonResponse({
        data: { armed: true, confirmationId: "c1" },
      }),
  });
  core.setActiveCase("VA-R06", {});
  const deferred = await core.handleRequest(
    {
      method: "POST",
      url: "/callcenter/voice/sessions/s1/confirmations/c1/readback-completed",
      body: JSON.stringify({ playbackSequence: 1, playbackGeneration: 1 }),
    },
    { deferObservation: true },
  );
  coreOrder.push("res_sent");
  assert.deepEqual(coreOrder, ["res_sent"]);
  deferred.flushObservations();
  deferred.flushObservations();
  assert.deepEqual(coreOrder, ["res_sent", "obs"]);
});

test("VA-R06 R5+R6: upstream 502/503 clears inFlightTools and readbackActive without polluting observations; external_media_flush preserves readback suppression", async (t) => {
  // R5: upstream failure (502 network reset and 503 SHA mismatch) for both
  // get_operation_status and present_confirmation.
  for (const mode of ["network_502", "sha_503"]) {
    for (const toolName of ["get_operation_status", "present_confirmation"]) {
      const bridge = createLiveObservationBridge({
        startedAtMs: 1_000,
        expectedWireProvider: "gemini_vertex",
      });
      bridge.beginCase("VA-R06");
      const router = createVaR06SignalRouter({ bridge, promptQuietMs: 40 });
      let prompts = 0;
      router.signals.addEventListener("provider_prompt_completed", () => {
        prompts += 1;
      });
      let obsCount = 0;
      const proxy = createApiObserverCore({
        upstreamBaseUrl: "https://api.example.invalid",
        expectedCandidateSha: CANDIDATE_SHA,
        requireExactShaMatch: true,
        onRequest: (m) => {
          bridge.onApiRequest(m);
          router.onApiRequest(m);
        },
        onObservation: (o) => {
          obsCount += 1;
          bridge.onApiObservation(o);
          router.onApiObservation(o);
        },
        onUpstreamFailure: (f) => {
          router.onApiFailure(f);
        },
        fetchImpl: async () => {
          if (mode === "network_502") throw new Error("ECONNRESET");
          return new Response(JSON.stringify({ data: { outcome: "ok" } }), {
            status: 200,
            headers: { "x-drts-candidate-sha": "b".repeat(40) },
          });
        },
      });
      proxy.setActiveCase("VA-R06", {});
      try {
        const res = await proxy.handleRequest({
          method: "POST",
          url: "/callcenter/voice/sessions/s1/tool-executions",
          body: JSON.stringify({
            toolCall: { name: toolName, args: {} },
            trustedContext: {
              voiceSessionId: "s1",
              providerCallId: "1:fail-call",
              providerConnectionGeneration: 1,
            },
          }),
        });
        assert.equal(res.statusCode, mode === "network_502" ? 502 : 503);
        assert.equal(obsCount, 0, "onObservation must remain admission-only on 502/503");
        assert.equal(proxy.getObservations().length, 0);
        assert.equal(bridge.getState().apiObservations.length, 0);

        router.onAriOutboundAudio({ bytes: 160, rms: 0.2 });
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(
          prompts,
          1,
          `${mode}/${toolName} must release router guard so prompt completes`,
        );
      } finally {
        router.dispose();
      }
    }
  }

  // R6 + router mutation guards using deterministic fake timers.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const bridge = createLiveObservationBridge({
      startedAtMs: Date.now(),
      expectedWireProvider: "gemini_vertex",
    });
    bridge.beginCase("VA-R06");
    wire(bridge, MAIN_CONN, "provider_connected");
    const router = createVaR06SignalRouter({ bridge, promptQuietMs: 60 });
    let prompts = 0;
    router.signals.addEventListener("provider_prompt_completed", () => {
      prompts += 1;
    });
    try {
      // 1. present_confirmation request alone (before response) suppresses prompt.
      router.onApiRequest({
        case_id: "VA-R06",
        kind: "tool_execution",
        tool_name: "present_confirmation",
      });
      router.onAriOutboundAudio({ bytes: 160, rms: 0.2 });
      t.mock.timers.tick(200);
      assert.equal(prompts, 0, "request alone must suppress prompt");

      // 2. Response ok + external_media_flush (real route sends FLUSH_MEDIA at
      // readback start) MUST keep readbackActive=true and suppress prompt.
      router.onApiObservation({
        case_id: "VA-R06",
        kind: "tool_execution",
        tool_name: "present_confirmation",
        status_code: 201,
        outcome: "ok",
      });
      router.onAriObservation({ kind: "external_media_flush" });
      router.onAriOutboundAudio({ bytes: 160, rms: 0.2 });
      t.mock.timers.tick(200);
      assert.equal(
        prompts,
        0,
        "external_media_flush during readback must NOT clear readbackActive",
      );

      // Readback arms -> clears readbackActive.
      router.onApiObservation({
        case_id: "VA-R06",
        kind: "confirmation_readback",
        status_code: 201,
        readback_armed: true,
        confirmation_id_sha256: digest("c1"),
      });

      // 3. In-flight tool suppresses prompt until response arrives.
      router.onApiRequest({
        case_id: "VA-R06",
        kind: "tool_execution",
        tool_name: "get_operation_status",
      });
      router.onAriOutboundAudio({ bytes: 160, rms: 0.2 });
      t.mock.timers.tick(200);
      assert.equal(prompts, 0, "inFlightTools > 0 must suppress prompt");
      router.onApiObservation({
        case_id: "VA-R06",
        kind: "tool_execution",
        tool_name: "get_operation_status",
        status_code: 201,
        outcome: "ok",
      });
      t.mock.timers.tick(100);
      assert.equal(prompts, 1, "prompt must emit after in-flight tool resolves");

      // 4. Multi-frame playout delay (4000 bytes = 500ms at 8B/ms + 60ms quiet = 560ms).
      router.onAriOutboundAudio({ bytes: 4000, rms: 0.2 });
      t.mock.timers.tick(200);
      assert.equal(prompts, 1, "must wait for remaining playout duration");
      t.mock.timers.tick(400);
      assert.equal(prompts, 2, "must emit after playout + quiet window");

      // 5. Post-disconnect prepare_booking sets reprepareStarted and suppresses
      // prompt even after prepare_booking returns (inFlightTools === 0).
      wire(bridge, MAIN_CONN, "provider_disconnected");
      router.onProviderWireObservation({
        provider: "gemini_vertex",
        connection_sha256: MAIN_CONN,
        event_type: "provider_disconnected",
        termination: "close",
      });
      router.onApiRequest({
        case_id: "VA-R06",
        kind: "tool_execution",
        tool_name: "prepare_booking",
      });
      router.onApiObservation({
        case_id: "VA-R06",
        kind: "tool_execution",
        tool_name: "prepare_booking",
        status_code: 201,
        outcome: "ok",
        generation: 2,
      });
      router.onAriOutboundAudio({ bytes: 160, rms: 0.2 });
      t.mock.timers.tick(200);
      assert.equal(prompts, 2, "reprepareStarted must suppress prompt");
    } finally {
      router.dispose();
    }
  } finally {
    t.mock.timers.reset();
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

  // OpenAI Realtime transcribes each answer on a connection of its own.
  const allOpenai = reserveRunBudget({
    cases: [...D2_CASE_IDS],
    dry_run: false,
    provider: "openai_realtime",
    includes_tts: true,
  });
  assert.equal(allOpenai.ok, false);
  assert.equal(allOpenai.detail_code, "session_count_exceeds_envelope");
  assert.equal(allOpenai.planned_provider_sessions, 17);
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
