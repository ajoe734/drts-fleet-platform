import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { synthesizeSpeechToUlawFrames } from "./audio-synth.mjs";
import { startSipAriBridge } from "./pbx-sip-ari-bridge.mjs";
import { placeSipCall } from "./sip-rtp-ua.mjs";
import {
  SYNTHETIC_CORPUS_130,
  SYNTHETIC_CORPUS_VERSION,
  validateSyntheticCorpus130,
} from "./synthetic-corpus-130.mjs";
import { startVoiceApiSimGateway } from "./voice-api-sim-gateway.mjs";

const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

async function fetchGcpAccessToken() {
  try {
    const res = await fetch(METADATA_TOKEN_URL, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    return typeof body?.access_token === "string" && body.access_token
      ? body.access_token
      : null;
  } catch {
    return null;
  }
}

function pickCorpusEntry(utteranceId) {
  const found = SYNTHETIC_CORPUS_130.find((u) => u.utterance_id === utteranceId);
  if (!found) throw new Error(`missing_corpus_entry_${utteranceId}`);
  return found;
}

async function waitForHealthAndReady(port, workerChild) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && workerChild.exitCode === null) {
    try {
      const h = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (h.status === 200) {
        const r = await fetch(`http://127.0.0.1:${port}/ready`, {
          signal: AbortSignal.timeout(1000),
        });
        const readyJson = await r.json().catch(() => ({}));
        return {
          healthStatus: h.status,
          readyStatus: r.status,
          readyBody: readyJson,
        };
      }
    } catch {
      // booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`worker_boot_timeout_exit_${workerChild.exitCode}`);
}

async function runSimulation() {
  const startedAtMs = Date.now();
  const corpusCheck = validateSyntheticCorpus130(SYNTHETIC_CORPUS_130);
  if (!corpusCheck.ok) {
    throw new Error(`corpus_130_invalid: ${corpusCheck.reason}`);
  }

  const workerEntrypoint =
    process.env.SIM_WORKER_ENTRYPOINT || "/app/worker/dist/server.js";
  if (!existsSync(workerEntrypoint)) {
    throw new Error(`worker_entrypoint_not_found: ${workerEntrypoint}`);
  }

  const projectId =
    process.env.VOICE_NATIVE_GEMINI_PROJECT?.trim() || "drts-dev-devcc-20260825";
  const location =
    process.env.VOICE_NATIVE_GEMINI_LOCATION?.trim() || "us-central1";
  const modelId =
    process.env.VOICE_NATIVE_GEMINI_MODEL_ID?.trim() ||
    "gemini-live-2.5-flash-native-audio";
  const ariUser = "drts-sim-ari";
  const ariPass = `ari-${randomUUID().slice(0, 12)}`;
  const stasisAppName = "drts-voice";
  const carrierEndpointName = "carrier-trunk";
  const dnis = "19000";

  const accessToken = await fetchGcpAccessToken();
  const apiGateway = await startVoiceApiSimGateway();
  const bridge = await startSipAriBridge({
    ariUsername: ariUser,
    ariPassword: ariPass,
    stasisAppName,
    carrierEndpointName,
    dnis,
  });

  const workerPort = 13002;
  const workerLogs = [];
  const providerEventCounts = {};
  const providerErrors = [];
  const seenProviderErrorKeys = new Set();
  const observerPath = fileURLToPath(
    new URL("./provider-observer.mjs", import.meta.url),
  );
  const workerChild = spawn(
    process.execPath,
    ["--import", observerPath, workerEntrypoint],
    {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        ...process.env,
        NODE_ENV: "production",
        DRTS_ENV: "development",
        SIM_OBSERVE_PROVIDER: "1",
        SIM_WORKER_ENTRYPOINT: workerEntrypoint,
        VOICE_MEDIA_PORT: String(workerPort),
        VOICE_API_BASE_URL: apiGateway.baseUrl,
        VOICE_API_WORKLOAD_AUDIENCE:
          process.env.VOICE_API_WORKLOAD_AUDIENCE?.trim() ||
          "https://drts-dev-api-r6ykdme3wa-uc.a.run.app",
        VOICE_PBX_ARI_HTTP_BASE_URL: bridge.ariServer.httpBaseUrl,
        VOICE_PBX_ARI_WS_BASE_URL: bridge.ariServer.wsBaseUrl,
        VOICE_PBX_ARI_USERNAME: ariUser,
        VOICE_PBX_ARI_PASSWORD: ariPass,
        VOICE_PBX_STASIS_APP_NAME: stasisAppName,
        VOICE_PBX_CARRIER_ENDPOINT_NAME: carrierEndpointName,
        VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
        VOICE_NATIVE_ROUTE_ENABLED: "true",
        VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
        VOICE_NATIVE_PROVIDER: "gemini_live",
        VOICE_NATIVE_GEMINI_PROJECT: projectId,
        VOICE_NATIVE_GEMINI_LOCATION: location,
        VOICE_NATIVE_GEMINI_MODEL_ID: modelId,
        VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
        VOICE_CONFIRMATION_READBACK_MODE: "auto",
      },
    },
  );

  workerChild.on("message", (msg) => {
    if (!msg || typeof msg !== "object" || msg.channel !== "sim_obs") return;
    const key =
      msg.source === "transport"
        ? `transport:${msg.event_type}${msg.termination ? `:${msg.termination}` : ""}`
        : `${msg.source}:${msg.kind}`;
    providerEventCounts[key] = (providerEventCounts[key] || 0) + 1;
    if (
      (msg.kind === "error" || msg.kind === "ended" || msg.kind === "goAway") &&
      providerErrors.length < 10
    ) {
      const errEntry = {
        source: msg.source,
        kind: msg.kind,
        ...(msg.code ? { code: msg.code } : {}),
        ...(msg.message ? { message: msg.message } : {}),
        ...(msg.reason ? { reason: msg.reason } : {}),
      };
      const sig = JSON.stringify(errEntry);
      if (!seenProviderErrorKeys.has(sig)) {
        seenProviderErrorKeys.add(sig);
        providerErrors.push(errEntry);
      }
    }
  });

  const captureLog = (chunk) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) {
        workerLogs.push(trimmed.slice(0, 220));
        if (workerLogs.length > 40) workerLogs.shift();
      }
    }
  };
  workerChild.stdout.on("data", captureLog);
  workerChild.stderr.on("data", captureLog);

  const scenarioDefs = [
    {
      id: "SIM-01-MANDARIN-KB",
      utteranceId: "syn_cmn_tw_mandarin_01",
      expectReturnAudio: true,
      noReturn: false,
    },
    {
      id: "SIM-02-MANDARIN-BOOKING",
      utteranceId: "syn_cmn_tw_mandarin_02",
      expectReturnAudio: true,
      noReturn: false,
    },
    {
      id: "SIM-03-MIXED-GEO",
      utteranceId: "syn_code_switched_intra_sentential_02",
      expectReturnAudio: true,
      noReturn: false,
    },
    {
      id: "SIM-04-EN-MIXED-HANDOFF",
      utteranceId: "syn_english_brand_and_place_mixed_06",
      expectReturnAudio: true,
      noReturn: false,
    },
    {
      id: "SIM-05-NO-RETURN-CONTROL",
      utteranceId: "syn_nan_tw_taiwanese_01",
      expectReturnAudio: false,
      noReturn: true,
    },
  ];

  const scenarios = [];
  const synthesizersUsed = new Set();

  try {
    const boot = await waitForHealthAndReady(workerPort, workerChild);
    const ariDeadline = Date.now() + 5_000;
    while (!bridge.isAriConnected() && Date.now() < ariDeadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!bridge.isAriConnected()) {
      throw new Error("worker_ari_ws_not_connected");
    }

    for (const def of scenarioDefs) {
      const entry = pickCorpusEntry(def.utteranceId);
      const t0 = Date.now();
      const synth1 = await synthesizeSpeechToUlawFrames({
        text: entry.text,
        voice: entry.voice_profile,
        noiseProfile: entry.noise_profile,
        accessToken,
      });
      synthesizersUsed.add(synth1.synthesizer);
      const turns = [synth1.frames];

      if (entry.follow_up_text) {
        const synth2 = await synthesizeSpeechToUlawFrames({
          text: entry.follow_up_text,
          voice: entry.voice_profile,
          noiseProfile: entry.noise_profile,
          accessToken,
        });
        synthesizersUsed.add(synth2.synthesizer);
        turns.push(synth2.frames);
      }

      const execBefore = apiGateway.state.toolExecutions.length;
      const admissionsBefore = apiGateway.state.admissions.length;
      bridge.resetCallOutboundStats();
      bridge.setNoReturnMode(def.noReturn);

      const callResult = await placeSipCall({
        targetHost: "127.0.0.1",
        targetSipPort: bridge.sipPort,
        fromUser: entry.speaker_id,
        toUser: dnis,
        turns,
        listenWindowAfterTurnMs: def.noReturn ? 5_000 : 16_000,
        postResponseSilenceMs: 2_500,
      });

      await new Promise((r) => setTimeout(r, 1000));
      const newAdmissions = apiGateway.state.admissions.slice(admissionsBefore);
      const newTools = apiGateway.state.toolExecutions.slice(execBefore);
      const outboundStats = bridge.getOutboundStats();

      const passed =
        callResult.sipInviteStatus === 200 &&
        callResult.sipByeStatus === 200 &&
        newAdmissions.length === 1 &&
        callResult.txRtpPackets >= 30 &&
        (def.expectReturnAudio
          ? callResult.rxRtpPackets > 10 && callResult.rxAudible
          : callResult.rxRtpPackets === 0 && !callResult.rxAudible);

      scenarios.push({
        id: def.id,
        stratum_id: entry.stratum_id,
        utterance_id: entry.utterance_id,
        synthetic: true,
        synthesizer: synth1.synthesizer,
        noise_profile: entry.noise_profile,
        caller_duration_ms: synth1.durationMs,
        caller_sha256: synth1.sha256,
        sip_invite_status: callResult.sipInviteStatus,
        sip_bye_status: callResult.sipByeStatus,
        admitted_sessions: newAdmissions.length,
        tx_rtp_packets: callResult.txRtpPackets,
        ari_outbound_frames: outboundStats.callAriOutboundFrames,
        ari_outbound_non_silent_frames:
          outboundStats.callAriOutboundNonSilentFrames,
        bridge_rtp_forwarded: outboundStats.callRtpForwarded,
        rx_rtp_packets: callResult.rxRtpPackets,
        rx_non_silent_packets: callResult.rxNonSilentPackets,
        rx_duration_ms: callResult.rxDurationMs,
        rx_rms: Number(callResult.rxRms.toFixed(4)),
        rx_audible: callResult.rxAudible,
        rx_sha256: callResult.rxSha256,
        autonomous_tools: newTools.map((t) => ({
          tool: t.tool,
          outcome: t.outcome,
        })),
        latency_ms: Date.now() - t0,
        expect_return_audio: def.expectReturnAudio,
        passed,
      });

      await new Promise((r) => setTimeout(r, 1500));
    }

    const totalToolCalls = apiGateway.state.toolExecutions.length;
    const allScenariosPassed = scenarios.every((s) => s.passed);
    const overallPassed =
      boot.readyStatus === 200 &&
      allScenariosPassed &&
      totalToolCalls >= 1;

    const ariEventCounts = bridge.ariServer.core.observations.reduce((acc, o) => {
      acc[o.kind] = (acc[o.kind] || 0) + 1;
      return acc;
    }, {});

    const report = {
      sim_channel: "sip_to_llm_report",
      candidate_sha: process.env.CANDIDATE_SHA || "unknown",
      executed_at: new Date().toISOString(),
      elapsed_ms: Date.now() - startedAtMs,
      provider: "gemini_live",
      model_id: modelId,
      gcp_project: projectId,
      gcp_location: location,
      corpus_version: SYNTHETIC_CORPUS_VERSION,
      corpus_provenance: "synthetic_llm_authored_not_real_human",
      corpus_130_validation: corpusCheck,
      synthesizers_used: [...synthesizersUsed],
      worker_boot: boot,
      ari_ws_connected: bridge.isAriConnected(),
      total_admissions: apiGateway.state.admissions.length,
      total_autonomous_tool_calls: totalToolCalls,
      tool_breakdown: apiGateway.state.toolExecutions.reduce((acc, t) => {
        acc[t.tool] = (acc[t.tool] || 0) + 1;
        return acc;
      }, {}),
      api_request_counts: apiGateway.state.requestCounts,
      ari_event_counts: ariEventCounts,
      provider_event_counts: providerEventCounts,
      provider_errors: providerErrors,
      scenarios,
      overall_passed: overallPassed,
      honest_scope_note:
        "All caller speech comes from the LLM-authored 130-utterance synthetic corpus; real human 130-holdout strata and real carrier PSTN lines remain separate D3 obligations.",
      worker_log_tail: overallPassed ? [] : workerLogs.slice(-15),
    };

    process.stdout.write(`${JSON.stringify(report)}\n`);
    process.exitCode = overallPassed ? 0 : 1;
  } finally {
    workerChild.kill("SIGTERM");
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        workerChild.kill("SIGKILL");
        resolve();
      }, 3000);
      workerChild.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    await bridge.close();
    await apiGateway.close();
  }
}

runSimulation().catch((err) => {
  process.stdout.write(
    `${JSON.stringify({
      sim_channel: "sip_to_llm_report",
      overall_passed: false,
      fatal_error: err instanceof Error ? err.message : String(err),
    })}\n`,
  );
  process.exitCode = 1;
});
