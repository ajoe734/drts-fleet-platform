import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hostedC07Query, openC07Fixture } from "./c07-fixture.mjs";
import { createG08Fixture, hostedG08Query } from "./g08-fixture.mjs";
import { preparedUtterance } from "./prepared-case-caller.mjs";
import {
  PREPARED_CASE_IDS,
  readPreparedGrant,
} from "./prepared-case-requirements.mjs";
import { parseDispatchInputs } from "./offline-contract.mjs";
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
import { createLiveObservationBridge } from "./live-observation-bridge.mjs";
import { evaluateAllCases } from "./scenario-evaluator.mjs";
import {
  callerPcmDigest,
  synthesizePreparedCaller,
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
 * Resolves the reported model_version for the selected live voice provider
 * without letting the workflow's default Gemini model ID leak onto OpenAI runs.
 */
export function resolveProfileModelVersion(provider, env = process.env) {
  if (provider === "openai_realtime") {
    return env.VOICE_NATIVE_OPENAI_MODEL_ID?.trim() || "gpt-realtime";
  }
  return (
    env.VOICE_NATIVE_GEMINI_MODEL_ID?.trim() ||
    "gemini-live-2.5-flash-native-audio"
  );
}

/**
 * Probes upstream API /health read-only and inspects x-drts-candidate-sha
 * without mutating any DB or passenger state.
 *
 * Probes unauthenticated first because apps/api's @OpenRoute() /health rejects
 * arbitrary Google OIDC Bearer tokens with HTTP 401 (JWT_INVALID). Falls back
 * to a metadata OIDC Bearer token only when an IAM frontend rejects the
 * unauthenticated request (401/403 without x-drts-candidate-sha).
 *
 * `audience` is the service root the token is minted for. Without one, the
 * IAM rejection stands: `apiBaseUrl` may carry a path and is never an audience.
 */
export async function probeUpstreamApiHealth({
  apiBaseUrl,
  audience,
  expectedCandidateSha,
  requireExactMatch,
  fetchImpl = fetch,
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
    const healthUrl = new URL("/health", apiBaseUrl);
    let res = await fetchImpl(healthUrl, {
      signal: AbortSignal.timeout(5000),
    });
    if (
      audience &&
      (res.status === 401 || res.status === 403) &&
      !res.headers.get("x-drts-candidate-sha")
    ) {
      // Cloud Run IAM frontend rejected unauthenticated access before reaching apps/api.
      try {
        const idRes = await fetchImpl(
          `${METADATA_ROOT}/instance/service-accounts/default/identity?audience=${encodeURIComponent(audience)}`,
          {
            headers: { "Metadata-Flavor": "Google" },
            signal: AbortSignal.timeout(3000),
          },
        );
        if (idRes.ok) {
          const token = (await idRes.text()).trim();
          if (token) {
            res = await fetchImpl(healthUrl, {
              headers: { Authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(5000),
            });
          }
        }
      } catch {
        // Keep the original IAM rejection response if metadata is unavailable.
      }
    }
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

/**
 * The worker's own API settings. Its calls go through the observer proxy under
 * apps/api's global `api` prefix, which the proxy does not add again; its
 * token audience is the one this job was given.
 */
export function workerVoiceApiEnv(proxyBaseUrl, audience) {
  return {
    VOICE_API_BASE_URL: `${proxyBaseUrl}/api`,
    VOICE_API_WORKLOAD_AUDIENCE: audience,
  };
}

const MEDIA_WS_TIMEOUT = "media_ws_timeout";

/** Fixed code for a failed case; the error itself is never kept. */
export function caseFailureCode(error) {
  return error?.message === MEDIA_WS_TIMEOUT
    ? MEDIA_WS_TIMEOUT
    : "post_connect_exception";
}

/**
 * Has the worker close the provider connection VA-R06 must lose, once the
 * bridge names it. Whether it closed comes back over IPC. A request the worker
 * never answers stays "requested".
 */
export function requestProviderDisconnect({ bridge, worker, workerBoot }) {
  const connection = bridge.takeProviderDisconnectTarget();
  if (!connection) return;
  workerBoot.provider_disconnect = "requested";
  worker.send(
    { kind: "close_provider_connection", connection_sha256: connection },
    // A worker that already exited has nothing left to close.
    () => {},
  );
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
  if (
    inputs.prepared_budget &&
    hashOpaqueId(process.env.D2_PREPARED_GRANT_BASE64) !==
      process.env.D2_PREPARED_GRANT_SHA256
  ) {
    throw new Error("prepared_grant_digest_mismatch");
  }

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
    prepared_budget: inputs.prepared_budget,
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

  const apiAudience = process.env.VOICE_API_WORKLOAD_AUDIENCE?.trim() || "";
  const apiProbe = await probeUpstreamApiHealth({
    apiBaseUrl: process.env.VOICE_API_BASE_URL?.trim() || "",
    audience: apiAudience,
    expectedCandidateSha: inputs.candidate_sha,
    requireExactMatch: !inputs.dry_run,
  });

  const negativeConfigCheck =
    await runNegativeConfigSubprocessCheck(workerEntrypoint);

  const bridge = createLiveObservationBridge({
    startedAtMs,
    expectedWireProvider:
      provider === "gemini_live" ? "gemini_vertex" : "openai",
  });
  const fixtureStatus = {};
  const preparedAudio = {};
  let executedSyntheticCalls = 0;
  const workerBoot = {
    spawned: false,
    worker_ready: false,
    ari_ws_connected: false,
    exit_code: null,
    executed_synthetic_calls: 0,
    case_failure_codes: {},
    provider_disconnect: "not_requested",
  };
  let defaultNotRunReason = inputs.dry_run ? "dry_run" : "no_hosted_evidence";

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
      ariServer.core.on("observation", (ariObs) =>
        bridge.onAriObservation(ariObs),
      );
      ariServer.core.on("outbound_audio", (payload) =>
        bridge.onAriOutboundAudio(payload),
      );
      let ariWsConnected = false;
      ariServer.core.on("ari_ws_connected", () => {
        ariWsConnected = true;
      });

      // The proxy's only client is the worker spawned below.
      const onObservation = (obs) => {
        bridge.onApiObservation(obs);
        requestProviderDisconnect({ bridge, worker: workerChild, workerBoot });
      };
      const apiProxy = await startApiObserverProxy({
        upstreamBaseUrl: process.env.VOICE_API_BASE_URL.trim(),
        expectedCandidateSha: inputs.candidate_sha,
        requireExactShaMatch: true,
        onRequest: (reqMeta) => bridge.onApiRequest(reqMeta),
        onObservation,
      });

      const workerPort = 15000 + Math.floor(Math.random() * 5000);
      const c07Selected = inputs.cases.includes("VA-C07");
      // Opt-in, default-off real provider-wire observation (see
      // provider-wire-observer.mjs): only the three cases that genuinely
      // need native-provider-observation.ts's wire fidelity (call id,
      // connection, sequence, provider turn, tool name) pay for the IPC
      // channel; every other case run never subscribes.
      const providerWireSelected = inputs.cases.some((id) =>
        ["VA-R01", "VA-R03", "VA-R06"].includes(id),
      );
      const observer = fileURLToPath(
        new URL("./c07-provider-observer.mjs", import.meta.url),
      );
      const providerWireObserver = fileURLToPath(
        new URL("./provider-wire-observer.mjs", import.meta.url),
      );
      const workerEnv = { ...process.env };
      delete workerEnv.D2_PREPARED_GRANT_BASE64;
      let activeC07Fixture;
      const workerChild = spawn(
        process.execPath,
        [
          ...(c07Selected ? ["--import", observer] : []),
          ...(providerWireSelected ? ["--import", providerWireObserver] : []),
          workerEntrypoint,
        ],
        {
          stdio: [
            "ignore",
            "pipe",
            "pipe",
            ...(c07Selected || providerWireSelected ? ["ipc"] : []),
          ],
          env: {
            ...workerEnv,
            ...(c07Selected ? { D2_C07_OBSERVE: "1" } : {}),
            ...(providerWireSelected ? { D2_PROVIDER_WIRE_OBSERVE: "1" } : {}),
            NODE_ENV: "production",
            DRTS_ENV: "development",
            VOICE_MEDIA_PORT: String(workerPort),
            ...workerVoiceApiEnv(apiProxy.baseUrl, apiAudience),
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
        },
      );
      // Never leak raw child stdout/stderr to Cloud Logging.
      workerBoot.spawned = true;
      workerChild.stdout.on("data", () => {});
      workerChild.stderr.on("data", () => {});
      if (c07Selected || providerWireSelected) {
        workerChild.on("message", (row) => {
          if (row?.kind === "provider_schema_rejection") {
            const observation = activeC07Fixture?.projectProviderRejection(row);
            if (observation) bridge.onProviderSchemaRejection(observation);
          } else if (row?.kind === "provider_wire_observation") {
            bridge.onProviderWireObservation(row.event);
          } else if (row?.kind === "provider_connection_close_result") {
            workerBoot.provider_disconnect =
              row.closed === true ? "closed" : "not_closed";
          }
        });
      }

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
        if (workerReady && !ariWsConnected) {
          const ariDeadline = Date.now() + 5_000;
          while (
            !ariWsConnected &&
            Date.now() < ariDeadline &&
            workerChild.exitCode === null
          ) {
            await new Promise((r) => setTimeout(r, 100));
          }
        }
        workerBoot.worker_ready = workerReady;
        workerBoot.ari_ws_connected = ariWsConnected;

        if (workerReady) {
          bridge.onWorkerStarted({
            selectedCases: inputs.cases,
            negativeConfigCheck,
          });
          const ttsToken = await fetchMetadataAccessTokenForTts().catch(
            () => null,
          );
          const sessionBudgetCap = EXECUTION_ENVELOPE.maxTotalProviderSessions;
          let sessionsUsed = 0;

          // Execute non-VA-A01 cases first so VA-A01 can share the formal
          // main() boot/session trace without burning a 9th paid session when
          // all 8 cases are dispatched together, while still running a real
          // standalone session when VA-A01 is dispatched alone.
          const orderedCases = [
            ...inputs.cases.filter((id) => id !== "VA-A01"),
            ...inputs.cases.filter((id) => id === "VA-A01"),
          ];

          for (const caseId of orderedCases) {
            if (caseId === "VA-R01" && provider === "gemini_live") {
              // Protocol has no arguments-delta; do not waste a paid session.
              continue;
            }
            if (caseId === "VA-A01") {
              bridge.finalizeVaA01SharedBoot({ selectedCases: inputs.cases });
              if (bridge.hasSessionOpened("VA-A01")) {
                continue;
              }
            }
            if (sessionsUsed >= sessionBudgetCap) break;

            bridge.beginCase(caseId);

            const grant = PREPARED_CASE_IDS.includes(caseId)
              ? readPreparedGrant(inputs.candidate_sha, inputs.cases)
              : null;
            const prepared = preparedUtterance(caseId, grant);
            const utterance = SYNTHETIC_UTTERANCES[caseId] ?? prepared;
            const c07Fixture =
              caseId === "VA-C07"
                ? await openC07Fixture({
                    query: hostedC07Query(),
                    inputs: grant.c07_fixture,
                    dnis: syntheticDnis,
                    account: carrierEndpoint,
                  }).catch(() => null)
                : null;
            const g08Query = caseId === "VA-G08" ? hostedG08Query() : null;
            const g08Ready =
              caseId !== "VA-G08" ||
              (await g08Query?.("SELECT 1;").catch(() => null)) === 1;
            if (
              !utterance ||
              !ttsToken ||
              !g08Ready ||
              (caseId === "VA-C07" && !c07Fixture)
            ) {
              fixtureStatus[caseId] = "fixture_unavailable";
              bridge.endCase(caseId);
              continue;
            }

            let synth;
            let bargeInSynth = null;
            let followUp;
            try {
              if (prepared) {
                [synth, followUp] = await synthesizePreparedCaller(
                  utterance,
                  ttsToken,
                );
              } else
                synth = await synthesizeUtteranceViaCloudTts({
                  text: utterance.text,
                  languageCode: utterance.language_code,
                  accessToken: ttsToken,
                });
              if (caseId === "VA-R05" && utterance.barge_in_text) {
                const maxFrames = Math.floor(
                  (EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds *
                    1000) /
                    20,
                );
                const remainingFrames = Math.max(
                  0,
                  maxFrames - synth.frames.length,
                );
                if (remainingFrames > 0) {
                  const rawBarge = await synthesizeUtteranceViaCloudTts({
                    text: utterance.barge_in_text,
                    languageCode: utterance.language_code,
                    accessToken: ttsToken,
                  });
                  bargeInSynth = {
                    ...rawBarge,
                    frames: rawBarge.frames.slice(0, remainingFrames),
                  };
                }
              }
            } catch {
              fixtureStatus[caseId] = "fixture_unavailable";
              bridge.endCase(caseId);
              continue;
            }

            sessionsUsed += 1;
            executedSyntheticCalls += 1;

            let activeConnectionId = null;
            let bargeInSent = false;
            const triggerBargeInOnce = async () => {
              if (
                bargeInSent ||
                !activeConnectionId ||
                !bargeInSynth ||
                bargeInSynth.frames.length === 0
              ) {
                return;
              }
              bargeInSent = true;
              bridge.onCallerBargeInSent({
                caseId,
                connectionId: activeConnectionId,
              });
              await ariServer
                .sendSyntheticAudioFrames(
                  activeConnectionId,
                  bargeInSynth.frames,
                  20,
                )
                .catch(() => undefined);
            };

            const faultProfile =
              caseId === "VA-R03"
                ? {
                    mode: "va_r03_reverse_order",
                    slowToolDelayMs: 450,
                    fastToolDelayMs: 60,
                  }
                : caseId === "VA-R05"
                  ? {
                      mode: "va_r05_late_terminal",
                      lateTerminalDelayMs: 1200,
                    }
                  : null;

            const g08Fixture = g08Query
              ? createG08Fixture({
                  query: g08Query,
                  dnis: syntheticDnis,
                  account: carrierEndpoint,
                })
              : null;
            apiProxy.setActiveCase(caseId, {
              faultProfile,
              g08Fixture,
              c07Fixture,
              g11Descriptions: grant?.g11_geo_sandbox_search_descriptions,
              onBeforeDelayedResponse:
                caseId === "VA-R05" ? triggerBargeInOnce : null,
            });
            activeC07Fixture = c07Fixture;

            const mediaConnected = new Promise((resolve, reject) => {
              const onConnected = ({ connectionId, sessionId }) => {
                if (c07Fixture && !c07Fixture.acceptsMedia(sessionId)) return;
                // A previous call's leg connecting late is not this case's.
                if (bridge.isMediaOfAnotherCase(caseId, connectionId)) return;
                clearTimeout(timer);
                ariServer.core.off("media_ws_connected", onConnected);
                resolve(connectionId);
              };
              const timer = setTimeout(() => {
                ariServer.core.off("media_ws_connected", onConnected);
                reject(new Error(MEDIA_WS_TIMEOUT));
              }, 15_000);
              ariServer.core.on("media_ws_connected", onConnected);
            });

            const { channelId } = ariServer.core.triggerSyntheticInboundCall({
              dnis: syntheticDnis,
              ani: `synthetic-${caseId.toLowerCase()}`,
              fixtureChannelId: c07Fixture?.channelId,
            });
            g08Fixture?.bindChannel(channelId);

            try {
              const connectionId = await mediaConnected;
              activeConnectionId = connectionId;
              bridge.onMediaConnected({ caseId, connectionId });
              await ariServer.sendSyntheticAudioFrames(
                connectionId,
                synth.frames,
                20,
              );

              if (prepared) {
                await new Promise((resolve) =>
                  setTimeout(resolve, g08Fixture ? 12_000 : 8_000),
                );
                if (g08Fixture && !g08Fixture.isStaged()) {
                  fixtureStatus[caseId] = "fixture_unavailable";
                  continue;
                }
                await ariServer.sendSyntheticAudioFrames(
                  connectionId,
                  followUp.frames,
                  20,
                );
                preparedAudio[caseId] = {
                  audio_text_sha256: getUtteranceProvenance(caseId, utterance)
                    .text_sha256,
                  audio_pcm_sha256: callerPcmDigest([
                    ...synth.frames,
                    ...followUp.frames,
                  ]),
                };
              }

              // Bounded provider response window (<= 12s within 60s per-case cap).
              if (caseId === "VA-R05") {
                const waitEnd = Date.now() + 12_000;
                while (Date.now() < waitEnd) {
                  if (bridge.hasOperationAccepted("VA-R05") && !bargeInSent) {
                    await new Promise((r) => setTimeout(r, 1_500));
                    await triggerBargeInOnce();
                  }
                  await new Promise((r) => setTimeout(r, 250));
                }
              } else {
                await new Promise((r) => setTimeout(r, 8_000));
              }

              const audioSummary =
                ariServer.core.getMediaAudioSummary(connectionId);
              if (audioSummary) {
                bridge.onMediaSummary({
                  caseId,
                  audioSummary,
                  utteranceProvenance: getUtteranceProvenance(
                    caseId,
                    utterance,
                  ),
                });
              }
            } catch (error) {
              const code = caseFailureCode(error);
              workerBoot.case_failure_codes[caseId] = code;
              bridge.onCaseFailure({ caseId, code });
            } finally {
              ariServer.core.hangupSyntheticCall(channelId);
              await apiProxy.waitForIdle(2_000);
              apiProxy.setActiveCase(null);
              activeC07Fixture = null;
              bridge.onSessionClosed({ caseId });
              bridge.endCase(caseId);
            }
          }

          bridge.finalizeVaA01SharedBoot({ selectedCases: inputs.cases });
        }
      } finally {
        workerBoot.exit_code = workerChild.exitCode;
        workerBoot.executed_synthetic_calls = executedSyntheticCalls;
        workerChild.kill("SIGTERM");
        await apiProxy.close();
        await ariServer.close();
      }
    }
  }

  const {
    timeline,
    apiObservations,
    evaluationEvents,
    mediaAudioSummaries,
    mediaAttachStages,
  } = bridge.getState();

  const evaluatedCases =
    inputs.dry_run || !budgetReservation.ok
      ? null
      : evaluateAllCases({
          selectedCases: inputs.cases,
          dryRun: inputs.dry_run,
          provider,
          // `timeline` alone is the public, validateEvidenceEvent-allowlisted
          // artifact written to timeline.json below. `evaluationEvents`
          // (bridge.getState()) preserves the TRUE chronological order
          // between those same validated entries and the raw provider-wire
          // entries (full native-provider-observation.ts fidelity, never
          // allowlist-stripped) needed for VA-R01/VA-R03/VA-R06 evaluation
          // -- never written to disk, and never reconstructed by
          // concatenating `timeline` and the wire events separately, which
          // would destroy their real interleaving.
          events: evaluationEvents,
          apiObservations,
          mediaAudioSummaries,
          staticInspection,
          negativeConfigCheck,
          fixtureStatus,
          mediaAttachStages,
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
    model_version: resolveProfileModelVersion(provider, process.env),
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
      api_health_http_status: apiProbe.http_status ?? null,
      api_probe_ok: apiProbe.ok,
      api_sha_match: apiProbe.sha_match,
      negative_config_subprocess_check: negativeConfigCheck,
      worker_boot: workerBoot,
    },
    schema_check: staticInspection.migrations,
    executed_at: executedAt,
  });

  if (inputs.prepared_case_requirements)
    manifest.prepared_audio = preparedAudio;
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
