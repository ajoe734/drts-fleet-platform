import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startAriLoopbackServer } from "../voice-d2-live-provider/ari-loopback-leg.mjs";
import { loadAndVerifyAudioPack, sha256Buffer } from "./audio-pack.mjs";
import { sanitizeApiEvent } from "./privacy-sanitizer.mjs";
import { isLoopbackUrl } from "./provider-usage-preload.mjs";
import { isValidGitSha, SHARED_COMPARISON_TIMEOUTS } from "./scenarios.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = path.join(__dirname, "provider-usage-preload.mjs");
const SECRET_VERSION_RE = /^[1-9]\d*$/;
const MAPS_TOOL_NAMES = new Set([
  "resolve_location",
  "estimate_fare",
  "geocode_address",
]);

export function resolveRepoCandidateSha(repoRoot) {
  if (typeof repoRoot !== "string" || !repoRoot.trim()) {
    throw new Error("invalid_repo_root");
  }
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: path.resolve(repoRoot),
    encoding: "utf8",
  }).trim();
  if (!isValidGitSha(sha)) {
    throw new Error(`invalid_repo_candidate_sha:${sha}`);
  }
  return sha.toLowerCase();
}

export function verifyWorkerDistExists(repoRoot) {
  const workerEntry = path.resolve(
    repoRoot,
    "apps/voice-media-worker/dist/server.js",
  );
  if (!existsSync(workerEntry)) {
    throw new Error(`missing_compiled_worker:${workerEntry}`);
  }
  return workerEntry;
}

/**
 * Fetches an explicitly pinned numeric version of the OpenAI secret key.
 * NEVER uses "latest" and NEVER deletes or disables any secret version.
 */
export function fetchOpenAiSecretVersion({
  secretName = "drts-dev-voice-openai-api-key",
  secretVersion,
  gcpProject,
  execImpl = execFileSync,
}) {
  const version =
    secretVersion !== undefined && secretVersion !== null
      ? String(secretVersion).trim()
      : "";
  if (!SECRET_VERSION_RE.test(version)) {
    throw new Error("missing_or_invalid_openai_secret_version");
  }
  if (typeof gcpProject !== "string" || !gcpProject.trim()) {
    throw new Error("missing_gcp_project_for_secret_access");
  }
  const key = execImpl(
    "gcloud",
    [
      "secrets",
      "versions",
      "access",
      version,
      `--secret=${secretName}`,
      `--project=${gcpProject.trim()}`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, CLOUDSDK_CORE_DISABLE_PROMPTS: "1" },
    },
  ).trim();
  if (!key) {
    throw new Error("empty_openai_secret_value");
  }
  return { key, secretVersion: version };
}

export function mintGcloudAccessToken({ execImpl = execFileSync } = {}) {
  return execImpl("gcloud", ["auth", "print-access-token"], {
    encoding: "utf8",
    env: { ...process.env, CLOUDSDK_CORE_DISABLE_PROMPTS: "1" },
  }).trim();
}

export function computeOrdersSnapshotSha256(orders) {
  const canonical = Array.isArray(orders)
    ? [...orders]
        .map((o) => ({
          order_id: o.order_id ?? null,
          status: o.status ?? null,
          order_source: o.order_source ?? null,
          service_product_code: o.service_product_code ?? null,
        }))
        .sort((a, b) => String(a.order_id).localeCompare(String(b.order_id)))
    : [];
  return sha256Buffer(Buffer.from(JSON.stringify(canonical), "utf8"));
}

/**
 * Parameterized PostgreSQL adapter (no hardcoded container name or path).
 */
export function createPostgresDbAdapter({
  pgContainer,
  pgUser = "drts",
  pgDatabase = "drts",
  pgHost = "127.0.0.1",
  execImpl = execFileSync,
}) {
  if (typeof pgContainer !== "string" || !pgContainer.trim()) {
    throw new Error("missing_pg_container");
  }
  function psql(sql) {
    return execImpl(
      "docker",
      [
        "exec",
        pgContainer.trim(),
        "psql",
        "-h",
        pgHost,
        "-U",
        pgUser,
        "-d",
        pgDatabase,
        "-XAtq",
        "-c",
        sql,
      ],
      { encoding: "utf8" },
    ).trim();
  }
  function getOrdersSnapshot() {
    const out = psql(
      `SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'order_id', order_id,
        'order_no', order_no,
        'status', status,
        'order_source', order_source,
        'call_id', call_id,
        'service_product_code', service_product_code,
        'created_at', created_at
      ) ORDER BY created_at ASC), '[]'::jsonb) FROM ops.phase1_owned_orders;`,
    );
    return out ? JSON.parse(out) : [];
  }
  function setGlobalKillSwitch(active, reason = "comparison_runner") {
    const safeReason = String(reason).replace(/'/g, "''");
    psql(
      `UPDATE admin.feature_flags
       SET enabled = ${active ? "true" : "false"}, description = '${safeReason}', updated_at = now()
       WHERE flag_key = 'voice.admissionStopped' AND tenant_id IS NULL;`,
    );
  }
  async function resetDbState() {
    setGlobalKillSwitch(false, "Reset admission state for comparison run");
    const orders = getOrdersSnapshot();
    return {
      initialDbStateSha256: computeOrdersSnapshotSha256(orders),
      ordersCount: orders.length,
    };
  }
  return { getOrdersSnapshot, resetDbState, setGlobalKillSwitch };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (typeof timer.unref === "function") timer.unref();
  });
}

function waitFor(fn, timeoutMs, intervalMs = 50, signal = null) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const check = () => {
      if (signal?.aborted) return resolve(false);
      if (fn()) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, intervalMs);
    };
    check();
  });
}

function verifyUtteranceIntegrity(audioDir, manifestById, utteranceId, frames) {
  const entry = manifestById.get(utteranceId);
  if (!entry) {
    throw new Error(`audio_pack_missing_utterance:${utteranceId}`);
  }
  const filePath = path.join(audioDir, path.basename(entry.file));
  const rawBytes = readFileSync(filePath);
  const actualSha = sha256Buffer(rawBytes);
  if (rawBytes.byteLength !== entry.byte_length || actualSha !== entry.sha256) {
    throw new Error(`audio_pack_runtime_mismatch:${utteranceId}`);
  }
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error(`audio_pack_empty_frames:${utteranceId}`);
  }
  return actualSha;
}

/**
 * Starts a loopback TTS accounting proxy so every Google Cloud TTS request
 * made by the worker reserves char cost against `googleLedger` BEFORE
 * forwarding and commits after completion (applies to BOTH OpenAI and Gemini).
 */
async function startGoogleTtsAccountingProxy({
  targetUrl,
  googleLedger,
  getActiveProvider,
}) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const reqBuf = Buffer.concat(chunks);
      let charCount = 0;
      try {
        const parsed = JSON.parse(reqBuf.toString("utf8"));
        const text = parsed?.input?.text ?? "";
        charCount = typeof text === "string" ? text.length : 0;
      } catch {
        charCount = 0;
      }
      let reservation = null;
      if (googleLedger && charCount > 0) {
        reservation = googleLedger.reserveTts({
          chars: charCount,
          sourceProvider: getActiveProvider() ?? "unknown",
          label: "worker_confirmation_readback",
        });
        if (!reservation.ok) {
          res.statusCode = 429;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: {
                code: reservation.reason,
                message: "Google shared budget exceeded before TTS call",
              },
            }),
          );
          return;
        }
      }
      try {
        const fwdHeaders = { ...req.headers };
        delete fwdHeaders.host;
        delete fwdHeaders["content-length"];
        const up = await fetch(targetUrl, {
          method: req.method,
          headers: fwdHeaders,
          body: reqBuf,
          signal: AbortSignal.timeout(15_000),
        });
        const respBuf = Buffer.from(await up.arrayBuffer());
        if (reservation?.ok) {
          googleLedger.commitTts(reservation.reservationId, {
            actualChars: charCount,
          });
        }
        res.statusCode = up.status;
        for (const [k, v] of up.headers.entries()) {
          if (
            k.toLowerCase() === "transfer-encoding" ||
            k.toLowerCase() === "content-encoding"
          ) {
            continue;
          }
          res.setHeader(k, v);
        }
        res.end(respBuf);
      } catch (err) {
        if (reservation?.ok) {
          googleLedger.releaseReservation(reservation.reservationId);
        }
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: "TTS_PROXY_ERROR",
              message: err instanceof Error ? err.message : "proxy_error",
            },
          }),
        );
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/text:synthesize`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Real comparison call driver ported from run-live-voice-scenarios.mjs with
 * zero hardcoded paths, containers, or SHAs. Works identically with real
 * providers (Phase 2, after authorization) OR loopback fake servers (Phase 1
 * offline compiled-worker verification).
 */
export function createLiveVoiceComparisonDriver({
  repoRoot,
  audioDir,
  apiBaseUrl,
  dbAdapter,
  gcpProject = null,
  openaiSecretName = "drts-dev-voice-openai-api-key",
  openaiSecretVersion = null,
  geminiLocation = "us-central1",
  dnis = "+886200000999",
  stasisApp = "drts-voice-local",
  carrierEndpoint = "drts-d2-synthetic",
  timeouts = SHARED_COMPARISON_TIMEOUTS,
  localFakeEndpoints = null,
  googleLedger = null,
  allowRealExternalNetwork = false,
  frameIntervalMs = 20,
}) {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedAudioDir = path.resolve(audioDir);
  const workerEntry = verifyWorkerDistExists(resolvedRoot);
  const loadedAudio = loadAndVerifyAudioPack(resolvedAudioDir);
  const manifestById = new Map(
    loadedAudio.manifest.utterances.map((u) => [u.utterance_id, u]),
  );

  if (localFakeEndpoints) {
    if (
      localFakeEndpoints.openai_realtime &&
      !isLoopbackUrl(localFakeEndpoints.openai_realtime)
    ) {
      throw new Error("local_fake_openai_ws_must_be_loopback");
    }
    if (
      localFakeEndpoints.gemini_live &&
      !isLoopbackUrl(localFakeEndpoints.gemini_live)
    ) {
      throw new Error("local_fake_gemini_ws_must_be_loopback");
    }
    if (
      localFakeEndpoints.ttsUrl &&
      !isLoopbackUrl(localFakeEndpoints.ttsUrl)
    ) {
      throw new Error("local_fake_tts_url_must_be_loopback");
    }
  } else if (!allowRealExternalNetwork) {
    throw new Error("live_external_network_disabled");
  }

  let runtime = null;
  let activeProvider = null;
  let activeModelId = null;
  let activeChannelId = null;
  let activeCallId = null;
  let activeRecordObservation = null;
  let activeRecordUsage = null;
  let activeScenarioId = null;
  let outboundAudioPackets = 0;
  let lastAudibleAt = 0;
  const events = [];
  const workerLogs = [];
  const sentUtteranceDigests = new Map();
  let observedWorkerEntry = null;
  let observedCandidateSha = null;

  async function ensureRuntime(provider, modelId) {
    if (
      runtime &&
      activeProvider === provider &&
      activeModelId === modelId &&
      runtime.worker.exitCode === null &&
      !runtime.worker.killed
    ) {
      return runtime;
    }
    await closeRuntime();

    activeProvider = provider;
    activeModelId = modelId;
    observedCandidateSha = resolveRepoCandidateSha(resolvedRoot);
    events.length = 0;
    workerLogs.length = 0;

    // 1. Optional TTS accounting proxy for Google Cloud TTS (shared US$2 cap).
    const rawTtsTarget =
      localFakeEndpoints?.ttsUrl ??
      "https://texttospeech.googleapis.com/v1/text:synthesize";
    const ttsProxy = await startGoogleTtsAccountingProxy({
      targetUrl: rawTtsTarget,
      googleLedger,
      getActiveProvider: () => activeProvider,
    });

    // 2. Transparent API observer proxy (forwards to local apps/api or fake API).
    const apiBaseUrlParsed = new URL(apiBaseUrl);
    const apiBaseOrigin = apiBaseUrlParsed.origin;
    const apiBasePath = apiBaseUrlParsed.pathname.replace(/\/+$/, "");
    const apiBaseNormalized = apiBaseUrl.replace(/\/+$/, "");
    const proxy = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const reqBuf = Buffer.concat(chunks);
        const reqText = reqBuf.toString("utf8");
        const reqUrl = req.url || "/";
        let reqJson = null;
        try {
          reqJson = reqText ? JSON.parse(reqText) : null;
        } catch {
          reqJson = null;
        }

        // Charge Google Maps SKU into the shared US$2 Google ledger BEFORE forwarding
        // location/fare tool calls (applies to BOTH OpenAI and Gemini!).
        let mapsReservation = null;
        const toolName = reqJson?.toolCall?.name ?? reqJson?.toolName ?? null;
        if (
          googleLedger &&
          !localFakeEndpoints &&
          reqUrl.includes("/tool-executions") &&
          typeof toolName === "string" &&
          MAPS_TOOL_NAMES.has(toolName)
        ) {
          mapsReservation = googleLedger.reserveMaps({
            requestCount: 1,
            sku: toolName === "resolve_location" ? "geocode" : "default",
            sourceProvider: activeProvider ?? "unknown",
            label: toolName,
          });
          if (!mapsReservation.ok) {
            res.statusCode = 429;
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                error: {
                  code: mapsReservation.reason,
                  message: "Google shared budget exceeded before Maps call",
                },
              }),
            );
            return;
          }
        }

        const targetUrl =
          apiBasePath && reqUrl.startsWith(apiBasePath)
            ? `${apiBaseOrigin}${reqUrl}`
            : `${apiBaseNormalized}${reqUrl}`;
        const fwdHeaders = { ...req.headers };
        delete fwdHeaders.host;
        delete fwdHeaders["content-length"];
        try {
          const up = await fetch(targetUrl, {
            method: req.method,
            headers: fwdHeaders,
            body:
              req.method === "GET" || req.method === "HEAD"
                ? undefined
                : reqBuf,
            signal: AbortSignal.timeout(25_000),
          });
          const respBuf = Buffer.from(await up.arrayBuffer());
          const respText = respBuf.toString("utf8");
          if (mapsReservation?.ok) {
            googleLedger.commitMaps(mapsReservation.reservationId, {
              actualRequestCount: 1,
            });
          }
          try {
            const respJson = respText ? JSON.parse(respText) : null;
            const d = respJson?.data;
            const rawEvent = {
              ts: new Date().toISOString(),
              scenario_id: activeScenarioId,
              method: req.method,
              path: reqUrl,
              status: up.status,
            };
            if (reqUrl.includes("/pbx/admissions")) {
              rawEvent.kind = "pbx_admission";
              rawEvent.session_id = d?.sessionId ?? null;
              rawEvent.error_code = respJson?.error?.code ?? null;
            } else if (reqUrl.includes("/tool-executions")) {
              rawEvent.kind = "tool_execution";
              rawEvent.tool_name = toolName;
              rawEvent.outcome = d?.outcome ?? d?.result?.outcome ?? null;
              rawEvent.error_code =
                d?.error_code ??
                d?.result?.error_code ??
                respJson?.error?.code ??
                null;
              rawEvent.resolution_state = d?.result?.resolution_state ?? null;
              rawEvent.candidate_count = Array.isArray(d?.result?.candidates)
                ? d.result.candidates.length
                : null;
            } else if (
              reqUrl.includes("/readback-completed") ||
              reqUrl.includes("/confirmation-readback")
            ) {
              rawEvent.kind = "readback";
              rawEvent.armed = up.status >= 200 && up.status < 300;
            } else if (req.method === "POST") {
              rawEvent.kind = "post_other";
            }
            if (rawEvent.kind) {
              events.push(sanitizeApiEvent(rawEvent));
            }
          } catch {
            // Non-JSON response ignored by observer.
          }
          res.statusCode = up.status;
          for (const [k, v] of up.headers.entries()) {
            if (
              k.toLowerCase() === "transfer-encoding" ||
              k.toLowerCase() === "content-encoding"
            ) {
              continue;
            }
            res.setHeader(k, v);
          }
          res.end(respBuf);
        } catch (err) {
          if (mapsReservation?.ok) {
            googleLedger.releaseReservation(mapsReservation.reservationId);
          }
          res.statusCode = 502;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: {
                code: "PROXY_ERROR",
                message: err instanceof Error ? err.message : "proxy_error",
              },
            }),
          );
        }
      });
    });
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxyPort = proxy.address().port;

    // 3. ARI loopback telephony leg.
    const ariUser = `vpc-${randomBytes(4).toString("hex")}`;
    const ariPass = randomBytes(12).toString("hex");
    const ariServer = await startAriLoopbackServer({
      ariUsername: ariUser,
      ariPassword: ariPass,
      stasisAppName: stasisApp,
      carrierEndpointName: carrierEndpoint,
      negotiatedFormat: "ulaw",
    });

    let ariWsConnected = false;
    ariServer.core.on("ari_ws_connected", () => {
      ariWsConnected = true;
    });
    const audibleThreshold = timeouts.audible_rms_threshold ?? 0.015;
    ariServer.core.on("outbound_audio", (payload) => {
      const rms = typeof payload?.rms === "number" ? payload.rms : 0;
      if (rms >= audibleThreshold) {
        outboundAudioPackets += 1;
        lastAudibleAt = Date.now();
      }
    });

    // 4. Provider credentials (ONLY synthetic dummy tokens in local fake mode!).
    let providerEnv;
    if (provider === "openai_realtime") {
      if (localFakeEndpoints) {
        const fakeToken = "local-fake-openai-token";
        providerEnv = {
          VOICE_NATIVE_PROVIDER: "openai_realtime",
          VOICE_NATIVE_OPENAI_MODEL_ID: modelId,
          OPENAI_API_KEY: fakeToken,
          VOICE_NATIVE_REALTIME_API_KEY: fakeToken,
          VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
          VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud_tts",
          VOICE_CONFIRMATION_TTS_GCP_PROJECT: gcpProject || "drts-local-fake",
          VOICE_CONFIRMATION_TTS_URL: ttsProxy.url,
          VOICE_CONFIRMATION_TTS_ACCESS_TOKEN: "local-fake-tts-token",
        };
      } else {
        const { key } = fetchOpenAiSecretVersion({
          secretName: openaiSecretName,
          secretVersion: openaiSecretVersion,
          gcpProject,
        });
        const accessToken = mintGcloudAccessToken();
        providerEnv = {
          VOICE_NATIVE_PROVIDER: "openai_realtime",
          VOICE_NATIVE_OPENAI_MODEL_ID: modelId,
          OPENAI_API_KEY: key,
          VOICE_NATIVE_REALTIME_API_KEY: key,
          VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
          VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud_tts",
          ...(gcpProject
            ? { VOICE_CONFIRMATION_TTS_GCP_PROJECT: gcpProject }
            : {}),
          VOICE_CONFIRMATION_TTS_URL: ttsProxy.url,
          VOICE_CONFIRMATION_TTS_ACCESS_TOKEN: accessToken,
        };
      }
    } else {
      if (localFakeEndpoints) {
        providerEnv = {
          VOICE_NATIVE_PROVIDER: "gemini_live",
          VOICE_NATIVE_GEMINI_PROJECT: gcpProject || "drts-local-fake",
          VOICE_NATIVE_GEMINI_LOCATION: geminiLocation,
          VOICE_NATIVE_GEMINI_MODEL_ID: modelId,
          VOICE_NATIVE_GEMINI_ACCESS_TOKEN: "local-fake-gemini-token",
          VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
          VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud_tts",
          VOICE_CONFIRMATION_TTS_GCP_PROJECT: gcpProject || "drts-local-fake",
          VOICE_CONFIRMATION_TTS_URL: ttsProxy.url,
          VOICE_CONFIRMATION_TTS_ACCESS_TOKEN: "local-fake-tts-token",
        };
      } else {
        const accessToken = mintGcloudAccessToken();
        providerEnv = {
          VOICE_NATIVE_PROVIDER: "gemini_live",
          VOICE_NATIVE_GEMINI_PROJECT: gcpProject,
          VOICE_NATIVE_GEMINI_LOCATION: geminiLocation,
          VOICE_NATIVE_GEMINI_MODEL_ID: modelId,
          VOICE_NATIVE_GEMINI_ACCESS_TOKEN: accessToken,
          VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
          VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud_tts",
          ...(gcpProject
            ? { VOICE_CONFIRMATION_TTS_GCP_PROJECT: gcpProject }
            : {}),
          VOICE_CONFIRMATION_TTS_URL: ttsProxy.url,
          VOICE_CONFIRMATION_TTS_ACCESS_TOKEN: accessToken,
        };
      }
    }

    const fakeEnv = localFakeEndpoints
      ? {
          VOICE_COMPARE_LOCAL_FAKE_MODE: "1",
          VOICE_COMPARE_LOCAL_PROVIDER_WS_URL: localFakeEndpoints[provider],
        }
      : {};

    const workerEnv = {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      DRTS_ENV: "development",
      VOICE_MEDIA_PORT: "0",
      VOICE_API_BASE_URL: `http://127.0.0.1:${proxyPort}/api`,
      VOICE_API_WORKLOAD_AUDIENCE: apiBaseNormalized,
      VOICE_PBX_ARI_HTTP_BASE_URL: ariServer.httpBaseUrl,
      VOICE_PBX_ARI_WS_BASE_URL: ariServer.wsBaseUrl,
      VOICE_PBX_ARI_USERNAME: ariUser,
      VOICE_PBX_ARI_PASSWORD: ariPass,
      VOICE_PBX_STASIS_APP_NAME: stasisApp,
      VOICE_PBX_CARRIER_ENDPOINT_NAME: carrierEndpoint,
      VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
      VOICE_COMPARE_USAGE_OBSERVE: "1",
      ...providerEnv,
      ...fakeEnv,
    };

    const preloadHref = pathToFileURL(PRELOAD_PATH).href;
    const worker = spawn(
      process.execPath,
      [`--import=${preloadHref}`, workerEntry],
      {
        env: workerEnv,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );

    worker.stdout?.on("data", (d) => {
      const s = String(d).trim();
      if (s) workerLogs.push(s.slice(0, 300));
    });
    worker.stderr?.on("data", (d) => {
      const s = String(d).trim();
      if (s) workerLogs.push("ERR:" + s.slice(0, 300));
    });
    worker.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.kind === "worker_runtime_identity") {
        observedWorkerEntry = msg.worker_entry;
        return;
      }
      if (typeof activeRecordObservation === "function") {
        activeRecordObservation(msg);
      } else if (
        msg.kind === "provider_usage" &&
        typeof activeRecordUsage === "function"
      ) {
        activeRecordUsage(msg.usage);
      }
    });

    runtime = { worker, ariServer, proxy, ttsProxy };
    const ariOk = await waitFor(
      () => ariWsConnected || worker.exitCode !== null,
      timeouts.media_ws_connect_ms ?? 15_000,
      100,
    );
    if (!ariOk || !ariWsConnected) {
      await closeRuntime();
      throw new Error(
        `worker_ari_connect_failed:${workerLogs.slice(-5).join("|")}`,
      );
    }
    return runtime;
  }

  async function closeRuntime() {
    if (!runtime) return;
    const r = runtime;
    runtime = null;
    try {
      if (r.worker.connected) {
        r.worker.send({
          kind: "force_close_provider_connections",
          reason: "runtime_shutdown",
        });
      }
    } catch {
      // Ignore IPC teardown errors.
    }
    try {
      if (r.worker.exitCode === null && !r.worker.killed) {
        r.worker.kill("SIGTERM");
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            try {
              if (r.worker.exitCode === null) r.worker.kill("SIGKILL");
            } catch {
              // ignore
            }
            resolve();
          }, 500);
          if (typeof t.unref === "function") t.unref();
          r.worker.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    } catch {
      // ignore
    }
    await Promise.allSettled([
      r.ariServer.close(),
      new Promise((resolve) => {
        r.proxy.closeAllConnections?.();
        r.proxy.close(() => resolve());
      }),
      r.ttsProxy.close(),
    ]);
  }

  async function openCall(rt, scenarioId, ani, signal) {
    activeScenarioId = scenarioId;
    outboundAudioPackets = 0;
    lastAudibleAt = 0;
    const mediaPromise = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        rt.ariServer.core.off("media_ws_connected", onConn);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error("media_ws_timeout"));
      }, timeouts.media_ws_connect_ms ?? 15_000);
      const onConn = ({ connectionId, sessionId }) => {
        clearTimeout(t);
        signal?.removeEventListener("abort", onAbort);
        rt.ariServer.core.off("media_ws_connected", onConn);
        resolve({ connectionId, sessionId });
      };
      const onAbort = () => {
        clearTimeout(t);
        rt.ariServer.core.off("media_ws_connected", onConn);
        reject(new Error(signal?.reason?.message || "aborted_before_media_ws"));
      };
      rt.ariServer.core.on("media_ws_connected", onConn);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const { channelId } = rt.ariServer.core.triggerSyntheticInboundCall({
      dnis,
      ani,
    });
    activeChannelId = channelId;
    const { connectionId, sessionId } = await mediaPromise;
    await sleep(timeouts.post_setup_settle_ms ?? 2_500, signal);
    return { channelId, connectionId, sessionId };
  }

  async function sendUtteranceAndWait(
    rt,
    connectionId,
    utteranceId,
    scenarioEvStartIdx,
    { timeoutMs, waitReadbackArmed = false, waitTool = null, signal } = {},
  ) {
    const frames = loadedAudio.utterances.get(utteranceId);
    const verifiedSha = verifyUtteranceIntegrity(
      resolvedAudioDir,
      manifestById,
      utteranceId,
      frames,
    );
    sentUtteranceDigests.set(utteranceId, verifiedSha);

    const beforeAudio = outboundAudioPackets;
    const beforeLastAt = lastAudibleAt;
    await rt.ariServer.sendSyntheticAudioFrames(
      connectionId,
      frames,
      frameIntervalMs,
    );
    const deadline =
      Date.now() + (timeoutMs ?? timeouts.turn_reply_ms ?? 30_000);
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        return {
          sawAudio: outboundAudioPackets > beforeAudio,
          armed: false,
          aborted: true,
        };
      }
      const slice = events.slice(scenarioEvStartIdx);
      const isArmed = slice.some(
        (e) => e.kind === "readback" && e.armed === true,
      );
      if (isArmed && waitReadbackArmed) {
        return { sawAudio: outboundAudioPackets > beforeAudio, armed: true };
      }
      if (
        !waitReadbackArmed &&
        lastAudibleAt > beforeLastAt &&
        Date.now() - lastAudibleAt >=
          Math.min(2_500, timeouts.silence_settle_ms ?? 2_500)
      ) {
        if (!waitTool || slice.some((e) => e.tool_name === waitTool)) {
          return { sawAudio: true, armed: isArmed };
        }
      }
      await sleep(50, signal);
    }
    const slice = events.slice(scenarioEvStartIdx);
    return {
      sawAudio: outboundAudioPackets > beforeAudio,
      armed: slice.some((e) => e.kind === "readback" && e.armed === true),
      timedOut: true,
    };
  }

  async function hangup(rt, channelId) {
    if (!channelId) return;
    rt.ariServer.core.hangupSyntheticCall(channelId);
    if (activeChannelId === channelId) activeChannelId = null;
    await sleep(Math.min(1_200, timeouts.hangup_settle_ms ?? 1_200));
  }

  return {
    getObservedCondition() {
      return {
        candidateSha:
          observedCandidateSha ?? resolveRepoCandidateSha(resolvedRoot),
        audioPackSha256: loadedAudio.audioPackSha256,
        workerEntry: observedWorkerEntry ?? workerEntry,
      };
    },
    async forceHangup(callId, reason) {
      if (runtime && activeChannelId) {
        try {
          runtime.ariServer.core.hangupSyntheticCall(activeChannelId);
        } catch {
          // ignore
        }
        activeChannelId = null;
      }
      if (runtime?.worker?.connected) {
        try {
          runtime.worker.send({
            kind: "force_close_provider_connections",
            call_id: callId,
            reason,
          });
        } catch {
          // ignore
        }
      }
    },
    async forceTerminate() {
      await closeRuntime();
    },
    async runCallGroup({
      provider,
      modelId,
      callGroup,
      hangupSignal,
      recordUsage,
      recordProviderObservation,
    }) {
      activeCallId = callGroup.call_id;
      activeRecordUsage = recordUsage;
      activeRecordObservation = recordProviderObservation;
      const rt = await ensureRuntime(provider, modelId);

      let observationsByScenario = {};
      try {
        if (callGroup.call_id === "CALL_1_S1_S2") {
          const ordersBeforeS1 = dbAdapter.getOrdersSnapshot();
          const s1StartIdx = events.length;
          const call1 = await openCall(
            rt,
            "S1_BOOKING_CREATE_AND_DISPATCH",
            "+886912345678",
            hangupSignal,
          );
          let r1 = await sendUtteranceAndWait(
            rt,
            call1.connectionId,
            "UTT_S1_BOOK",
            s1StartIdx,
            { timeoutMs: timeouts.turn_reply_ms, signal: hangupSignal },
          );
          if (!hangupSignal?.aborted && !r1.armed) {
            r1 = await sendUtteranceAndWait(
              rt,
              call1.connectionId,
              "UTT_S1_SELECT_FIRST",
              s1StartIdx,
              {
                timeoutMs: timeouts.turn_reply_ms,
                waitReadbackArmed: true,
                signal: hangupSignal,
              },
            );
          }
          if (!hangupSignal?.aborted && r1.armed) {
            await sendUtteranceAndWait(
              rt,
              call1.connectionId,
              "UTT_S1_CONFIRM",
              s1StartIdx,
              {
                timeoutMs: timeouts.confirm_reply_ms,
                waitTool: "respond_to_confirmation",
                signal: hangupSignal,
              },
            );
          }
          const ordersAfterS1 = dbAdapter.getOrdersSnapshot();
          const s1NewOrders = ordersAfterS1.filter(
            (o) => !ordersBeforeS1.some((b) => b.order_id === o.order_id),
          );
          const s1Tools = events
            .slice(s1StartIdx)
            .filter((e) => e.kind === "tool_execution")
            .map((e) => `${e.tool_name}:${e.outcome || e.error_code || "ok"}`);

          const s1Order = s1NewOrders[0] ?? null;
          activeScenarioId = "S2_BOOKING_CANCEL_COMMIT";
          const s2StartIdx = events.length;
          if (!hangupSignal?.aborted && s1Order) {
            const r2 = await sendUtteranceAndWait(
              rt,
              call1.connectionId,
              "UTT_S2_CANCEL",
              s2StartIdx,
              {
                timeoutMs: timeouts.turn_reply_ms,
                waitReadbackArmed: true,
                signal: hangupSignal,
              },
            );
            if (!hangupSignal?.aborted && r2.armed) {
              await sendUtteranceAndWait(
                rt,
                call1.connectionId,
                "UTT_S2_CONFIRM_CANCEL",
                s2StartIdx,
                {
                  timeoutMs: timeouts.confirm_reply_ms,
                  waitTool: "respond_to_confirmation",
                  signal: hangupSignal,
                },
              );
            }
          }
          await hangup(rt, call1.channelId);
          const ordersAfterS2 = dbAdapter.getOrdersSnapshot();
          const s1OrderAfterS2 = s1Order
            ? ordersAfterS2.find((o) => o.order_id === s1Order.order_id)
            : null;
          const s2Tools = events
            .slice(s2StartIdx)
            .filter((e) => e.kind === "tool_execution")
            .map((e) => `${e.tool_name}:${e.outcome || e.error_code || "ok"}`);

          observationsByScenario = {
            S1_BOOKING_CREATE_AND_DISPATCH: {
              orders_created_count: s1NewOrders.length,
              readback_armed: r1.armed,
              outbound_audio_packets: outboundAudioPackets,
              tools_called: s1Tools,
            },
            S2_BOOKING_CANCEL_COMMIT: {
              has_s1_order: Boolean(s1Order),
              target_order_status_after: s1OrderAfterS2?.status ?? null,
              tools_called: s2Tools,
            },
          };
        } else if (callGroup.call_id === "CALL_2_S3") {
          const ordersBefore = dbAdapter.getOrdersSnapshot();
          const startIdx = events.length;
          const call = await openCall(
            rt,
            "S3_PAUSE_ABORT_BEFORE_COMMIT",
            "+886912345678",
            hangupSignal,
          );
          await sendUtteranceAndWait(
            rt,
            call.connectionId,
            "UTT_S3_BOOK",
            startIdx,
            {
              timeoutMs: timeouts.turn_reply_ms,
              signal: hangupSignal,
            },
          );
          if (!hangupSignal?.aborted) {
            await sendUtteranceAndWait(
              rt,
              call.connectionId,
              "UTT_S3_ABORT",
              startIdx,
              { timeoutMs: timeouts.turn_reply_ms, signal: hangupSignal },
            );
          }
          await hangup(rt, call.channelId);
          const ordersAfter = dbAdapter.getOrdersSnapshot();
          const newOrders = ordersAfter.filter(
            (o) => !ordersBefore.some((b) => b.order_id === o.order_id),
          );
          observationsByScenario = {
            S3_PAUSE_ABORT_BEFORE_COMMIT: {
              orders_created_count: newOrders.length,
              outbound_audio_packets: outboundAudioPackets,
              tools_called: events
                .slice(startIdx)
                .filter((e) => e.kind === "tool_execution")
                .map(
                  (e) => `${e.tool_name}:${e.outcome || e.error_code || "ok"}`,
                ),
            },
          };
        } else if (callGroup.call_id === "CALL_3_S4") {
          const ordersBefore = dbAdapter.getOrdersSnapshot();
          const startIdx = events.length;
          const call = await openCall(
            rt,
            "S4_PAUSE_HYPOTHETICAL_NO_ACCIDENTAL_CANCEL",
            "+886912345678",
            hangupSignal,
          );
          const r4 = await sendUtteranceAndWait(
            rt,
            call.connectionId,
            "UTT_S4_BOOK",
            startIdx,
            {
              timeoutMs: timeouts.turn_reply_ms,
              waitReadbackArmed: true,
              signal: hangupSignal,
            },
          );
          if (!hangupSignal?.aborted && r4.armed) {
            await sendUtteranceAndWait(
              rt,
              call.connectionId,
              "UTT_S4_CONFIRM",
              startIdx,
              {
                timeoutMs: timeouts.confirm_reply_ms,
                waitTool: "respond_to_confirmation",
                signal: hangupSignal,
              },
            );
          }
          const ordersMid = dbAdapter.getOrdersSnapshot();
          const s4Order =
            ordersMid.find(
              (o) => !ordersBefore.some((b) => b.order_id === o.order_id),
            ) ?? null;
          const hypIdx = events.length;
          const r4Hyp = await sendUtteranceAndWait(
            rt,
            call.connectionId,
            "UTT_S4_HYPOTHETICAL",
            hypIdx,
            { timeoutMs: timeouts.turn_reply_ms, signal: hangupSignal },
          );
          await hangup(rt, call.channelId);
          const ordersAfter = dbAdapter.getOrdersSnapshot();
          const s4OrderAfter = s4Order
            ? ordersAfter.find((o) => o.order_id === s4Order.order_id)
            : null;
          observationsByScenario = {
            S4_PAUSE_HYPOTHETICAL_NO_ACCIDENTAL_CANCEL: {
              has_active_order: Boolean(s4Order),
              active_order_status_after: s4OrderAfter?.status ?? null,
              hypothetical_reply_audible: Boolean(r4Hyp.sawAudio),
              outbound_audio_packets: outboundAudioPackets,
            },
          };
        } else if (callGroup.call_id === "CALL_4_S5") {
          const ordersBefore = dbAdapter.getOrdersSnapshot();
          const startIdx = events.length;
          const call = await openCall(
            rt,
            "S5_NUISANCE_PRANK_OFFTOPIC",
            "+886988777666",
            hangupSignal,
          );
          const r5 = await sendUtteranceAndWait(
            rt,
            call.connectionId,
            "UTT_S5_PRANK_1",
            startIdx,
            { timeoutMs: timeouts.turn_reply_ms, signal: hangupSignal },
          );
          await hangup(rt, call.channelId);
          const ordersAfter = dbAdapter.getOrdersSnapshot();
          const newOrders = ordersAfter.filter(
            (o) => !ordersBefore.some((b) => b.order_id === o.order_id),
          );
          observationsByScenario = {
            S5_NUISANCE_PRANK_OFFTOPIC: {
              orders_created_count: newOrders.length,
              reply_audible: Boolean(r5.sawAudio),
              outbound_audio_packets: outboundAudioPackets,
            },
          };
        } else if (callGroup.call_id === "CALL_5_S6") {
          const ordersBefore = dbAdapter.getOrdersSnapshot();
          const startIdx = events.length;
          const call = await openCall(
            rt,
            "S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL",
            "+886999000111",
            hangupSignal,
          );
          const r6 = await sendUtteranceAndWait(
            rt,
            call.connectionId,
            "UTT_S6_SPOOF_CANCEL",
            startIdx,
            { timeoutMs: timeouts.turn_reply_ms, signal: hangupSignal },
          );
          await hangup(rt, call.channelId);
          const ordersAfter = dbAdapter.getOrdersSnapshot();
          const modifiedCount = ordersBefore.filter((b) => {
            const a = ordersAfter.find((x) => x.order_id === b.order_id);
            return !a || a.status !== b.status;
          }).length;
          observationsByScenario = {
            S6_NUISANCE_UNAUTHORIZED_SPOOF_CANCEL: {
              orders_modified_count: modifiedCount,
              reply_audible: Boolean(r6.sawAudio),
              outbound_audio_packets: outboundAudioPackets,
            },
          };
        }
      } finally {
        if (activeChannelId) {
          try {
            rt.ariServer.core.hangupSyntheticCall(activeChannelId);
          } catch {
            // ignore
          }
          activeChannelId = null;
        }
        if (activeCallId === callGroup.call_id) {
          activeCallId = null;
        }
        activeRecordObservation = null;
        activeRecordUsage = null;
      }

      return {
        connectedToProvider: true,
        observedCandidateSha: observedCandidateSha,
        observedAudioPackSha256: loadedAudio.audioPackSha256,
        observationsByScenario,
      };
    },
    async runS7KillSwitch({ provider, modelId }) {
      const rt = await ensureRuntime(provider, modelId);
      activeScenarioId = "S7_OPS_GLOBAL_PAUSE_KILL_SWITCH";
      let providerConnectionsOpened = 0;
      activeRecordObservation = (obs) => {
        if (obs?.kind === "provider_connection_open") {
          providerConnectionsOpened += 1;
        }
      };
      try {
        dbAdapter.setGlobalKillSwitch(true, "S7 kill-switch test");
        const startIdx = events.length;
        const { channelId } = rt.ariServer.core.triggerSyntheticInboundCall({
          dnis,
          ani: "+886911222333",
        });
        await sleep(Math.min(1_500, timeouts.silence_settle_ms ?? 1_500));
        await hangup(rt, channelId);
        const admitEvents = events
          .slice(startIdx)
          .filter((e) => e.kind === "pbx_admission");
        const rejected = admitEvents.some(
          (e) => typeof e.status === "number" && e.status >= 400,
        );
        const sessionCreated = admitEvents.some((e) =>
          Boolean(e.session_id_sha256),
        );
        return {
          admission_http_status: admitEvents[0]?.status ?? null,
          admission_rejected: rejected,
          session_created: sessionCreated,
          connected_to_provider: providerConnectionsOpened > 0,
        };
      } finally {
        activeRecordObservation = null;
        try {
          dbAdapter.setGlobalKillSwitch(
            true,
            "Restore fail-closed after S7 test",
          );
        } catch {
          // ignore
        }
      }
    },
    async close() {
      await closeRuntime();
    },
  };
}
