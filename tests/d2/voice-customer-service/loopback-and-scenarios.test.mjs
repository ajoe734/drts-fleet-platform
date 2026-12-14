import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeWebSocketAcceptKey,
  decodeWsFrames,
  encodeWsServerFrame,
} from "../../../tools/voice-d2-live-provider/loopback-ws.mjs";
import { AriLoopbackProtocolCore } from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import {
  classifyVoiceApiEndpoint,
  computeBoundaryDelayMs,
  evaluateUpstreamShaMatch,
  projectToolExecutionObservation,
} from "../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import {
  computeUlawRms,
  getUtteranceProvenance,
  linear16SampleToUlaw,
  packetizeUlaw20ms,
  pcm16LeToUlaw,
  ulawSampleToLinear16,
} from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";
import { inspectCandidateSource } from "../../../tools/voice-d2-live-provider/static-inspector.mjs";
import { evaluateAllCases } from "../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import { validateGcpTarget } from "../../../tools/voice-d2-live-provider/cli.mjs";
import { D2_CASE_IDS } from "../../../tools/voice-d2-live-provider/offline-contract.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

test("RFC 6455 loopback WebSocket accept key and frame codec handle masked and binary frames", () => {
  // RFC 6455 §1.3 standard test vector.
  assert.equal(
    computeWebSocketAcceptKey("dGhlIHNhbXBsZSBub25jZQ=="),
    "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
  );

  const serverText = encodeWsServerFrame(
    0x1,
    Buffer.from("MEDIA_START", "utf8"),
  );
  const decodedText = decodeWsFrames(serverText);
  assert.equal(decodedText.error, null);
  assert.equal(decodedText.frames.length, 1);
  assert.equal(decodedText.frames[0].payload.toString("utf8"), "MEDIA_START");

  // Build masked client frame for "FLUSH_MEDIA".
  const plain = Buffer.from("FLUSH_MEDIA", "utf8");
  const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const maskedPayload = Buffer.alloc(plain.length);
  for (let i = 0; i < plain.length; i += 1) {
    maskedPayload[i] = plain[i] ^ mask[i & 3];
  }
  const clientFrame = Buffer.concat([
    Buffer.from([0x81, 0x80 | plain.length]),
    mask,
    maskedPayload,
  ]);
  const decodedMasked = decodeWsFrames(clientFrame);
  assert.equal(decodedMasked.error, null);
  assert.equal(decodedMasked.frames[0].payload.toString("utf8"), "FLUSH_MEDIA");
});

test("AriLoopbackProtocolCore implements Asterisk 22.6.0 ARI + chan_websocket protocol purely in memory", async () => {
  const core = new AriLoopbackProtocolCore({
    ariUsername: "d2user",
    ariPassword: "d2secretpassword",
    stasisAppName: "drts-voice-d2",
    carrierEndpointName: "drts-d2-trunk",
  });
  const authHeader = `Basic ${Buffer.from("d2user:d2secretpassword").toString("base64")}`;

  assert.equal(
    core.handleAriHttpRequest({
      method: "GET",
      path: "/ari/asterisk/info",
      authHeader: "Basic invalid",
    }).status,
    401,
  );

  const info = core.handleAriHttpRequest({
    method: "GET",
    path: "/ari/asterisk/info",
    authHeader,
  });
  assert.equal(info.status, 200);
  assert.match(info.body.system.entity_id, /^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/);
  assert.match(info.body.config.name, /^drts-pbx-[0-9a-f]{10}$/);

  const events = [];
  core.eventListeners.add((msg) => events.push(JSON.parse(msg)));

  const { channelId } = core.triggerSyntheticInboundCall({
    dnis: "synthetic-dnis-001",
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "StasisStart");
  assert.ok(events[0].channel.name.startsWith("PJSIP/drts-d2-trunk-"));

  assert.equal(
    core.handleAriHttpRequest({
      method: "POST",
      path: `/ari/channels/${channelId}/answer`,
      authHeader,
    }).status,
    204,
  );
  assert.equal(
    core.handleAriHttpRequest({
      method: "POST",
      path: "/ari/bridges",
      query: { bridgeId: "bridge-sess-1", type: "mixing" },
      authHeader,
    }).status,
    200,
  );
  assert.equal(
    core.handleAriHttpRequest({
      method: "POST",
      path: "/ari/bridges/bridge-sess-1/addChannel",
      query: { channel: channelId },
      authHeader,
    }).status,
    204,
  );

  const emRes = core.handleAriHttpRequest({
    method: "POST",
    path: "/ari/channels/externalMedia",
    query: {
      app: "drts-voice-d2",
      format: "ulaw",
      encapsulation: "none",
      transport: "websocket",
      connection_type: "server",
      data: "sess-1",
    },
    authHeader,
  });
  assert.equal(emRes.status, 200);
  assert.ok(emRes.body.name.startsWith("WebSocket/"));
  const connId = emRes.body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
  assert.ok(connId);

  const greeting = core.buildMediaStartGreeting(connId);
  assert.match(
    greeting,
    /^MEDIA_START connection_id:\S+ channel:WebSocket\/\S+ format:ulaw optimal_frame_size:160 ptime:20$/,
  );

  // Echo STOP_MEDIA_BUFFERING UUID marker and record FLUSH_MEDIA + audible output.
  const marker = "11111111-2222-4333-8444-555555555555";
  assert.equal(
    core.handleWorkerMediaFrame(connId, `STOP_MEDIA_BUFFERING ${marker}`),
    `MEDIA_BUFFERING_COMPLETED ${marker}`,
  );
  core.handleWorkerMediaFrame(connId, "FLUSH_MEDIA");
  const toneUlaw = new Uint8Array(160).fill(linear16SampleToUlaw(8000));
  core.handleWorkerMediaFrame(connId, toneUlaw);

  const summary = core.getMediaAudioSummary(connId);
  assert.equal(summary.outbound_bytes, 160);
  assert.equal(summary.outbound_audible, true);
  assert.equal(summary.flush_count, 1);
  assert.equal(summary.buffering_markers_count, 1);
});

test("API observer proxy classifies endpoints, hashes IDs, enforces SHA match, and computes VA-R03/R05 boundary delays", () => {
  assert.equal(
    classifyVoiceApiEndpoint("POST", "/callcenter/voice/pbx/admissions").kind,
    "pbx_admission",
  );
  assert.equal(
    classifyVoiceApiEndpoint(
      "POST",
      "/callcenter/voice/sessions/s1/tool-executions",
    ).kind,
    "tool_execution",
  );

  const projected = projectToolExecutionObservation({
    requestBodyText: JSON.stringify({
      callId: "call-1",
      toolCall: { name: "get_booking", args: { phone: "0912345678" } },
    }),
    responseBodyText: JSON.stringify({
      outcome: "succeeded",
      receipt: { receiptId: "rcpt-123" },
    }),
    statusCode: 200,
    elapsedMs: 42,
    sessionId: "sess-1",
  });
  assert.equal(projected.tool_name, "get_booking");
  assert.equal(projected.has_receipt, true);
  assert.equal(JSON.stringify(projected).includes("0912345678"), false);
  assert.match(projected.call_id_sha256, /^[a-f0-9]{64}$/);

  assert.equal(
    computeBoundaryDelayMs(
      { mode: "va_r03_reverse_order" },
      { tool_name: "get_booking" },
    ) >= 400,
    true,
  );
  assert.equal(
    computeBoundaryDelayMs(
      { mode: "va_r03_reverse_order" },
      { tool_name: "search_service_knowledge" },
    ) >= 50,
    true,
  );

  const sha = "2ae74ce396874c9a9fb5306faddda313fc585a8c";
  assert.equal(
    evaluateUpstreamShaMatch({
      expectedCandidateSha: sha,
      observedHeaderSha: "0".repeat(40),
      requireExactMatch: true,
    }).ok,
    false,
  );
  assert.equal(
    validateGcpTarget({
      project_id: "nodal-alloy-503700-s3",
      region: "us-central1",
    }).ok,
    false,
  );
  assert.equal(
    validateGcpTarget({
      project_id: "drts-dev-devcc-20260825",
      region: "us-central1",
    }).ok,
    true,
  );
});

test("synthetic audio codec round-trips PCM16/u-law, detects silence vs tone, and enforces 20s cap", () => {
  const silence = new Uint8Array(160).fill(0xff);
  assert.ok(computeUlawRms(silence) < 0.005);

  const pcm = Buffer.alloc(320);
  for (let i = 0; i < 160; i += 1) {
    pcm.writeInt16LE(Math.round(Math.sin(i * 0.4) * 12000), i * 2);
  }
  const ulaw = pcm16LeToUlaw(pcm);
  assert.ok(computeUlawRms(ulaw) > 0.1);
  assert.ok(
    Math.abs(ulawSampleToLinear16(linear16SampleToUlaw(4000)) - 4000) < 300,
  );

  // 25 seconds of audio must be capped at 20s (1000 frames of 20ms).
  const oversized = new Uint8Array(8000 * 25).fill(0xff);
  assert.equal(packetizeUlaw20ms(oversized).length, 1000);
  assert.equal(getUtteranceProvenance("VA-A04").synthetic, true);
});

test("static inspector verifies actual repo candidate 19-tool catalog, VA-A01 sole entry, and VA-A05 A/B/C/D/E matrix", () => {
  const report = inspectCandidateSource(REPO_ROOT);
  assert.equal(report.va_a01.ok, true);
  assert.equal(report.va_a01.static_only_not_d2_pass, true);
  assert.equal(report.va_a01.legacy_business_router_detected, false);

  assert.equal(report.va_a02.ok, true);
  assert.equal(report.va_a02.tool_count, 19);
  assert.match(report.va_a02.tool_registry_sha256, /^[a-f0-9]{64}$/);
  assert.equal(report.va_a02.gemini_uses_shared_catalog, true);
  assert.equal(report.va_a02.openai_uses_shared_catalog, true);

  assert.equal(report.va_a05.ok, true);
  assert.equal(report.va_a05.memory_fallback_detected, false);
  assert.equal(report.va_a05.inventory_matrix.length, 5);
  assert.ok(report.migrations.candidate_migration_count > 0);
});

test("scenario evaluator enforces VA-R01 Gemini not_run, VA-R06 honest fail without runtime reconnect, and static-only non-pass", () => {
  const staticInspection = inspectCandidateSource(REPO_ROOT);

  const evaluated = evaluateAllCases({
    selectedCases: [...D2_CASE_IDS],
    dryRun: false,
    provider: "gemini_live",
    events: [
      // VA-R06: disconnect observed, runtime did NOT reconnect -> must FAIL, never fake pass.
      {
        case_id: "VA-R06",
        event_type: "provider_disconnected",
        elapsed_ms: 500,
      },
      // VA-A02: no provider_setup_acknowledged -> must stay not_run despite static OK.
    ],
    apiObservations: [],
    mediaAudioSummaries: {},
    staticInspection,
    negativeConfigCheck: { ok: true, ready_status_code: 503 },
  });

  assert.equal(evaluated["VA-R01"].status, "not_run");
  assert.equal(
    evaluated["VA-R01"].reason,
    "provider_protocol_has_no_arguments_delta",
  );
  assert.equal(evaluated["VA-R06"].status, "fail");
  assert.equal(
    evaluated["VA-R06"].reason,
    "runtime_did_not_reconnect_after_provider_disconnect",
  );
  assert.equal(evaluated["VA-A01"].status, "not_run");
  assert.equal(evaluated["VA-A02"].status, "not_run");
  assert.equal(evaluated["VA-A04"].status, "not_run");
  assert.equal(evaluated["VA-A05"].status, "not_run");
});
