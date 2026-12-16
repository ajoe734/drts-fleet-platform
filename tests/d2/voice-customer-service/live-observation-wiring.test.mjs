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
  { caseId, sessionId, toolName, callId, generation, statusCode, responseData },
) {
  const requestBodyText = JSON.stringify({
    toolCall: { name: toolName, args: {} },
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
              outcome: "accepted",
              data: { operation_id: "op-r05-001" },
            },
          });
        }
        if (body.toolCall?.name === "get_operation_status") {
          return makeJsonResponse({
            data: {
              tool: "get_operation_status",
              outcome: "ok",
              data: { operation_id: "op-r05-001", booking_id: "bk-r05-001" },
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
        toolCall: { name: "get_operation_status", args: {} },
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

  // VA-R05 receives accepted + barge-in + stray flush from another connection -> must FAIL.
  bridge.beginCase("VA-R05");
  bridge.onMediaConnected({ caseId: "VA-R05", connectionId: "conn-r05" });
  bridge.onApiObservation({
    case_id: "VA-R05",
    kind: "tool_execution",
    tool_name: "respond_to_confirmation",
    status_code: 200,
    outcome: "accepted",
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

test("VA-R06 a genuine stale-generation rejection on proposal A does not let an unrelated proposal B success pass as its revalidation", () => {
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
    true,
  );
  assert.equal(caseHasEvent(timeline, "VA-R06", "proposal_revalidated"), false);
});

test("VA-R06 a same-generation retry on the rejected proposal does not count as a post-reconnect revalidation", () => {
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
  // Retried on the SAME (still-stale) connection generation, matching proposal.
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
    true,
  );
  assert.equal(caseHasEvent(timeline, "VA-R06", "proposal_revalidated"), false);
});

test("VA-R06 a genuinely correlated post-reconnect success on the SAME proposal is credited as proposal_revalidated exactly once under replay", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  const rejection = runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-genuine",
    toolName: "get_operation_status",
    callId: "1:call-r06-genuine-retry",
    generation: 1,
    statusCode: 409,
    responseData: {
      error_code: "STALE_GENERATION",
      outcome: "rejected",
      data: { operation_id: "op-r06-genuine" },
    },
  });
  // Replaying the exact same rejection observation must not duplicate evidence.
  bridge.onApiObservation(rejection);

  const revalidation = runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-genuine",
    toolName: "get_operation_status",
    callId: "1:call-r06-genuine-status",
    generation: 2,
    statusCode: 200,
    responseData: {
      tool: "get_operation_status",
      outcome: "ok",
      data: { operation_id: "op-r06-genuine" },
    },
  });
  // Replaying the exact same revalidation observation must not duplicate evidence either.
  bridge.onApiObservation(revalidation);
  bridge.endCase("VA-R06");

  const { timeline, apiObservations } = bridge.getState();
  assert.equal(
    timeline.filter(
      (e) =>
        e.case_id === "VA-R06" && e.event_type === "stale_generation_rejected",
    ).length,
    1,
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
  assert.equal(JSON.stringify(timeline).includes("op-r06-genuine"), false);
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
  assert.equal(
    timeline.some((e) => e.event_type === "provider_disconnected"),
    false, // not pushed to the public timeline directly by the bridge...
  );
  // ...but genuinely present on the internal channel evaluateAllCases reads.
  assert.ok(
    evaluationEvents.some((e) => e.event_type === "provider_disconnected"),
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

test("VA-R06 PROPOSAL_EXPIRED revalidated at a later generation is credited as proposal_revalidated independently of any stale-generation rejection", () => {
  const bridge = createLiveObservationBridge({
    startedAtMs: 1_000,
    now: () => 2_000,
  });
  bridge.beginCase("VA-R06");
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-expired-only",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-expired-only",
    generation: 1,
    statusCode: 409,
    responseData: {
      error_code: "PROPOSAL_EXPIRED",
      outcome: "rejected",
      data: { operation_id: "op-r06-expired-only" },
    },
  });
  runFormalToolExecution(bridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-expired-only",
    toolName: "respond_to_confirmation",
    callId: "1:call-r06-expired-only-retry",
    generation: 2,
    statusCode: 200,
    responseData: {
      tool: "respond_to_confirmation",
      outcome: "accepted",
      data: { operation_id: "op-r06-expired-only" },
    },
  });
  bridge.endCase("VA-R06");

  const { timeline } = bridge.getState();
  // No stale-generation rejection was ever observed in this session.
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

    // Operation completes successfully BEFORE the disconnect.
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-old-op",
      toolName: "get_operation_status",
      callId: "1:call-r06-old-op",
      generation: 1,
      statusCode: 200,
      responseData: {
        tool: "get_operation_status",
        outcome: "ok",
        data: { operation_id: "op-r06-old" },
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
    });

    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-expired",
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
    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-expired",
      toolName: "respond_to_confirmation",
      callId: "1:call-r06-expired-retry",
      generation: 2,
      statusCode: 200,
      responseData: {
        tool: "respond_to_confirmation",
        outcome: "accepted",
        data: { operation_id: "op-r06-expired" },
      },
    });

    runFormalToolExecution(bridge, {
      caseId: "VA-R06",
      sessionId: "sess-r06-stale",
      toolName: "get_operation_status",
      callId: "1:call-r06-stale",
      generation: 1,
      statusCode: 409,
      responseData: {
        error_code: "STALE_GENERATION",
        outcome: "rejected",
        data: { operation_id: "op-r06-stale" },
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
  assert.equal(cleanResult.status, "pass");
  assert.ok(
    cleanResult.subchecks.find(
      (s) => s.name === "old_operation_not_redispatched_after_reconnect",
    ).passed,
  );

  const redoneBridge = buildBaseRecovery();
  // The ALREADY-completed operation (same receipt "op-r06-old") is
  // dispatched again under a brand-new call id after the reconnect.
  runFormalToolExecution(redoneBridge, {
    caseId: "VA-R06",
    sessionId: "sess-r06-old-op",
    toolName: "get_operation_status",
    callId: "1:call-r06-old-op-redo",
    generation: 2,
    statusCode: 200,
    responseData: {
      tool: "get_operation_status",
      outcome: "ok",
      data: { operation_id: "op-r06-old" },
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
