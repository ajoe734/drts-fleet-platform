import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyVoiceApiEndpoint,
  createApiObserverCore,
  projectToolExecutionObservation,
  projectToolExecutionRequest,
} from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { AriLoopbackProtocolCore } from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import {
  reserveRunBudget,
  scanObjectForDeniedPatterns,
} from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { requestProviderDisconnect } from "../../../tools/voice-d2-live-provider/job-runner.mjs";
import { createLiveObservationBridge } from "../../../tools/voice-d2-live-provider/live-observation-bridge.mjs";
import { D2_CASE_IDS } from "../../../tools/voice-d2-live-provider/offline-contract.mjs";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import { inspectCandidateSource } from "../../../tools/voice-d2-live-provider/static-inspector.mjs";
import {
  SYNTHETIC_UTTERANCES,
  linear16SampleToUlaw,
} from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const CANDIDATE_SHA = "2ae74ce396874c9a9fb5306faddda313fc585a8c";

// Matches native-provider-observation.ts's digest() and api-observer-proxy
// .mjs's hashOpaqueId() exactly (both sha256 hex of the raw id) -- used to
// prove a REAL wire call_id_sha256 and the API's own hash of the SAME raw
// providerCallId genuinely agree, the way the real system does.
const digest = (value) =>
  createHash("sha256").update(value, "utf8").digest("hex");

function makeJsonResponse(payload, status = 200) {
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

// Drives the SAME formal entry points createApiObserverCore uses in
// production (projectToolExecutionRequest -> onApiRequest, then
// projectToolExecutionObservation -> onApiObservation) without opening a
// listener, connecting to a provider, or touching any global WebSocket.
function runFormalToolExecution(
  bridge,
  {
    caseId,
    sessionId,
    toolName,
    callId,
    generation,
    statusCode,
    responseData,
    proposalRef,
    taskRef,
    decision,
  },
) {
  const requestBodyText = JSON.stringify({
    toolCall: {
      name: toolName,
      args: {
        ...(proposalRef ? { proposal_ref: proposalRef } : {}),
        ...(taskRef ? { task_ref: taskRef } : {}),
        ...(decision ? { decision } : {}),
      },
    },
    trustedContext: {
      providerCallId: callId,
      providerResponseId: `resp_${callId}`,
      providerConnectionGeneration: generation,
    },
  });
  bridge.onApiRequest(
    projectToolExecutionRequest({ requestBodyText, sessionId, caseId }),
  );
  const obs = projectToolExecutionObservation({
    requestBodyText,
    responseBodyText: JSON.stringify({ data: responseData }),
    statusCode,
    elapsedMs: 10,
    sessionId,
    caseId,
  });
  bridge.onApiObservation(obs);
  return obs;
}

function caseHasEvent(timeline, caseId, eventType) {
  return timeline.some(
    (e) => e.case_id === caseId && e.event_type === eventType,
  );
}

test("api-observer-proxy parses real VoiceApiClient wire format, apps/api data envelope, and case_id without forging provider_turn_sha256", () => {
  assert.equal(
    classifyVoiceApiEndpoint("GET", "/callcenter/voice/sessions/sess-42").kind,
    "session_read",
  );
  assert.equal(
    classifyVoiceApiEndpoint(
      "POST",
      "/callcenter/voice/sessions/sess-42/capabilities",
    ).kind,
    "capability_issue",
  );

  // Real VoiceApiClient.executeToolCall wire payload uses default
  // providerResponseId = `resp_${providerCallId}` (per-call, NOT a shared turn).
  const reqBody = JSON.stringify({
    toolCall: {
      name: "search_service_knowledge",
      args: { query: "取消政策", phone: "0912345678" },
    },
    trustedContext: {
      voiceSessionId: "sess-42",
      providerConnectionGeneration: 1,
      providerCallId: "1:fn-call-99",
      providerResponseId: "resp_1:fn-call-99",
    },
  });
  const reqMeta = projectToolExecutionRequest({
    requestBodyText: reqBody,
    sessionId: "sess-42",
    caseId: "VA-A05",
  });
  assert.equal(reqMeta.case_id, "VA-A05");
  assert.equal(reqMeta.tool_name, "search_service_knowledge");
  assert.equal(reqMeta.generation, 1);
  assert.match(reqMeta.call_id_sha256, /^[a-f0-9]{64}$/);
  assert.equal(reqMeta.provider_turn_sha256, undefined);

  // Real apps/api response wraps result in `{ data: { outcome, data: { ... } } }`.
  const obs = projectToolExecutionObservation({
    requestBodyText: reqBody,
    responseBodyText: JSON.stringify({
      data: {
        tool: "search_service_knowledge",
        outcome: "ok",
        data: { operation_id: "op-live-77" },
      },
    }),
    statusCode: 200,
    elapsedMs: 35,
    sessionId: "sess-42",
    caseId: "VA-A05",
  });
  assert.equal(obs.case_id, "VA-A05");
  assert.equal(obs.outcome, "ok");
  assert.equal(obs.has_receipt, true);
  assert.match(obs.receipt_sha256, /^[a-f0-9]{64}$/);
  assert.equal(scanObjectForDeniedPatterns(obs).ok, true);
  assert.equal(JSON.stringify(obs).includes("0912345678"), false);
  assert.equal(JSON.stringify(obs).includes("op-live-77"), false);
});

test("live-observation-bridge + api-observer-core + ARI core wire VA-A01, VA-A02, VA-A04, VA-A05, and VA-R05 end-to-end while keeping VA-R01/R03/R06 fail-closed", async () => {
  let clockMs = 1_000_000;
  const startedAtMs = clockMs;
  const staticInspection = inspectCandidateSource(REPO_ROOT);
  const negativeConfigCheck = { ok: true, ready_status_code: 503 };

  const bridge = createLiveObservationBridge({
    startedAtMs,
    now: () => clockMs,
  });
  const ariCore = new AriLoopbackProtocolCore({
    ariUsername: "d2user",
    ariPassword: "d2password",
    stasisAppName: "drts-voice-d2",
    carrierEndpointName: "drts-d2-trunk",
  });
  const authHeader = `Basic ${Buffer.from("d2user:d2password").toString("base64")}`;
  ariCore.on("observation", (ariObs) => bridge.onAriObservation(ariObs));
  ariCore.on("outbound_audio", (payload) => bridge.onAriOutboundAudio(payload));

  const apiCore = createApiObserverCore({
    upstreamBaseUrl: "https://api.example.invalid",
    expectedCandidateSha: CANDIDATE_SHA,
    requireExactShaMatch: true,
    onRequest: (reqMeta) => bridge.onApiRequest(reqMeta),
    onObservation: (obs) => bridge.onApiObservation(obs),
    fetchImpl: async (url, init) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/tool-executions")) {
        const body = JSON.parse(Buffer.from(init.body).toString("utf8"));
        if (body.toolCall?.name === "respond_to_confirmation") {
          return makeJsonResponse({
            data: {
              tool: "respond_to_confirmation",
              outcome: "pending",
              error_code: "OPERATION_PENDING",
              data: { operation_ref: "op-r05-001", receipt_status: "unknown" },
            },
          });
        }
        if (body.toolCall?.name === "get_operation_status") {
          return makeJsonResponse({
            data: {
              tool: "get_operation_status",
              outcome: "ok",
              data: {
                operation_ref: "op-r05-001",
                status: "succeeded",
                resource_ref: "bk-r05-001",
              },
            },
          });
        }
        return makeJsonResponse({
          data: {
            tool: body.toolCall?.name ?? "search_service_knowledge",
            outcome: "ok",
            data: { receipt_id: "rcpt-live-001" },
          },
        });
      }
      if (pathname.endsWith("/dialogue-snapshot")) {
        return makeJsonResponse({ data: { snapshot: null } });
      }
      return makeJsonResponse({
        data: { session: { voiceSessionId: "sess-1", controlOwner: "ai" } },
      });
    },
  });

  bridge.onWorkerStarted({
    selectedCases: [...D2_CASE_IDS],
    negativeConfigCheck,
  });

  const audibleFrame = new Uint8Array(160).fill(linear16SampleToUlaw(9000));

  function openSyntheticLeg(sessionId) {
    const em = ariCore.handleAriHttpRequest({
      method: "POST",
      path: "/ari/channels/externalMedia",
      query: { format: "ulaw", data: sessionId },
      authHeader,
    });
    return em.body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
  }

  // --- VA-A02: real provider audible response proves 19-tool setupComplete ---
  assert.ok(SYNTHETIC_UTTERANCES["VA-A01"]);
  assert.ok(SYNTHETIC_UTTERANCES["VA-A02"]);
  clockMs += 500;
  bridge.beginCase("VA-A02");
  apiCore.setActiveCase("VA-A02");
  const a02Conn = openSyntheticLeg("sess-a02");
  bridge.onMediaConnected({ caseId: "VA-A02", connectionId: a02Conn });
  clockMs += 400;
  ariCore.handleWorkerMediaFrame(a02Conn, audibleFrame);
  bridge.onMediaSummary({
    caseId: "VA-A02",
    audioSummary: ariCore.getMediaAudioSummary(a02Conn),
  });
  await apiCore.waitForIdle();
  apiCore.setActiveCase(null);
  bridge.onSessionClosed({ caseId: "VA-A02" });
  bridge.endCase("VA-A02");

  // --- VA-A04: tool_dispatched -> 2xx API -> post-tool audio -> 3s handoff poll ---
  clockMs += 500;
  bridge.beginCase("VA-A04");
  apiCore.setActiveCase("VA-A04");
  const a04Conn = openSyntheticLeg("sess-a04");
  bridge.onMediaConnected({ caseId: "VA-A04", connectionId: a04Conn });
  // Periodic attachPbxHandoffWorker GET /sessions/:id poll #1
  await apiCore.handleRequest({
    method: "GET",
    url: "/callcenter/voice/sessions/sess-a04",
  });
  // Real provider tool execution
  clockMs += 400;
  await apiCore.handleRequest({
    method: "POST",
    url: "/callcenter/voice/sessions/sess-a04/tool-executions",
    body: Buffer.from(
      JSON.stringify({
        toolCall: { name: "search_service_knowledge", args: { query: "取消" } },
        trustedContext: {
          providerCallId: "1:call-a04-1",
          providerResponseId: "resp_1:call-a04-1",
          providerConnectionGeneration: 1,
        },
      }),
    ),
  });
  // Provider speaks audible reply after tool result submission
  clockMs += 300;
  ariCore.handleWorkerMediaFrame(a04Conn, audibleFrame);
  // Periodic attachPbxHandoffWorker GET /sessions/:id poll #2 (3s later)
  clockMs += 2_600;
  await apiCore.handleRequest({
    method: "GET",
    url: "/callcenter/voice/sessions/sess-a04",
  });
  bridge.onMediaSummary({
    caseId: "VA-A04",
    audioSummary: ariCore.getMediaAudioSummary(a04Conn),
  });
  await apiCore.waitForIdle();
  apiCore.setActiveCase(null);
  bridge.onSessionClosed({ caseId: "VA-A04" });
  bridge.endCase("VA-A04");

  // --- VA-A05: case-tagged API tool execution observation ---
  clockMs += 500;
  bridge.beginCase("VA-A05");
  apiCore.setActiveCase("VA-A05");
  const a05Conn = openSyntheticLeg("sess-a05");
  bridge.onMediaConnected({ caseId: "VA-A05", connectionId: a05Conn });
  await apiCore.handleRequest({
    method: "POST",
    url: "/callcenter/voice/sessions/sess-a05/tool-executions",
    body: Buffer.from(
      JSON.stringify({
        toolCall: { name: "resolve_location", args: { query: "台北車站" } },
        trustedContext: {
          providerCallId: "1:call-a05-1",
          providerResponseId: "resp_1:call-a05-1",
          providerConnectionGeneration: 1,
        },
      }),
    ),
  });
  await apiCore.waitForIdle();
  apiCore.setActiveCase(null);
  bridge.onSessionClosed({ caseId: "VA-A05" });
  bridge.endCase("VA-A05");

  // --- VA-R05: accepted -> barge-in -> FLUSH_MEDIA -> delayed terminal receipt ---
  clockMs += 500;
  bridge.beginCase("VA-R05");
  const r05Conn = openSyntheticLeg("sess-r05");
  let r05BargeHookRan = false;
  apiCore.setActiveCase("VA-R05", {
    faultProfile: { mode: "va_r05_late_terminal", lateTerminalDelayMs: 250 },
    onBeforeDelayedResponse: async () => {
      r05BargeHookRan = true;
      bridge.onCallerBargeInSent({ caseId: "VA-R05", connectionId: r05Conn });
      // Unmodified worker NativeVoiceCallRoute.handleBargeIn() sends FLUSH_MEDIA
      ariCore.handleWorkerMediaFrame(r05Conn, "FLUSH_MEDIA");
    },
  });
  bridge.onMediaConnected({ caseId: "VA-R05", connectionId: r05Conn });
  await apiCore.handleRequest({
    method: "POST",
    url: "/callcenter/voice/sessions/sess-r05/tool-executions",
    body: Buffer.from(
      JSON.stringify({
        toolCall: { name: "respond_to_confirmation", args: {} },
        trustedContext: {
          providerCallId: "1:call-r05-accept",
          providerResponseId: "resp_1:call-r05-accept",
          providerConnectionGeneration: 1,
        },
      }),
    ),
  });
  assert.equal(bridge.hasOperationAccepted("VA-R05"), true);
  await apiCore.handleRequest({
    method: "POST",
    url: "/callcenter/voice/sessions/sess-r05/tool-executions",
    body: Buffer.from(
      JSON.stringify({
        toolCall: {
          name: "get_operation_status",
          args: { operation_ref: "op-r05-001" },
        },
        trustedContext: {
          providerCallId: "1:call-r05-status",
          providerResponseId: "resp_1:call-r05-status",
          providerConnectionGeneration: 1,
        },
      }),
    ),
  });
  assert.equal(r05BargeHookRan, true);
  await apiCore.waitForIdle();
  apiCore.setActiveCase(null);
  bridge.onSessionClosed({ caseId: "VA-R05" });
  bridge.endCase("VA-R05");

  // --- VA-R03: reverse-order API delay active, but NO forged provider_turn_sha256 ---
  clockMs += 500;
  bridge.beginCase("VA-R03");
  apiCore.setActiveCase("VA-R03", {
    faultProfile: {
      mode: "va_r03_reverse_order",
      slowToolDelayMs: 400,
      fastToolDelayMs: 50,
    },
  });
  const r03Conn = openSyntheticLeg("sess-r03");
  bridge.onMediaConnected({ caseId: "VA-R03", connectionId: r03Conn });
  await Promise.all([
    apiCore.handleRequest({
      method: "POST",
      url: "/callcenter/voice/sessions/sess-r03/tool-executions",
      body: Buffer.from(
        JSON.stringify({
          toolCall: { name: "get_booking", args: {} },
          trustedContext: {
            providerCallId: "1:call-r03-slow",
            providerResponseId: "resp_1:call-r03-slow",
            providerConnectionGeneration: 1,
          },
        }),
      ),
    }),
    apiCore.handleRequest({
      method: "POST",
      url: "/callcenter/voice/sessions/sess-r03/tool-executions",
      body: Buffer.from(
        JSON.stringify({
          toolCall: { name: "search_service_knowledge", args: {} },
          trustedContext: {
            providerCallId: "1:call-r03-fast",
            providerResponseId: "resp_1:call-r03-fast",
            providerConnectionGeneration: 1,
          },
        }),
      ),
    }),
  ]);
  ariCore.handleWorkerMediaFrame(r03Conn, audibleFrame);
  await apiCore.waitForIdle();
  apiCore.setActiveCase(null);
  bridge.onSessionClosed({ caseId: "VA-R03" });
  bridge.endCase("VA-R03");

  // --- VA-A01 shares the verified formal main() boot/session trace ---
  bridge.finalizeVaA01SharedBoot({ selectedCases: [...D2_CASE_IDS] });

  const { timeline, apiObservations, mediaAudioSummaries } = bridge.getState();

  // Verify privacy gate across ALL emitted events and API observations.
  assert.equal(
    scanObjectForDeniedPatterns({ timeline, apiObservations }).ok,
    true,
  );
  // Verify VA-R03 fast tool genuinely returned before slow tool on API proxy.
  const r03Api = apiObservations.filter(
    (o) => o.case_id === "VA-R03" && o.kind === "tool_execution",
  );
  assert.equal(r03Api.length, 2);
  assert.equal(r03Api[0].tool_name, "search_service_knowledge");
  assert.equal(r03Api[1].tool_name, "get_booking");
  assert.ok(r03Api[1].boundary_delay_ms >= 400);

  const evaluated = evaluateAllCases({
    selectedCases: [...D2_CASE_IDS],
    dryRun: false,
    provider: "gemini_live",
    events: timeline,
    apiObservations,
    mediaAudioSummaries,
    staticInspection,
    negativeConfigCheck,
  });

  // 5 live-wired cases genuinely reach pass through real boundary observations.
  assert.equal(evaluated["VA-A01"].status, "pass");
  assert.equal(evaluated["VA-A02"].status, "pass");
  assert.equal(evaluated["VA-A04"].status, "pass");
  assert.equal(evaluated["VA-A05"].status, "pass");
  assert.equal(evaluated["VA-R05"].status, "pass");

  // 3 cases requiring OpenAI delta / provider-wire turn or disconnect seam remain honestly not_run.
  assert.equal(evaluated["VA-R01"].status, "not_run");
  assert.equal(
    evaluated["VA-R01"].reason,
    "provider_protocol_has_no_arguments_delta",
  );
  assert.equal(evaluated["VA-R03"].status, "not_run");
  assert.equal(evaluated["VA-R03"].reason, "no_hosted_evidence");
  assert.equal(evaluated["VA-R06"].status, "not_run");
  assert.equal(evaluated["VA-R06"].reason, "no_hosted_evidence");
});

test("fail-closed invariants hold when real evidence is missing and standalone VA-A01 reserves 1 budget session", () => {
  const standaloneBudget = reserveRunBudget({
    cases: ["VA-A01"],
    dry_run: false,
    provider: "gemini_live",
    includes_tts: true,
  });
  assert.equal(standaloneBudget.ok, true);
  assert.equal(standaloneBudget.planned_provider_sessions, 1);

  const staticInspection = inspectCandidateSource(REPO_ROOT);
  const bridge = createLiveObservationBridge({
    startedAtMs: 1000,
    now: () => 2000,
  });
  bridge.onWorkerStarted({
    selectedCases: ["VA-A02", "VA-A04", "VA-R05"],
    negativeConfigCheck: { ok: true, ready_status_code: 503 },
  });

  // VA-A02 receives only silence and a stray frame from another connection -> MUST NOT pass.
  bridge.beginCase("VA-A02");
  bridge.onMediaConnected({ caseId: "VA-A02", connectionId: "conn-silent" });
  bridge.onAriOutboundAudio({
    caseId: "VA-A02",
    connectionId: "conn-silent",
    rms: 0.001,
  });
  bridge.onAriOutboundAudio({
    caseId: "VA-A02",
    connectionId: "conn-stale-other",
    rms: 0.5,
  });
  bridge.endCase("VA-A02");

  // VA-A04 with 1:1 tool-executor GET /sessions + POST /capabilities pairs (no
  // standalone handoff worker polling) MUST NOT emit handoff_event_observed.
  let t = 5_000;
  const a04Bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => t,
  });
  a04Bridge.onWorkerStarted({
    selectedCases: ["VA-A04"],
    negativeConfigCheck: { ok: true, ready_status_code: 503 },
  });
  a04Bridge.beginCase("VA-A04");
  a04Bridge.onMediaConnected({ caseId: "VA-A04", connectionId: "conn-a04" });
  const sessHash = "f".repeat(64);
  a04Bridge.onApiObservation({
    case_id: "VA-A04",
    kind: "session_read",
    status_code: 200,
    session_sha256: sessHash,
  });
  a04Bridge.onApiRequest({
    case_id: "VA-A04",
    kind: "capability_issue",
    session_sha256: sessHash,
  });
  t += 3_000;
  a04Bridge.onApiObservation({
    case_id: "VA-A04",
    kind: "session_read",
    status_code: 200,
    session_sha256: sessHash,
  });
  a04Bridge.onApiRequest({
    case_id: "VA-A04",
    kind: "capability_issue",
    session_sha256: sessHash,
  });
  assert.equal(
    a04Bridge
      .getState()
      .timeline.some((e) => e.event_type === "handoff_event_observed"),
    false,
  );

  // VA-R05 receives pending + barge-in + stray flush from another connection -> must FAIL.
  bridge.beginCase("VA-R05");
  bridge.onMediaConnected({ caseId: "VA-R05", connectionId: "conn-r05" });
  bridge.onApiObservation({
    case_id: "VA-R05",
    kind: "tool_execution",
    tool_name: "respond_to_confirmation",
    status_code: 201,
    outcome: "pending",
    error_code: "OPERATION_PENDING",
    has_receipt: true,
    receipt_sha256: "a".repeat(64),
  });
  bridge.onCallerBargeInSent({ caseId: "VA-R05", connectionId: "conn-r05" });
  bridge.onAriObservation({
    kind: "external_media_flush",
    connection_id: "conn-stale-other",
  });
  bridge.endCase("VA-R05");

  const { timeline, apiObservations, mediaAudioSummaries } = bridge.getState();
  const evaluated = evaluateAllCases({
    selectedCases: ["VA-A02", "VA-A04", "VA-R05"],
    dryRun: false,
    provider: "gemini_live",
    events: timeline,
    apiObservations,
    mediaAudioSummaries,
    staticInspection,
    negativeConfigCheck: { ok: true, ready_status_code: 503 },
  });

  assert.equal(evaluated["VA-A02"].status, "not_run");
  assert.equal(evaluated["VA-A04"].status, "not_run");
  assert.equal(evaluated["VA-R05"].status, "fail");
});

// D2 R06 was crediting two kinds of unrelated observations as recovery
// evidence: (1) ANY generation>=2 2xx tool_execution as `proposal_revalidated`
// regardless of which proposal it concerned, and (2) ANY HTTP 409 (or a
// generic error_code) as `stale_generation_rejected`, which also silently
// conflated an expired-proposal rejection with a genuinely stale connection
// generation. These tests reproduce both misjudgments through the same
// formal entry points createApiObserverCore uses in production
// (projectToolExecutionRequest/projectToolExecutionObservation feeding
// bridge.onApiRequest/onApiObservation) and prove the fix no longer
// fabricates evidence for them, while a genuinely correlated recovery still
// produces both events.
test("VA-R06 an unrelated generation>=2 get_operation_status success is NOT proposal_revalidated evidence", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-unrelated-success",
    toolName: "get_operation_status",
    callId: "1:call-r06-unrelated",
    generation: 2,
    statusCode: 200,
    responseData: {
      tool: "get_operation_status",
      outcome: "ok",
      data: { operation_id: "op-r06-unrelated" },
    },
  });
  bridge.endCase("VA-R06");

  const { timeline, apiObservations } = bridge.getState();
  assert.equal(caseHasEvent(timeline, "VA-R06", "proposal_revalidated"), false);
  assert.equal(
    caseHasEvent(timeline, "VA-R06", "stale_generation_rejected"),
    false,
  );
  assert.equal(
    scanObjectForDeniedPatterns({ timeline, apiObservations }).ok,
    true,
  );
});

test("VA-R06 a generic 409 with no stale-generation error_code is NOT stale_generation_rejected evidence", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-unrelated-conflict",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-conflict",
    generation: 1,
    statusCode: 409,
    // No error_code at all: an ordinary conflict unrelated to generation fencing.
    responseData: {
      outcome: "rejected",
      data: { operation_id: "op-r06-conflict" },
    },
  });
  bridge.endCase("VA-R06");

  const { timeline } = bridge.getState();
  assert.equal(
    caseHasEvent(timeline, "VA-R06", "stale_generation_rejected"),
    false,
  );
});

test("VA-R06 PROPOSAL_EXPIRED is a distinct failure mode and is NOT conflated with stale_generation_rejected", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-expired-proposal",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-expired",
    generation: 1,
    statusCode: 409,
    responseData: {
      error_code: "PROPOSAL_EXPIRED",
      outcome: "rejected",
      data: { operation_id: "op-r06-expired" },
    },
  });
  bridge.endCase("VA-R06");

  const { timeline } = bridge.getState();
  assert.equal(
    caseHasEvent(timeline, "VA-R06", "stale_generation_rejected"),
    false,
  );
});

test("VA-R06 non-existent STALE_GENERATION code never emits stale_generation_rejected or unlocks proposal_revalidated", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-cross-proposal",
    toolName: "get_operation_status",
    callId: "1:call-r06-a-retry",
    generation: 1,
    statusCode: 409,
    responseData: {
      error_code: "STALE_GENERATION",
      outcome: "rejected",
      data: { operation_id: "op-r06-A" },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-cross-proposal",
    toolName: "get_operation_status",
    callId: "1:call-r06-b-status",
    generation: 2,
    statusCode: 200,
    responseData: {
      tool: "get_operation_status",
      outcome: "ok",
      data: { operation_id: "op-r06-B" },
    },
  });
  bridge.endCase("VA-R06");

  const { timeline } = bridge.getState();
  assert.equal(
    caseHasEvent(timeline, "VA-R06", "stale_generation_rejected"),
    false,
  );
  assert.equal(caseHasEvent(timeline, "VA-R06", "proposal_revalidated"), false);
});

test("VA-R06 non-existent VOICE_GENERATION_STALE code never emits stale_generation_rejected or unlocks proposal_revalidated", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-same-gen",
    toolName: "get_operation_status",
    callId: "1:call-r06-same-gen-1",
    generation: 1,
    statusCode: 409,
    responseData: {
      error_code: "VOICE_GENERATION_STALE",
      outcome: "rejected",
      data: { operation_id: "op-r06-same-gen" },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-same-gen",
    toolName: "get_operation_status",
    callId: "1:call-r06-same-gen-2",
    generation: 1,
    statusCode: 200,
    responseData: {
      tool: "get_operation_status",
      outcome: "ok",
      data: { operation_id: "op-r06-same-gen" },
    },
  });
  bridge.endCase("VA-R06");

  const { timeline } = bridge.getState();
  assert.equal(
    caseHasEvent(timeline, "VA-R06", "stale_generation_rejected"),
    false,
  );
  assert.equal(caseHasEvent(timeline, "VA-R06", "proposal_revalidated"), false);
});

test("VA-R06 a re-prepared and confirmed post-reconnect proposal for the SAME job emits proposal_revalidated exactly once under replay", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-genuine",
    toolName: "prepare_booking",
    callId: "1:call-r06-job1-prep",
    generation: 1,
    statusCode: 201,
    responseData: {
      tool: "prepare_booking",
      outcome: "ok",
      data: {
        task_ref: "task-r06-1",
        operation_ref: "op-r06-1",
        proposal_ref: "prop-r06-1",
      },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-genuine",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-job1-commit",
    proposalRef: "prop-r06-1",
    decision: "confirm",
    generation: 1,
    statusCode: 201,
    responseData: {
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: { operation_ref: "op-r06-1", receipt_status: "succeeded" },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-genuine",
    toolName: "prepare_booking",
    callId: "1:call-r06-job2-prep",
    generation: 1,
    statusCode: 201,
    responseData: {
      tool: "prepare_booking",
      outcome: "ok",
      data: {
        task_ref: "task-r06-2",
        operation_ref: "op-r06-2",
        proposal_ref: "prop-r06-2-old",
      },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-genuine",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-job2-expired",
    proposalRef: "prop-r06-2-old",
    decision: "confirm",
    generation: 1,
    statusCode: 201,
    responseData: {
      error_code: "PROPOSAL_EXPIRED",
      outcome: "rejected",
      data: {},
    },
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 2,
    event_type: "provider_disconnected",
    termination: "close",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "2".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-genuine",
    toolName: "prepare_booking",
    callId: "2:call-r06-job2-reprep",
    taskRef: "task-r06-2",
    generation: 2,
    statusCode: 201,
    responseData: {
      tool: "prepare_booking",
      outcome: "ok",
      data: {
        task_ref: "task-r06-2",
        operation_ref: "op-r06-2",
        proposal_ref: "prop-r06-2-new",
      },
    },
  });
  const revalidation = runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-genuine",
    toolName: "respond_to_confirmation",
    callId: "2:call-r06-job2-confirm",
    proposalRef: "prop-r06-2-new",
    decision: "confirm",
    generation: 2,
    statusCode: 201,
    responseData: {
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: { operation_ref: "op-r06-2", receipt_status: "succeeded" },
    },
  });
  // Replaying the exact same revalidation observation must not duplicate evidence.
  bridge.onApiObservation(revalidation);
  bridge.endCase("VA-R06");

  const { timeline, apiObservations } = bridge.getState();
  assert.equal(
    timeline.filter(
      (e) =>
        e.case_id === "VA-R06" && e.event_type === "stale_generation_rejected",
    ).length,
    0,
  );
  assert.equal(
    timeline.filter(
      (e) => e.case_id === "VA-R06" && e.event_type === "proposal_revalidated",
    ).length,
    1,
  );
  const revalidatedEvent = timeline.find(
    (e) => e.case_id === "VA-R06" && e.event_type === "proposal_revalidated",
  );
  assert.equal(revalidatedEvent.generation, 2);
  assert.equal(
    revalidatedEvent.correlation_sha256,
    revalidation.call_id_sha256 ??
      revalidation.receipt_sha256 ??
      revalidation.session_sha256,
  );
  assert.equal(
    scanObjectForDeniedPatterns({ timeline, apiObservations }).ok,
    true,
  );
  assert.equal(JSON.stringify(timeline).includes("op-r06-2"), false);
});

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212: bridge.onProviderWireObservation
// is the harness side of provider-wire-observer.mjs's opt-in subscription to
// the worker's own subscribeNativeProviderObservation (hosted-native-
// websocket.ts). These tests drive it with the SAME real event shapes
// native-provider-observation.ts emits (never fabricated), and prove the
// full-fidelity fields it needs (call_id_sha256/connection_sha256/sequence/
// provider_turn_sha256/tool_name) survive on a channel validateEvidenceEvent
// never touches, while the public timeline stays allowlist-stripped.
test("VA-R01 (openai) real provider-wire argument_delta/arguments_complete/tool_result_sent reach a genuine pass through onProviderWireObservation", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R01");

  const connection = "3".repeat(64);
  const rawCallId = "fn-call-r01-1";
  const callIdHash = digest(rawCallId);
  const turn = "5".repeat(64);

  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connection,
    sequence: 1,
    event_type: "provider_connected",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connection,
    sequence: 2,
    event_type: "argument_delta",
    call_id_sha256: callIdHash,
    provider_turn_sha256: turn,
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connection,
    sequence: 3,
    event_type: "arguments_complete",
    call_id_sha256: callIdHash,
    provider_turn_sha256: turn,
    tool_name: "search_service_knowledge",
  });

  const requestBodyText = JSON.stringify({
    toolCall: { name: "search_service_knowledge", args: {} },
    trustedContext: {
      providerCallId: rawCallId,
      providerResponseId: "resp-genuine-r01-turn",
      providerConnectionGeneration: 1,
    },
  });
  bridge.onApiRequest(
    projectToolExecutionRequest({
      requestBodyText,
      sessionId: "sess-r01",
      caseId: "VA-R01",
    }),
  );
  const obs = projectToolExecutionObservation({
    requestBodyText,
    responseBodyText: JSON.stringify({
      data: { outcome: "ok", data: { receipt_id: "rcpt-r01" } },
    }),
    statusCode: 200,
    elapsedMs: 10,
    sessionId: "sess-r01",
    caseId: "VA-R01",
  });
  bridge.onApiObservation(obs);

  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connection,
    sequence: 4,
    event_type: "tool_result_sent",
    call_id_sha256: callIdHash,
    provider_turn_sha256: turn,
    tool_name: "search_service_knowledge",
  });

  const { timeline, apiObservations, evaluationEvents } = bridge.getState();
  // The public timeline stays allowlist-stripped -- never carries wire-only
  // identity fields -- while evaluationEvents (never written to
  // timeline.json by job-runner.mjs) carries the full fidelity needed, in
  // the SAME true chronological order the bridge actually observed it in.
  assert.equal(
    timeline.some((e) => "call_id_sha256" in e || "connection_sha256" in e),
    false,
  );
  const wireRows = evaluationEvents.filter((e) => "connection_sha256" in e);
  assert.ok(wireRows.length >= 4);
  assert.ok(wireRows.every((e) => e.case_id === "VA-R01"));
  assert.ok(wireRows.some((e) => e.call_id_sha256 === callIdHash));

  const evaluated = evaluateAllCases({
    selectedCases: ["VA-R01"],
    dryRun: false,
    provider: "openai_realtime",
    events: evaluationEvents,
    apiObservations,
  });
  assert.equal(evaluated["VA-R01"].status, "pass");
  assert.equal(
    scanObjectForDeniedPatterns({ timeline, apiObservations }).ok,
    true,
  );
});

test("VA-R06 session_reconnected is derived only from a genuinely DIFFERENT real connection observed after a genuine disconnect, never fabricated", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  const connA = "1".repeat(64);
  const connB = "2".repeat(64);

  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connA,
    sequence: 1,
    event_type: "provider_connected",
  });
  assert.equal(
    bridge
      .getState()
      .timeline.some((e) => e.event_type === "session_reconnected"),
    false,
  );

  // A re-emitted open on the SAME connection (no genuine disconnect yet,
  // and not even a different connection) must never be mistaken for one.
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connA,
    sequence: 2,
    event_type: "provider_connected",
  });
  assert.equal(
    bridge
      .getState()
      .timeline.some((e) => e.event_type === "session_reconnected"),
    false,
  );

  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connA,
    sequence: 3,
    event_type: "provider_disconnected",
    termination: "close",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connB,
    sequence: 1,
    event_type: "provider_connected",
  });

  const { timeline, evaluationEvents } = bridge.getState();
  // provider_disconnected is one of the four wire event types
  // validateEvidenceEvent's public allowlist recognizes (VOICE-W7-D2-
  // PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F1]) -- case-results.json
  // cites timeline.json#VA-R06 as this case's evidence, so the bridge must
  // project it there too, allowlist-stripped (never carrying
  // connection_sha256/sequence/provider itself).
  const publicDisconnect = timeline.find(
    (e) => e.event_type === "provider_disconnected",
  );
  assert.ok(publicDisconnect);
  assert.equal(publicDisconnect.case_id, "VA-R06");
  assert.equal(publicDisconnect.correlation_sha256, connA);
  assert.equal("connection_sha256" in publicDisconnect, false);
  assert.equal("sequence" in publicDisconnect, false);
  // ...and genuinely present with full fidelity on the internal channel
  // evaluateAllCases reads (never duplicated -- exactly one entry).
  assert.equal(
    evaluationEvents.filter((e) => e.event_type === "provider_disconnected")
      .length,
    1,
  );
  const reconnect = timeline.find(
    (e) => e.event_type === "session_reconnected",
  );
  assert.ok(reconnect);
  assert.equal(reconnect.generation, 2);
  assert.equal(reconnect.case_id, "VA-R06");

  // Reconnecting a SECOND time must not re-emit the signal (observed exactly
  // once per case, matching every other `*Emitted` guard in this module).
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connB,
    sequence: 2,
    event_type: "provider_disconnected",
    termination: "close",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "3".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  assert.equal(
    bridge
      .getState()
      .timeline.filter((e) => e.event_type === "session_reconnected").length,
    1,
  );
});

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F1] (PROBE_5): a
// delayed provider_disconnected for an EARLIER case's connection, delivered
// asynchronously over IPC after endCase() has already moved activeCaseId to
// a DIFFERENT, later case, must never leak into that later case or taint
// its first real connection with a false session_reconnected.
test("VA-R06 session_reconnected is not fabricated by a cross-case leaked disconnect from an earlier case's connection", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  const connA = "4".repeat(64);
  const connB = "5".repeat(64);

  bridge.beginCase("VA-R05");
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connA,
    sequence: 1,
    event_type: "provider_connected",
  });
  bridge.endCase("VA-R05");

  bridge.beginCase("VA-R06");
  // The async IPC delivery for VA-R05's OWN disconnect arrives late, after
  // VA-R06 is already the active case.
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connA,
    sequence: 2,
    event_type: "provider_disconnected",
    termination: "close",
  });
  // VA-R06's first-ever real connection.
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connB,
    sequence: 1,
    event_type: "provider_connected",
  });
  bridge.endCase("VA-R06");

  const { timeline, evaluationEvents } = bridge.getState();
  assert.equal(
    timeline.some(
      (e) => e.case_id === "VA-R06" && e.event_type === "session_reconnected",
    ),
    false,
  );
  // The leaked disconnect is attributed to the case that actually opened
  // connA (VA-R05), never to whichever case happened to be active when the
  // delayed IPC event arrived.
  const leakedDisconnect = evaluationEvents.find(
    (e) =>
      e.event_type === "provider_disconnected" && e.connection_sha256 === connA,
  );
  assert.ok(leakedDisconnect);
  assert.equal(leakedDisconnect.case_id, "VA-R05");
  assert.equal(
    timeline.some(
      (e) => e.case_id === "VA-R05" && e.event_type === "provider_disconnected",
    ),
    true,
  );
  assert.equal(
    timeline.some(
      (e) => e.case_id === "VA-R06" && e.event_type === "provider_disconnected",
    ),
    false,
  );
});

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F1]: a wire event
// claiming a provider different from the run's actual
// expectedWireProvider (e.g. a cross-contaminated or forged observation)
// must never be attributed to any case.
test("onProviderWireObservation drops a wire event whose provider does not match expectedWireProvider", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
    expectedWireProvider: "openai",
  });
  bridge.beginCase("VA-R06");
  bridge.onProviderWireObservation({
    provider: "gemini_vertex",
    connection_sha256: "6".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  const { timeline, evaluationEvents } = bridge.getState();
  assert.equal(evaluationEvents.length, 0);
  assert.equal(timeline.length, 0);
});

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F1]: re-seeing an
// already-bound connection_sha256 (e.g. a duplicate/replayed
// provider_connected on the SAME real socket) must never increment
// providerConnectCount a second time.
test("re-observing the same connection_sha256 does not double-count providerConnectCount", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  const connA = "7".repeat(64);
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connA,
    sequence: 1,
    event_type: "provider_connected",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connA,
    sequence: 2,
    event_type: "provider_disconnected",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: connA,
    sequence: 3,
    event_type: "provider_connected",
  });
  const { timeline } = bridge.getState();
  // Re-seeing connA (never a genuinely different connection) must never be
  // mistaken for the reconnect it is gated behind.
  assert.equal(
    timeline.some((e) => e.event_type === "session_reconnected"),
    false,
  );
});

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](a) (PROBE_3A):
// VoiceBookingController.executeToolCall returns HTTP 201 (NestJS's
// default POST status) for EVERY VoiceToolExecutionResult, including a
// genuinely rejected PROPOSAL_EXPIRED one -- the bridge must recognize this
// from error_code alone, never only from a non-2xx status code.
// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](c): a POST
// dialogue_snapshot (voice-api-client.ts's persistDialogueSnapshot, the
// pre-disconnect SAVE) must never satisfy snapshot_loaded, which only ever
// claims the authoritative post-disconnect RESTORE.
test("dialogue_snapshot does not emit snapshot_loaded for a POST (pre-disconnect save)", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 2,
    event_type: "provider_disconnected",
  });
  bridge.onApiObservation({
    case_id: "VA-R06",
    kind: "dialogue_snapshot",
    status_code: 200,
    http_method: "POST",
  });
  const { timeline } = bridge.getState();
  assert.equal(caseHasEvent(timeline, "VA-R06", "snapshot_loaded"), false);
});

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](c): a GET
// dialogue_snapshot witnessed BEFORE any genuine provider_disconnected for
// this case is not the authoritative post-disconnect restore either.
test("dialogue_snapshot does not emit snapshot_loaded for a GET witnessed before any disconnect", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  bridge.onApiObservation({
    case_id: "VA-R06",
    kind: "dialogue_snapshot",
    status_code: 200,
    http_method: "GET",
  });
  const { timeline } = bridge.getState();
  assert.equal(caseHasEvent(timeline, "VA-R06", "snapshot_loaded"), false);
});

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](c) (PROBE_4B):
// scenario-evaluator.mjs's VA-R06 evaluation never checked that
// session_reconnected/snapshot_loaded/proposal_revalidated were genuinely
// witnessed AFTER (not merely present anywhere alongside) their own
// provider_disconnected -- out-of-order crafted events, with zero
// apiObservations, must never pass.
test("VA-R06 out-of-order session_reconnected/snapshot_loaded/proposal_revalidated before provider_disconnected never passes", () => {
  const events = [
    { case_id: "VA-R06", event_type: "snapshot_loaded" },
    { case_id: "VA-R06", event_type: "session_reconnected", generation: 2 },
    { case_id: "VA-R06", event_type: "proposal_revalidated", generation: 2 },
    {
      case_id: "VA-R06",
      event_type: "stale_generation_rejected",
      generation: 1,
    },
    { case_id: "VA-R06", event_type: "provider_disconnected" },
  ];
  const result = evaluateAllCases({
    selectedCases: ["VA-R06"],
    dryRun: false,
    provider: "gemini_live",
    events,
    apiObservations: [],
  })["VA-R06"];
  assert.notEqual(result.status, "pass");
});

test("VA-R06 PROPOSAL_EXPIRED is recognized even when the real controller returns HTTP 201 for the rejection", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-201-expired",
    toolName: "prepare_booking",
    callId: "1:call-r06-201-job1-prep",
    generation: 1,
    statusCode: 201,
    responseData: {
      tool: "prepare_booking",
      outcome: "ok",
      data: {
        task_ref: "task-r06-201-1",
        operation_ref: "op-r06-201-1",
        proposal_ref: "prop-r06-201-1",
      },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-201-expired",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-201-job1-commit",
    proposalRef: "prop-r06-201-1",
    decision: "confirm",
    generation: 1,
    statusCode: 201,
    responseData: {
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: { operation_ref: "op-r06-201-1", receipt_status: "succeeded" },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-201-expired",
    toolName: "prepare_booking",
    callId: "1:call-r06-201-job2-prep",
    generation: 1,
    statusCode: 201,
    responseData: {
      tool: "prepare_booking",
      outcome: "ok",
      data: {
        task_ref: "task-r06-201-2",
        operation_ref: "op-r06-201-2",
        proposal_ref: "prop-r06-201-expired",
      },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-201-expired",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-201-expired",
    proposalRef: "prop-r06-201-expired",
    decision: "confirm",
    generation: 1,
    statusCode: 201,
    // The real controller's actual PROPOSAL_EXPIRED rejection body carries
    // an empty `data: {}`.
    responseData: {
      error_code: "PROPOSAL_EXPIRED",
      outcome: "rejected",
      data: {},
    },
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 2,
    event_type: "provider_disconnected",
    termination: "close",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "2".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-201-expired",
    toolName: "prepare_booking",
    callId: "2:call-r06-201-job2-reprep",
    taskRef: "task-r06-201-2",
    generation: 2,
    statusCode: 201,
    responseData: {
      tool: "prepare_booking",
      outcome: "ok",
      data: {
        task_ref: "task-r06-201-2",
        operation_ref: "op-r06-201-2",
        proposal_ref: "prop-r06-201-new",
      },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-201-expired",
    toolName: "respond_to_confirmation",
    callId: "2:call-r06-201-expired-retry",
    proposalRef: "prop-r06-201-new",
    decision: "confirm",
    generation: 2,
    statusCode: 201,
    responseData: {
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: { operation_ref: "op-r06-201-2", receipt_status: "succeeded" },
    },
  });
  const { timeline } = bridge.getState();
  assert.equal(caseHasEvent(timeline, "VA-R06", "proposal_revalidated"), true);
});

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](a) (PROBE_3B):
// a SECOND rejected HTTP 201 PROPOSAL_EXPIRED at a later generation must
// never itself be credited as the genuine success that proves revalidation.
test("VA-R06 a second rejected HTTP 201 PROPOSAL_EXPIRED at a later generation is never credited as proposal_revalidated", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-201-double-reject",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-double-reject",
    proposalRef: "prop-r06-double-reject",
    generation: 1,
    statusCode: 409,
    responseData: {
      error_code: "PROPOSAL_EXPIRED",
      outcome: "rejected",
      data: {},
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-201-double-reject",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-double-reject-retry",
    proposalRef: "prop-r06-double-reject",
    generation: 2,
    statusCode: 201,
    responseData: {
      error_code: "PROPOSAL_EXPIRED",
      outcome: "rejected",
      data: {},
    },
  });
  const { timeline } = bridge.getState();
  assert.equal(caseHasEvent(timeline, "VA-R06", "proposal_revalidated"), false);
});

test("VA-R06 PROPOSAL_EXPIRED revalidated via re-prepared same job at generation>=2 credits proposal_revalidated independently of stale_generation_rejected", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-expired-only",
    toolName: "prepare_booking",
    callId: "1:call-r06-exp-job1-prep",
    generation: 1,
    statusCode: 201,
    responseData: {
      tool: "prepare_booking",
      outcome: "ok",
      data: {
        task_ref: "task-r06-exp-1",
        operation_ref: "op-r06-exp-1",
        proposal_ref: "prop-r06-exp-1",
      },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-expired-only",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-exp-job1-commit",
    proposalRef: "prop-r06-exp-1",
    decision: "confirm",
    generation: 1,
    statusCode: 201,
    responseData: {
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: { operation_ref: "op-r06-exp-1", receipt_status: "succeeded" },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-expired-only",
    toolName: "prepare_booking",
    callId: "1:call-r06-exp-job2-prep",
    generation: 1,
    statusCode: 201,
    responseData: {
      tool: "prepare_booking",
      outcome: "ok",
      data: {
        task_ref: "task-r06-exp-2",
        operation_ref: "op-r06-exp-2",
        proposal_ref: "prop-r06-expired-only",
      },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-expired-only",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-expired-only",
    proposalRef: "prop-r06-expired-only",
    decision: "confirm",
    generation: 1,
    statusCode: 201,
    responseData: {
      error_code: "PROPOSAL_EXPIRED",
      outcome: "rejected",
      data: {},
    },
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 2,
    event_type: "provider_disconnected",
    termination: "close",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "2".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-expired-only",
    toolName: "prepare_booking",
    callId: "2:call-r06-exp-job2-reprep",
    taskRef: "task-r06-exp-2",
    generation: 2,
    statusCode: 201,
    responseData: {
      tool: "prepare_booking",
      outcome: "ok",
      data: {
        task_ref: "task-r06-exp-2",
        operation_ref: "op-r06-exp-2",
        proposal_ref: "prop-r06-expired-only-new",
      },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-expired-only",
    toolName: "respond_to_confirmation",
    callId: "2:call-r06-expired-only-retry",
    proposalRef: "prop-r06-expired-only-new",
    decision: "confirm",
    generation: 2,
    statusCode: 201,
    responseData: {
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: { operation_ref: "op-r06-exp-2", receipt_status: "succeeded" },
    },
  });
  bridge.endCase("VA-R06");

  const { timeline } = bridge.getState();
  assert.equal(
    caseHasEvent(timeline, "VA-R06", "stale_generation_rejected"),
    false,
  );
  assert.equal(caseHasEvent(timeline, "VA-R06", "proposal_revalidated"), true);
});

test("VA-R06 an operation already completed before disconnect must not be re-dispatched after reconnect", () => {
  function buildBaseRecovery() {
    const bridge = createLiveObservationBridge({
      startedAtMs: 1_000,
      now: () => 2_000,
    });
    bridge.beginCase("VA-R06");
    bridge.onProviderWireObservation({
      provider: "openai",
      connection_sha256: "1".repeat(64),
      sequence: 1,
      event_type: "provider_connected",
    });

    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-old-op",
      toolName: "prepare_booking",
      callId: "1:call-r06-old-prep",
      generation: 1,
      statusCode: 201,
      responseData: {
        tool: "prepare_booking",
        outcome: "ok",
        data: {
          task_ref: "task-r06-old",
          operation_ref: "op-r06-old",
          proposal_ref: "prop-r06-old",
        },
      },
    });
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-old-op",
      toolName: "respond_to_confirmation",
      callId: "1:call-r06-old-op",
      proposalRef: "prop-r06-old",
      decision: "confirm",
      generation: 1,
      statusCode: 201,
      responseData: {
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: { operation_ref: "op-r06-old", receipt_status: "succeeded" },
      },
    });
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-old-op",
      toolName: "prepare_booking",
      callId: "1:call-r06-expired-prep",
      generation: 1,
      statusCode: 201,
      responseData: {
        tool: "prepare_booking",
        outcome: "ok",
        data: {
          task_ref: "task-r06-expired",
          operation_ref: "op-r06-expired",
          proposal_ref: "prop-r06-expired",
        },
      },
    });
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-old-op",
      toolName: "respond_to_confirmation",
      callId: "1:call-r06-expired",
      proposalRef: "prop-r06-expired",
      decision: "confirm",
      generation: 1,
      statusCode: 201,
      responseData: {
        error_code: "PROPOSAL_EXPIRED",
        outcome: "rejected",
        data: {},
      },
    });

    bridge.onProviderWireObservation({
      provider: "openai",
      connection_sha256: "1".repeat(64),
      sequence: 2,
      event_type: "provider_disconnected",
      termination: "close",
    });
    bridge.onProviderWireObservation({
      provider: "openai",
      connection_sha256: "2".repeat(64),
      sequence: 1,
      event_type: "provider_connected",
    });

    bridge.onApiObservation({
      case_id: "VA-R06",
      kind: "dialogue_snapshot",
      status_code: 200,
      http_method: "GET",
    });

    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-old-op",
      toolName: "prepare_booking",
      callId: "2:call-r06-expired-reprep",
      taskRef: "task-r06-expired",
      generation: 2,
      statusCode: 201,
      responseData: {
        tool: "prepare_booking",
        outcome: "ok",
        data: {
          task_ref: "task-r06-expired",
          operation_ref: "op-r06-expired",
          proposal_ref: "prop-r06-expired-new",
        },
      },
    });
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-old-op",
      toolName: "respond_to_confirmation",
      callId: "2:call-r06-expired-retry",
      proposalRef: "prop-r06-expired-new",
      decision: "confirm",
      generation: 2,
      statusCode: 201,
      responseData: {
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: { operation_ref: "op-r06-expired", receipt_status: "succeeded" },
      },
    });

    return bridge;
  }

  function evaluate(bridge) {
    bridge.endCase("VA-R06");
    const { apiObservations, evaluationEvents } = bridge.getState();
    return evaluateAllCases({
      selectedCases: ["VA-R06"],
      dryRun: false,
      provider: "gemini_live",
      events: evaluationEvents,
      apiObservations,
    })["VA-R06"];
  }

  const cleanBridge = buildBaseRecovery();
  const cleanResult = evaluate(cleanBridge);
  assert.equal(cleanResult.status, "fail");
  assert.equal(
    cleanResult.reason,
    "missing_product_stale_generation_observation",
  );
  assert.equal(
    cleanResult.subchecks.find(
      (s) => s.name === "old_operation_not_redispatched_after_reconnect",
    ).passed,
    true,
  );
  assert.equal(
    cleanResult.subchecks.find((s) => s.name === "stale_generation_rejected")
      .passed,
    false,
  );

  const redoneBridge = buildBaseRecovery();
  runFormalToolExecution(redoneBridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-old-op",
    toolName: "respond_to_confirmation",
    callId: "2:call-r06-old-op-redo",
    proposalRef: "prop-r06-old",
    decision: "confirm",
    generation: 2,
    statusCode: 201,
    responseData: {
      tool: "respond_to_confirmation",
      outcome: "ok",
      data: { operation_ref: "op-r06-old", receipt_status: "succeeded" },
    },
  });
  const redoneResult = evaluate(redoneBridge);
  assert.equal(redoneResult.status, "fail");
  assert.equal(
    redoneResult.reason,
    "old_operation_redispatched_after_reconnect",
  );
  assert.equal(
    redoneResult.subchecks.find(
      (s) => s.name === "old_operation_not_redispatched_after_reconnect",
    ).passed,
    false,
  );
});

test("VA-R06 a real get_operation_status reconciliation read after reconnect never false-fails old-operation-redispatched", () => {
  function buildRecoveryWithReconciliationRead() {
    const bridge = createLiveObservationBridge({
      startedAtMs: 1_000,
      now: () => 2_000,
    });
    bridge.beginCase("VA-R06");
    bridge.onProviderWireObservation({
      provider: "openai",
      connection_sha256: "1".repeat(64),
      sequence: 1,
      event_type: "provider_connected",
    });
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-recon",
      toolName: "prepare_booking",
      callId: "1:call-r06-recon-prep",
      generation: 1,
      statusCode: 201,
      responseData: {
        tool: "prepare_booking",
        outcome: "ok",
        data: {
          task_ref: "task-r06-recon",
          operation_ref: "op-r06-recon",
          proposal_ref: "prop-r06-recon",
        },
      },
    });
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-recon",
      toolName: "respond_to_confirmation",
      callId: "1:call-r06-recon-old",
      proposalRef: "prop-r06-recon",
      decision: "confirm",
      generation: 1,
      statusCode: 201,
      responseData: {
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: { operation_ref: "op-r06-recon", receipt_status: "succeeded" },
      },
    });
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-recon",
      toolName: "prepare_booking",
      callId: "1:call-r06-exp2-prep",
      generation: 1,
      statusCode: 201,
      responseData: {
        tool: "prepare_booking",
        outcome: "ok",
        data: {
          task_ref: "task-r06-exp2",
          operation_ref: "op-r06-exp2",
          proposal_ref: "prop-r06-expired2",
        },
      },
    });
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-recon",
      toolName: "respond_to_confirmation",
      callId: "1:call-r06-expired2",
      proposalRef: "prop-r06-expired2",
      decision: "confirm",
      generation: 1,
      statusCode: 201,
      responseData: {
        error_code: "PROPOSAL_EXPIRED",
        outcome: "rejected",
        data: {},
      },
    });
    bridge.onProviderWireObservation({
      provider: "openai",
      connection_sha256: "1".repeat(64),
      sequence: 2,
      event_type: "provider_disconnected",
      termination: "close",
    });
    bridge.onProviderWireObservation({
      provider: "openai",
      connection_sha256: "2".repeat(64),
      sequence: 1,
      event_type: "provider_connected",
    });
    bridge.onApiObservation({
      case_id: "VA-R06",
      kind: "dialogue_snapshot",
      status_code: 200,
      http_method: "GET",
    });
    // Compliant recovery read for the pre-disconnect completed operation.
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-recon",
      toolName: "get_operation_status",
      callId: "2:call-r06-recon-read",
      generation: 2,
      statusCode: 200,
      responseData: {
        tool: "get_operation_status",
        outcome: "ok",
        data: { operation_ref: "op-r06-recon" },
      },
    });
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-recon",
      toolName: "prepare_booking",
      callId: "2:call-r06-exp2-reprep",
      taskRef: "task-r06-exp2",
      generation: 2,
      statusCode: 201,
      responseData: {
        tool: "prepare_booking",
        outcome: "ok",
        data: {
          task_ref: "task-r06-exp2",
          operation_ref: "op-r06-exp2",
          proposal_ref: "prop-r06-expired2-new",
        },
      },
    });
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-recon",
      toolName: "respond_to_confirmation",
      callId: "2:call-r06-expired2-retry",
      proposalRef: "prop-r06-expired2-new",
      decision: "confirm",
      generation: 2,
      statusCode: 201,
      responseData: {
        tool: "respond_to_confirmation",
        outcome: "ok",
        data: { operation_ref: "op-r06-exp2", receipt_status: "succeeded" },
      },
    });
    bridge.endCase("VA-R06");
    const { apiObservations, evaluationEvents } = bridge.getState();
    return evaluateAllCases({
      selectedCases: ["VA-R06"],
      dryRun: false,
      provider: "gemini_live",
      events: evaluationEvents,
      apiObservations,
    })["VA-R06"];
  }

  const result = buildRecoveryWithReconciliationRead();
  assert.equal(result.status, "fail");
  assert.equal(result.reason, "missing_product_stale_generation_observation");
  assert.ok(
    result.subchecks.find(
      (s) => s.name === "old_operation_not_redispatched_after_reconnect",
    ).passed,
  );
  assert.equal(
    result.subchecks.find((s) => s.name === "stale_generation_rejected").passed,
    false,
  );
});

// VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212 round 2, [R2-F4](b): with ZERO
// genuine pre-disconnect completed mutating operations, the
// old-operation-not-redispatched subcheck has nothing to prove and must
// never vacuously pass.
test("VA-R06 with no pre-disconnect completed mutating operation, old-operation-not-redispatched does not vacuously pass", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "1".repeat(64),
    sequence: 2,
    event_type: "provider_disconnected",
    termination: "close",
  });
  bridge.onProviderWireObservation({
    provider: "openai",
    connection_sha256: "2".repeat(64),
    sequence: 1,
    event_type: "provider_connected",
  });
  bridge.onApiObservation({
    case_id: "VA-R06",
    kind: "dialogue_snapshot",
    status_code: 200,
    http_method: "GET",
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-vacuous",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-vacuous-expired",
    proposalRef: "prop-r06-vacuous",
    generation: 1,
    statusCode: 409,
    responseData: {
      error_code: "PROPOSAL_EXPIRED",
      outcome: "rejected",
      data: {},
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-vacuous",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-vacuous-retry",
    proposalRef: "prop-r06-vacuous",
    generation: 2,
    statusCode: 200,
    responseData: {
      tool: "respond_to_confirmation",
      outcome: "accepted",
      data: { operation_id: "op-r06-vacuous" },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-vacuous-stale",
    toolName: "get_operation_status",
    callId: "1:call-r06-vacuous-stale",
    generation: 1,
    statusCode: 409,
    responseData: {
      error_code: "STALE_GENERATION",
      outcome: "rejected",
      data: { operation_id: "op-r06-vacuous-stale" },
    },
  });
  bridge.endCase("VA-R06");
  const { apiObservations, evaluationEvents } = bridge.getState();
  const result = evaluateAllCases({
    selectedCases: ["VA-R06"],
    dryRun: false,
    provider: "gemini_live",
    events: evaluationEvents,
    apiObservations,
  })["VA-R06"];
  assert.equal(result.status, "fail");
  assert.equal(
    result.subchecks.find(
      (s) => s.name === "old_operation_not_redispatched_after_reconnect",
    ).passed,
    false,
  );
});

// VCS-INTEGRATION-001-DEV-5: VA-R06 loses its real provider connection. The
// bridge only names which one, job-runner.mjs asks the worker once, and
// provider_disconnected exists only if the worker observed the close.
const MAIN = "1".repeat(64);
const JUDGE = "2".repeat(64);
const REPLACEMENT = "3".repeat(64);

function wire(bridge, connection, eventType) {
  bridge.onProviderWireObservation({
    provider: "gemini_vertex",
    connection_sha256: connection,
    event_type: eventType,
    ...(eventType === "provider_disconnected" ? { termination: "close" } : {}),
  });
}

let nextCall = 0;
function toolResult(bridge, toolName, proposalRef, result, caseId = "VA-R06") {
  runFormalToolExecution(bridge, {
    caseId,
    sessionId: "sess-r06",
    toolName,
    callId: `1:call-${++nextCall}`,
    proposalRef,
    generation: result.generation ?? 1,
    // The real controller answers 201 for a rejected tool call as well.
    statusCode: 201,
    responseData: { tool: toolName, outcome: "ok", data: {}, ...result },
  });
}

const prepare = (bridge, job, caseId) =>
  toolResult(
    bridge,
    "prepare_booking",
    undefined,
    { data: { operation_ref: `op-${job}`, proposal_ref: `prop-${job}` } },
    caseId,
  );
const commit = (bridge, job, caseId) =>
  toolResult(
    bridge,
    "respond_to_confirmation",
    `prop-${job}`,
    { data: { operation_ref: `op-${job}`, receipt_status: "succeeded" } },
    caseId,
  );
const decline = (bridge, job) =>
  toolResult(bridge, "respond_to_confirmation", `prop-${job}`, {
    data: { decision_status: "unclear", confirmation_id: `conf-${job}` },
  });
const expire = (bridge, job, caseId, toolName = "respond_to_confirmation") =>
  toolResult(
    bridge,
    toolName,
    `prop-${job}`,
    { outcome: "rejected", error_code: "PROPOSAL_EXPIRED" },
    caseId,
  );

function startR06() {
  const bridge = createLiveObservationBridge({ startedAtMs: 1_000 });
  bridge.beginCase("VA-R06");
  wire(bridge, MAIN, "provider_connected");
  return bridge;
}

const lifecycleRows = (bridge) =>
  bridge
    .getState()
    .evaluationEvents.map((e) => e.event_type)
    .filter((type) => /^(provider_(dis)?connected|session_re)/.test(type));

const r06Verdict = (bridge) => {
  const { apiObservations, evaluationEvents } = bridge.getState();
  return evaluateAllCases({
    selectedCases: ["VA-R06"],
    dryRun: false,
    provider: "gemini_live",
    events: evaluationEvents,
    apiObservations,
  })["VA-R06"];
};

test("VA-R06 names its open provider connection once, after one job committed and another proposal expired, and records nothing itself", () => {
  for (const tool of ["respond_to_confirmation", "present_confirmation"]) {
    const bridge = startR06();
    prepare(bridge, "done");
    commit(bridge, "done");
    prepare(bridge, "late");
    assert.equal(bridge.takeProviderDisconnectTarget(), null);
    expire(bridge, "late", "VA-R06", tool);
    assert.equal(bridge.takeProviderDisconnectTarget(), MAIN);

    expire(bridge, "late");
    assert.equal(bridge.takeProviderDisconnectTarget(), null);
    assert.deepEqual(lifecycleRows(bridge), ["provider_connected"]);
    assert.equal(r06Verdict(bridge).status, "not_run");
  }
});

for (const [name, steps] of Object.entries({
  "only a committed job": (b) => (prepare(b, "a"), commit(b, "a")),
  "only an expired proposal": (b) => (prepare(b, "a"), expire(b, "a")),
  "a prepared job is not a committed one": (b) => (
    prepare(b, "a"),
    prepare(b, "b"),
    expire(b, "b")
  ),
  "an unclear answer commits nothing": (b) => (
    prepare(b, "a"),
    decline(b, "a"),
    expire(b, "b")
  ),
  "a status lookup of a prepared job": (b) => (
    prepare(b, "a"),
    toolResult(b, "get_operation_status", "prop-a", {
      data: { operation_ref: "op-a", status: "drafting" },
    }),
    expire(b, "b")
  ),
  "a confirmed job that failed": (b) => (
    prepare(b, "a"),
    toolResult(b, "respond_to_confirmation", "prop-a", {
      outcome: "rejected",
      error_code: "ORDER_VERSION_CHANGED",
      data: { operation_ref: "op-a" },
    }),
    expire(b, "b")
  ),
  "a repeated answer to the committed proposal": (b) => (
    prepare(b, "a"),
    commit(b, "a"),
    expire(b, "a")
  ),
  "a prepare replay refused as expired": (b) => (
    prepare(b, "a"),
    commit(b, "a"),
    expire(b, "b", "VA-R06", "prepare_booking_change")
  ),
  "the proposal expired before the job was committed": (b) => (
    expire(b, "b"),
    prepare(b, "a"),
    commit(b, "a")
  ),
})) {
  test(`VA-R06 names no provider connection: ${name}`, () => {
    const bridge = startR06();
    steps(bridge);
    assert.equal(bridge.takeProviderDisconnectTarget(), null);
    assert.deepEqual(lifecycleRows(bridge), ["provider_connected"]);
  });
}

test("no provider connection is named for another case, before VA-R06 connects, or after it ends", () => {
  const meet = (bridge, caseId) => {
    prepare(bridge, "a", caseId);
    commit(bridge, "a", caseId);
    expire(bridge, "b", caseId);
  };
  const other = createLiveObservationBridge({ startedAtMs: 1_000 });
  other.beginCase("VA-R05");
  wire(other, MAIN, "provider_connected");
  meet(other, "VA-R05");
  assert.equal(other.takeProviderDisconnectTarget(), null);

  // VA-R05's connection is still open. It is not VA-R06's to lose.
  other.endCase("VA-R05");
  other.beginCase("VA-R06");
  meet(other, "VA-R06");
  assert.equal(other.takeProviderDisconnectTarget(), null);

  const ended = startR06();
  meet(ended, "VA-R06");
  ended.endCase("VA-R06");
  assert.equal(ended.takeProviderDisconnectTarget(), null);
});

test("VA-R06 names no provider connection once the worker observed a disconnect", () => {
  const bridge = startR06();
  prepare(bridge, "a");
  commit(bridge, "a");
  wire(bridge, MAIN, "provider_disconnected");
  wire(bridge, REPLACEMENT, "provider_connected");
  expire(bridge, "b");
  assert.equal(bridge.takeProviderDisconnectTarget(), null);
});

test("VA-R06 does not take a second connection opened to judge an answer for its conversation", () => {
  const bridge = startR06();
  prepare(bridge, "a");
  wire(bridge, JUDGE, "provider_connected");
  commit(bridge, "a");
  wire(bridge, JUDGE, "provider_disconnected");
  assert.deepEqual(lifecycleRows(bridge), ["provider_connected"]);
  assert.equal(r06Verdict(bridge).status, "not_run");

  // The expired answer is judged on a second connection as well, which is
  // still open when the API refuses it.
  const secondJudge = "4".repeat(64);
  wire(bridge, secondJudge, "provider_connected");
  expire(bridge, "b");
  assert.equal(bridge.takeProviderDisconnectTarget(), MAIN);
  wire(bridge, MAIN, "provider_disconnected");
  wire(bridge, secondJudge, "provider_disconnected");
  wire(bridge, REPLACEMENT, "provider_connected");
  assert.deepEqual(lifecycleRows(bridge), [
    "provider_connected",
    "provider_disconnected",
    "provider_connected",
    "session_reconnected",
  ]);
});

test("another case keeps every connection row, and a judged answer is no reconnect there either", () => {
  const bridge = createLiveObservationBridge({ startedAtMs: 1_000 });
  bridge.beginCase("VA-R03");
  wire(bridge, MAIN, "provider_connected");
  for (const judge of [JUDGE, REPLACEMENT]) {
    wire(bridge, judge, "provider_connected");
    wire(bridge, judge, "provider_disconnected");
  }
  assert.deepEqual(lifecycleRows(bridge), [
    "provider_connected",
    "provider_connected",
    "provider_disconnected",
    "provider_connected",
    "provider_disconnected",
  ]);
});

test("VA-R06 stays not_run when its connection closes only because the call was hung up", () => {
  const bridge = startR06();
  const core = new AriLoopbackProtocolCore({
    ariUsername: "u",
    ariPassword: "p",
    stasisAppName: "app",
    carrierEndpointName: "carrier",
  });
  core.on("observation", (obs) => bridge.onAriObservation(obs));
  const { channelId } = core.triggerSyntheticInboundCall({
    dnis: "synthetic",
    ani: "synthetic",
  });
  core.hangupSyntheticCall(channelId);
  wire(bridge, MAIN, "provider_disconnected");
  assert.deepEqual(lifecycleRows(bridge), ["provider_connected"]);
  assert.equal(r06Verdict(bridge).status, "not_run");

  prepare(bridge, "a");
  commit(bridge, "a");
  expire(bridge, "b");
  assert.equal(bridge.takeProviderDisconnectTarget(), null);
});

test("requestProviderDisconnect asks the worker once and keeps the unanswered request visible", () => {
  const bridge = startR06();
  const sent = [];
  const worker = { send: (row, done) => void (sent.push(row), done()) };
  const workerBoot = { provider_disconnect: "not_requested" };
  const request = () =>
    requestProviderDisconnect({ bridge, worker, workerBoot });

  prepare(bridge, "a");
  commit(bridge, "a");
  request();
  assert.deepEqual(sent, []);
  assert.equal(workerBoot.provider_disconnect, "not_requested");

  expire(bridge, "b");
  request();
  request();
  assert.deepEqual(sent, [
    { kind: "close_provider_connection", connection_sha256: MAIN },
  ]);
  assert.equal(workerBoot.provider_disconnect, "requested");
});

test("VA-R06 verifies 5 observable recovery subchecks on real product evidence while keeping stale_generation_rejected honestly failed", () => {
  const bridge = startR06();
  prepare(bridge, "a");
  commit(bridge, "a");
  prepare(bridge, "b");
  expire(bridge, "b");
  assert.equal(bridge.takeProviderDisconnectTarget(), MAIN);
  wire(bridge, MAIN, "provider_disconnected");
  assert.equal(r06Verdict(bridge).status, "fail");

  wire(bridge, REPLACEMENT, "provider_connected");
  bridge.onApiObservation({
    case_id: "VA-R06",
    kind: "dialogue_snapshot",
    status_code: 200,
    http_method: "GET",
  });
  toolResult(bridge, "prepare_booking", undefined, {
    generation: 2,
    data: { operation_ref: "op-b", proposal_ref: "prop-b-new" },
  });
  toolResult(bridge, "respond_to_confirmation", "prop-b-new", {
    generation: 2,
    data: { operation_ref: "op-b", receipt_status: "succeeded" },
  });
  toolResult(bridge, "prepare_booking", undefined, {
    outcome: "rejected",
    error_code: "STALE_GENERATION",
  });
  const verdict = r06Verdict(bridge);
  assert.equal(verdict.status, "fail");
  assert.equal(verdict.reason, "missing_product_stale_generation_observation");
  assert.deepEqual(
    verdict.subchecks.filter(({ passed }) => !passed).map(({ name }) => name),
    ["stale_generation_rejected"],
  );
});
