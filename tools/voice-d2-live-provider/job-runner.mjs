import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  parseDispatchInputs,
  validateEvidenceEvent,
} from "./offline-contract.mjs";
import {
  EXECUTION_ENVELOPE,
  formatSafeStructuredLog,
  hashOpaqueId,
  reserveRunBudget,
  scanObjectForDeniedPatterns,
} from "./budget-and-privacy.mjs";
import {
  buildCaseResultsReport,
  buildCohortReport,
  buildManifest,
  loadCohortReportSchema,
  writeVerifiedArtifactBundle,
} from "./report-builder.mjs";
import { inspectCandidateSource } from "./static-inspector.mjs";
import { startAriLoopbackServer } from "./ari-loopback-leg.mjs";
import {
  evaluateUpstreamShaMatch,
  startApiObserverProxy,
} from "./api-observer-proxy.mjs";
import { evaluateAllCases } from "./scenario-evaluator.mjs";
import {
  SYNTHETIC_AUDIO_CATALOG_VERSION,
  SYNTHETIC_UTTERANCES,
  getUtteranceProvenance,
  synthesizeUtteranceViaCloudTts,
} from "./synthetic-audio.mjs";

const METADATA_ROOT = "http://metadata.google.internal/computeMetadata/v1";

async function probeMetadataTokenPresence() {
  try {
    const res = await fetch(
      `${METADATA_ROOT}/instance/service-accounts/default/token`,
      {
        headers: { "Metadata-Flavor": "Google" },
        signal: AbortSignal.timeout(3000),
      },
    );
    if (!res.ok) {
      return {
        reachable: true,
        token_obtained: false,
        http_status: res.status,
      };
    }
    const body = await res.json();
    const tokenPresent =
      typeof body?.access_token === "string" && body.access_token.length > 0;
    // Never return or log the token string in diagnostics.
    return { reachable: true, token_obtained: tokenPresent, http_status: 200 };
  } catch {
    return { reachable: false, token_obtained: false, http_status: null };
  }
}

async function fetchMetadataAccessTokenForTts() {
  const res = await fetch(
    `${METADATA_ROOT}/instance/service-accounts/default/token`,
    {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(3000),
    },
  );
  if (!res.ok) throw new Error(`metadata_token_http_${res.status}`);
  const body = await res.json();
  if (typeof body?.access_token !== "string" || !body.access_token) {
    throw new Error("metadata_token_missing");
  }
  return body.access_token;
}

/**
 * Runs unmodified candidate worker `node /app/worker/dist/server.js` in a
 * negative strict-environment subprocess with provider config removed, and
 * verifies `/ready` returns HTTP 503 `voice_runtime_not_production_capable`
 * with zero fixture fallback. Captures all child stdout/stderr privately.
 */
async function runNegativeConfigSubprocessCheck(workerEntrypointPath) {
  if (!existsSync(workerEntrypointPath)) {
    return {
      ok: false,
      reason: "worker_entrypoint_missing",
      ready_status_code: null,
    };
  }

  const port = 14000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [workerEntrypointPath], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "production",
      DRTS_ENV: "staging",
      VOICE_MEDIA_PORT: String(port),
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "false",
    },
  });

  // Drain child stdout/stderr privately so raw logs never reach Cloud Logging.
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});

  let readyStatusCode = null;
  let readyReason = null;
  let healthOk = false;

  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const healthRes = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(1000),
        });
        if (healthRes.status === 200) {
          healthOk = true;
          const readyRes = await fetch(`http://127.0.0.1:${port}/ready`, {
            signal: AbortSignal.timeout(1000),
          });
          readyStatusCode = readyRes.status;
          const readyBody = await readyRes.json().catch(() => ({}));
          readyReason =
            typeof readyBody?.reason === "string" ? readyBody.reason : null;
          break;
        }
      } catch {
        // Still starting up.
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  return {
    ok:
      healthOk &&
      readyStatusCode === 503 &&
      readyReason === "voice_runtime_not_production_capable",
    health_ok: healthOk,
    ready_status_code: readyStatusCode,
    ready_reason: readyReason,
  };
}

/**
 * Probes upstream API /health read-only and inspects x-drts-candidate-sha
 * without mutating any DB or passenger state.
 */
async function probeUpstreamApiHealth({
  apiBaseUrl,
  expectedCandidateSha,
  requireExactMatch,
}) {
  if (!apiBaseUrl) {
    return {
      ok: false,
      reachable: false,
      reason: "api_base_url_unset",
      sha_match: {
        ok: false,
        exact_match: false,
        observed_sha: "absent_or_invalid",
      },
    };
  }
  try {
    const headers = {};
    // Try fetching an OIDC identity token from GCP metadata for private Cloud Run API.
    try {
      const idRes = await fetch(
        `${METADATA_ROOT}/instance/service-accounts/default/identity?audience=${encodeURIComponent(apiBaseUrl)}`,
        {
          headers: { "Metadata-Flavor": "Google" },
          signal: AbortSignal.timeout(3000),
        },
      );
      if (idRes.ok) {
        const token = (await idRes.text()).trim();
        if (token) headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Unauthenticated /health fallback if metadata unavailable.
    }
    const res = await fetch(new URL("/health", apiBaseUrl), {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    const shaMatch = evaluateUpstreamShaMatch({
      expectedCandidateSha,
      observedHeaderSha: res.headers.get("x-drts-candidate-sha"),
      requireExactMatch,
    });
    return {
      ok: res.ok && shaMatch.ok,
      reachable: true,
      http_status: res.status,
      sha_match: shaMatch,
    };
  } catch {
    return {
      ok: false,
      reachable: false,
      reason: "upstream_api_unreachable",
      sha_match: {
        ok: false,
        exact_match: false,
        observed_sha: "absent_or_invalid",
      },
    };
  }
}

async function runJob() {
  const startedAtMs = Date.now();
  const executedAt = new Date(startedAtMs).toISOString();

  // Hard 15-minute wall-clock watchdog matching EXECUTION_ENVELOPE.taskTimeoutSeconds.
  const watchdog = setTimeout(() => {
    process.stdout.write(
      formatSafeStructuredLog({
        d2_harness_channel: "watchdog_timeout",
        elapsed_ms: Date.now() - startedAtMs,
      }) + "\n",
    );
    process.exit(124);
  }, EXECUTION_ENVELOPE.taskTimeoutSeconds * 1000);
  watchdog.unref();

  const inputs = parseDispatchInputs({
    candidate_sha: process.env.CANDIDATE_SHA,
    cases: process.env.CASES,
    dry_run: process.env.DRY_RUN ?? "true",
  });

  const candidateRoot = process.env.D2_CANDIDATE_ROOT || "/app/candidate";
  const workerEntrypoint =
    process.env.D2_WORKER_ENTRYPOINT || "/app/worker/dist/server.js";
  const schemaPath =
    process.env.D2_COHORT_SCHEMA_PATH ||
    "/app/fixtures/cohort-report.schema.json";
  const outDir = process.env.D2_OUTPUT_DIR || "/tmp/voice-d2-output";
  const provider =
    (process.env.VOICE_NATIVE_PROVIDER || "gemini_live")
      .trim()
      .toLowerCase() === "openai_realtime"
      ? "openai_realtime"
      : "gemini_live";

  const budgetReservation = reserveRunBudget({
    cases: inputs.cases,
    dry_run: inputs.dry_run,
    provider,
    includes_tts: !inputs.dry_run,
  });

  const metadataCheck = await probeMetadataTokenPresence();
  const staticInspection = existsSync(candidateRoot)
    ? inspectCandidateSource(candidateRoot)
    : {
        va_a01: { ok: false, reason: "candidate_source_not_mounted" },
        va_a02: {
          ok: false,
          tool_contract_version: "2026-12-07.v1",
          tool_registry_sha256: "0".repeat(64),
          tool_count: 0,
        },
        va_a05: { ok: false, default_unverified_branches: [] },
        migrations: {
          ok: true,
          applied_check_status: "candidate_source_not_mounted",
        },
      };

  const apiProbe = await probeUpstreamApiHealth({
    apiBaseUrl: process.env.VOICE_API_BASE_URL?.trim() || "",
    expectedCandidateSha: inputs.candidate_sha,
    requireExactMatch: !inputs.dry_run,
  });

  const negativeConfigCheck =
    await runNegativeConfigSubprocessCheck(workerEntrypoint);

  const timeline = [];
  const apiObservations = [];
  const mediaAudioSummaries = {};
  const fixtureStatus = {};
  let executedSyntheticCalls = 0;
  let defaultNotRunReason = inputs.dry_run ? "dry_run" : "no_hosted_evidence";

  const recordEvent = (rawEvent) => {
    timeline.push(validateEvidenceEvent(rawEvent));
  };

  if (!budgetReservation.ok) {
    defaultNotRunReason = budgetReservation.reason;
  } else if (!inputs.dry_run) {
    // Live mode requires verified candidate-matched API, metadata token, and isolated synthetic DNIS.
    const syntheticDnis = process.env.VOICE_D2_SYNTHETIC_DNIS?.trim() || "";
    const carrierEndpoint =
      process.env.VOICE_PBX_CARRIER_ENDPOINT_NAME?.trim() ||
      "drts-d2-synthetic";
    const stasisAppName =
      process.env.VOICE_PBX_STASIS_APP_NAME?.trim() || "drts-voice-d2";

    if (!apiProbe.ok) {
      defaultNotRunReason =
        apiProbe.sha_match?.reason === "schema_mismatch"
          ? "schema_mismatch"
          : "missing_database";
    } else if (!metadataCheck.token_obtained && provider === "gemini_live") {
      defaultNotRunReason = "missing_iam";
    } else if (!syntheticDnis) {
      defaultNotRunReason = "fixture_unavailable";
    } else {
      // Boot unmodified candidate worker against Job-local ARI loopback + transparent API proxy.
      const ariUser = `d2-${randomBytes(6).toString("hex")}`;
      const ariPass = randomBytes(16).toString("hex");
      const ariServer = await startAriLoopbackServer({
        ariUsername: ariUser,
        ariPassword: ariPass,
        stasisAppName,
        carrierEndpointName: carrierEndpoint,
        negotiatedFormat: "ulaw",
      });
      const apiProxy = await startApiObserverProxy({
        upstreamBaseUrl: process.env.VOICE_API_BASE_URL.trim(),
        expectedCandidateSha: inputs.candidate_sha,
        requireExactShaMatch: true,
        onObservation: (obs) => apiObservations.push(obs),
      });

      const workerPort = 15000 + Math.floor(Math.random() * 5000);
      const workerChild = spawn(process.execPath, [workerEntrypoint], {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          NODE_ENV: "production",
          DRTS_ENV: "development",
          VOICE_MEDIA_PORT: String(workerPort),
          VOICE_API_BASE_URL: apiProxy.baseUrl,
          VOICE_API_WORKLOAD_AUDIENCE: process.env.VOICE_API_BASE_URL.trim(),
          VOICE_PBX_ARI_HTTP_BASE_URL: ariServer.httpBaseUrl,
          VOICE_PBX_ARI_WS_BASE_URL: ariServer.wsBaseUrl,
          VOICE_PBX_ARI_USERNAME: ariUser,
          VOICE_PBX_ARI_PASSWORD: ariPass,
          VOICE_PBX_STASIS_APP_NAME: stasisAppName,
          VOICE_PBX_CARRIER_ENDPOINT_NAME: carrierEndpoint,
          VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
          VOICE_NATIVE_ROUTE_ENABLED: "true",
          VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
          VOICE_NATIVE_PROVIDER: provider,
        },
      });
      // Never leak raw child stdout/stderr to Cloud Logging.
      workerChild.stdout.on("data", () => {});
      workerChild.stderr.on("data", () => {});

      try {
        // Wait for worker /health 200 and ARI WS attach.
        const bootDeadline = Date.now() + 15_000;
        let workerReady = false;
        while (Date.now() < bootDeadline && workerChild.exitCode === null) {
          try {
            const h = await fetch(`http://127.0.0.1:${workerPort}/health`, {
              signal: AbortSignal.timeout(1000),
            });
            if (h.status === 200) {
              workerReady = true;
              break;
            }
          } catch {
            // waiting
          }
          await new Promise((r) => setTimeout(r, 250));
        }

        if (workerReady) {
          const ttsToken = await fetchMetadataAccessTokenForTts().catch(
            () => null,
          );
          const sessionBudgetCap = EXECUTION_ENVELOPE.maxTotalProviderSessions;
          let sessionsUsed = 0;

          for (const caseId of inputs.cases) {
            if (caseId === "VA-R01" && provider === "gemini_live") {
              // Protocol has no arguments-delta; do not waste a paid session.
              continue;
            }
            if (sessionsUsed >= sessionBudgetCap) break;

            recordEvent({
              case_id: caseId,
              event_type: "worker_started",
              elapsed_ms: Date.now() - startedAtMs,
            });

            const utterance = SYNTHETIC_UTTERANCES[caseId];
            if (!utterance || !ttsToken) {
              fixtureStatus[caseId] = "fixture_unavailable";
              continue;
            }

            let synth;
            try {
              synth = await synthesizeUtteranceViaCloudTts({
                text: utterance.text,
                languageCode: utterance.language_code,
                accessToken: ttsToken,
              });
            } catch {
              fixtureStatus[caseId] = "fixture_unavailable";
              continue;
            }

            sessionsUsed += 1;
            executedSyntheticCalls += 1;

            const mediaConnected = new Promise((resolve, reject) => {
              const timer = setTimeout(
                () => reject(new Error("media_ws_timeout")),
                15_000,
              );
              ariServer.core.once("media_ws_connected", ({ connectionId }) => {
                clearTimeout(timer);
                resolve(connectionId);
              });
            });

            const { channelId } = ariServer.core.triggerSyntheticInboundCall({
              dnis: syntheticDnis,
              ani: `synthetic-${caseId.toLowerCase()}`,
            });

            try {
              const connectionId = await mediaConnected;
              recordEvent({
                case_id: caseId,
                event_type: "session_opened",
                elapsed_ms: Date.now() - startedAtMs,
                correlation_sha256: hashOpaqueId(connectionId),
                generation: 1,
              });
              await ariServer.sendSyntheticAudioFrames(
                connectionId,
                synth.frames,
                20,
              );
              // Allow bounded provider response window (<= 15s within 60s per-case cap).
              await new Promise((r) => setTimeout(r, 8_000));
              const audioSummary =
                ariServer.core.getMediaAudioSummary(connectionId);
              if (audioSummary) {
                mediaAudioSummaries[caseId] = {
                  ...audioSummary,
                  utterance_provenance: getUtteranceProvenance(caseId),
                };
                if (audioSummary.outbound_audible) {
                  recordEvent({
                    case_id: caseId,
                    event_type: "audio_output_observed",
                    elapsed_ms: Date.now() - startedAtMs,
                    correlation_sha256: audioSummary.outbound_sha256,
                  });
                }
              }
            } catch {
              // Admission or media attach failed; recorded honestly via lack of events.
            } finally {
              ariServer.core.hangupSyntheticCall(channelId);
              recordEvent({
                case_id: caseId,
                event_type: "session_closed",
                elapsed_ms: Date.now() - startedAtMs,
              });
            }
          }
        }
      } finally {
        workerChild.kill("SIGTERM");
        await apiProxy.close();
        await ariServer.close();
      }
    }
  }

  const evaluatedCases =
    inputs.dry_run || !budgetReservation.ok
      ? null
      : evaluateAllCases({
          selectedCases: inputs.cases,
          dryRun: inputs.dry_run,
          provider,
          events: timeline,
          apiObservations,
          mediaAudioSummaries,
          staticInspection,
          negativeConfigCheck,
          fixtureStatus,
        });

  const caseResults = buildCaseResultsReport({
    inputs,
    evaluatedCases,
    defaultNotRunReason,
    executed_at: executedAt,
  });

  const profileIdentity = {
    provider:
      provider === "gemini_live" ? "vertex_gemini_live" : "openai_realtime",
    model_version:
      process.env.VOICE_NATIVE_GEMINI_MODEL_ID?.trim() ||
      "gemini-live-2.5-flash-native-audio",
    audio_config_version: `${SYNTHETIC_AUDIO_CATALOG_VERSION}:ulaw-8khz-20ms`,
    prompt_version: SYNTHETIC_AUDIO_CATALOG_VERSION,
    tool_contract_version:
      staticInspection.va_a02?.tool_contract_version || "2026-12-07.v1",
    tool_registry_sha256:
      staticInspection.va_a02?.tool_registry_sha256 || "0".repeat(64),
  };

  const manifest = buildManifest({
    candidate_sha: inputs.candidate_sha,
    tool_sha: process.env.TOOL_SHA || inputs.candidate_sha,
    image_digest: process.env.IMAGE_DIGEST || "unknown",
    run_id: process.env.GITHUB_RUN_ID || "local",
    run_url: process.env.GITHUB_RUN_URL || "not_dispatched",
    job_name: process.env.CLOUD_RUN_JOB || "local",
    job_execution: process.env.CLOUD_RUN_EXECUTION || "local",
    project_id: process.env.DEV_GCP_PROJECT_ID || "unverified",
    region: process.env.DEV_GCP_REGION || "us-central1",
    dry_run: inputs.dry_run,
    selected_cases: inputs.cases,
    profile_identity: profileIdentity,
    budget_reservation: budgetReservation,
    iam_preflight: {
      metadata_server_reachable: metadataCheck.reachable,
      metadata_token_obtained: metadataCheck.token_obtained,
      api_health_reachable: apiProbe.reachable,
      api_sha_match: apiProbe.sha_match,
      negative_config_subprocess_check: negativeConfigCheck,
    },
    schema_check: staticInspection.migrations,
    executed_at: executedAt,
  });

  const cohortReport = buildCohortReport({
    report_id: `voice-d2-${inputs.candidate_sha.slice(0, 12)}-${process.env.GITHUB_RUN_ID || "local"}`,
    candidate_sha: inputs.candidate_sha,
    profile_identity: profileIdentity,
    case_results_report: caseResults,
    executed_synthetic_calls_count: executedSyntheticCalls,
    executed_at: executedAt,
  });

  const cohortSchema = loadCohortReportSchema(schemaPath);
  const writeResult = writeVerifiedArtifactBundle({
    outDir,
    manifest,
    caseResults,
    cohortReport,
    timeline,
    callerMatrix: staticInspection,
    cohortSchema,
  });

  // Emit ONLY one privacy-verified structured summary record for GitHub runner collection.
  const bundleRecord = {
    d2_harness_channel: "sanitized_bundle",
    ok: writeResult.ok,
    manifest,
    case_results: caseResults,
    cohort_report: cohortReport,
    timeline_events: timeline,
    caller_matrix: staticInspection,
  };
  const privacy = scanObjectForDeniedPatterns(bundleRecord);
  if (!privacy.ok) {
    process.stdout.write(
      formatSafeStructuredLog({
        d2_harness_channel: "sanitized_bundle",
        ok: false,
        privacy_blocked: true,
        violations: privacy.violations,
      }) + "\n",
    );
    process.exitCode = 1;
    return;
  }

  process.stdout.write(JSON.stringify(bundleRecord) + "\n");
  clearTimeout(watchdog);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runJob().catch(() => {
    process.stdout.write(
      JSON.stringify({
        d2_harness_channel: "job_runner_error",
        reason: "unhandled_job_runner_failure",
      }) + "\n",
    );
    process.exitCode = 1;
  });
}
