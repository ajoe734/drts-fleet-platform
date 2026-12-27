import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hostedC07Query, openC07Fixture } from "./c07-fixture.mjs";
import { createG08Fixture, hostedG08Query } from "./g08-fixture.mjs";
import {
  checkR05Readiness,
  createR05PendingFixture,
  hostedR05Database,
} from "./r05-pending-fixture.mjs";
import { createR06Fixture, hostedR06Query } from "./r06-fixture.mjs";
import { preparedUtterance } from "./prepared-case-caller.mjs";
import {
  PREPARED_CASE_IDS,
  readPreparedGrant,
} from "./prepared-case-requirements.mjs";
import {
  isPendingOperationAnswer,
  parseDispatchInputs,
} from "./offline-contract.mjs";
import {
  EXECUTION_ENVELOPE,
  formatSafeStructuredLog,
  hashOpaqueId,
  plannedProviderSessionDurationsForCase,
  plannedProviderSessionsForCase,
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
  ensureLeadingSilenceFrames,
  ensureTrailingSilenceFrames,
  isAudibleFrame,
  MIN_LEADING_SILENCE_FRAMES,
  MIN_TRAILING_SILENCE_FRAMES,
  synthesizeMultiTurnCaller,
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

/** This job's own identity, as apps/api accepts it. Null when there is none. */
async function fetchWorkloadIdentity(audience, fetchImpl) {
  const res = await fetchImpl(
    `${METADATA_ROOT}/instance/service-accounts/default/identity?audience=${encodeURIComponent(audience)}`,
    {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(3000),
    },
  );
  return (res.ok && (await res.text()).trim()) || null;
}

/**
 * Has the target API admit a call before it is placed, with the request the
 * worker will make for the same channel. The API keeps one session per
 * provider call, so the worker is given that session again. Resolves to null
 * when the API, at the version under test, does not admit the call.
 */
export async function admitCallAhead({
  apiBaseUrl,
  audience,
  expectedCandidateSha,
  account,
  channel,
  dnis,
  fetchImpl = fetch,
}) {
  const identity = audience
    ? await fetchWorkloadIdentity(audience, fetchImpl)
    : null;
  const res = await fetchImpl(
    `${apiBaseUrl.replace(/\/+$/, "")}/callcenter/voice/pbx/admissions`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(identity ? { Authorization: `Bearer ${identity}` } : {}),
      },
      body: JSON.stringify({
        providerAccountId: account,
        dnis,
        providerCallId: channel,
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  const { ok: sameVersion } = evaluateUpstreamShaMatch({
    expectedCandidateSha,
    observedHeaderSha: res.headers.get("x-drts-candidate-sha"),
  });
  if (!res.ok || !sameVersion) return null;
  const session = (await res.json())?.data?.sessionId;
  return typeof session === "string" ? { account, channel, session } : null;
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
        const token = await fetchWorkloadIdentity(audience, fetchImpl);
        if (token) {
          res = await fetchImpl(healthUrl, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(5000),
          });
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

const NON_COMMIT_DECISIONS = new Set(["reject", "correct", "unclear"]);
const NON_COMMIT_STATUSES = new Set(["rejected", "corrected", "unclear"]);
const R05_REACTIVE_EVENT_TYPES = Object.freeze([
  "readback_completed",
  "tool_observation",
  "provider_audible_frame",
  "provider_prompt_completed",
  "output_fenced",
  "output_not_fenced",
  "output_limit_reached",
  "terminal_receipt",
  "handoff_observed",
  "call_ended",
  "provider_disconnected",
]);
const R06_REACTIVE_EVENT_TYPES = Object.freeze([
  "readback_completed",
  "tool_observation",
  "provider_prompt_completed",
  "provider_disconnected",
  "session_reconnected",
  "snapshot_loaded",
  "proposal_revalidated",
  "handoff_observed",
  "call_ended",
]);

/**
 * Sends outbound synthetic caller frames on the ARI loopback media WebSocket,
 * stopping immediately when `signal` aborts (handoff, hangup, or timeout).
 * `onSent` runs as each frame is handed to the open socket, before anything
 * can react to it. Resolves to false unless every frame was.
 */
export async function sendAbortableAudioFrames(
  ariServer,
  connectionId,
  frames,
  intervalMs = 20,
  signal = null,
  onSent = () => {},
) {
  if (signal?.aborted) return false;
  const ws = ariServer?.core?.mediaSockets?.get(connectionId);
  if (!ws) {
    for (const frame of frames) {
      if (signal?.aborted) return false;
      await ariServer.sendSyntheticAudioFrames(
        connectionId,
        [frame],
        intervalMs,
      );
      onSent();
    }
    return true;
  }
  const waitInterval = () =>
    new Promise((resolve) => {
      if (signal?.aborted || intervalMs <= 0) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, intervalMs);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  for (const frame of frames) {
    if (signal?.aborted || ws.closed || ws.socket?.destroyed) return false;
    ws.sendBinary(frame);
    if (ws.closed) return false;
    onSent();
    await waitInterval();
  }
  return true;
}

const PART_BYTES = 160;
const BYTES_PER_MS = PART_BYTES / 20;
const partsOf = (chunk) =>
  Array.from({ length: Math.ceil(chunk.length / PART_BYTES) }, (_, i) =>
    chunk.subarray(i * PART_BYTES, (i + 1) * PART_BYTES),
  );
/** Which 20ms parts of a chunk of the worker's audio can be heard. */
export function audibleParts(chunk) {
  return partsOf(chunk).map(isAudibleFrame);
}
/**
 * Digests to recognise a sound by, without keeping it: one of every 20ms that
 * can be heard, from each sample on. So neither where a sound starts nor how
 * it was cut into chunks makes it another one.
 *
 * A 20ms that began in the chunk before counts too. Only that chunk's last
 * bytes are kept for this, less than 20ms, and only within one `stretch` of
 * the output. Give another one once the output was dropped or somebody else
 * began to speak, so that no digest mixes the two.
 */
export function createSoundRecogniser() {
  const lastByConnection = new Map();
  return ({ connectionId, stretch }, chunk) => {
    const last = lastByConnection.get(connectionId);
    const sound = Buffer.concat([
      last?.stretch === stretch ? last.tail : Buffer.alloc(0),
      chunk,
    ]);
    const tail = Buffer.from(sound.subarray(1 - PART_BYTES));
    lastByConnection.set(connectionId, { stretch, tail });
    const digests = [];
    for (let at = 0; at + PART_BYTES <= sound.length; at += 1) {
      const part = sound.subarray(at, at + PART_BYTES);
      if (isAudibleFrame(part)) {
        digests.push(createHash("sha256").update(part).digest("base64"));
      }
    }
    return digests;
  };
}

// The provider sessions that VA-R05 takes: its conversation, a reconnect, and
// one for each answer that its caller gives (budget-and-privacy.mjs).
const R05_PROVIDER_SESSIONS =
  2 +
  Object.keys(SYNTHETIC_UTTERANCES["VA-R05"].turns).filter((turn) =>
    turn.startsWith("confirm"),
  ).length;

/**
 * Null when the reservation covers VA-R05's call; otherwise what is missing.
 *
 * Besides the provider sessions, only the characters of the caller's own voice
 * are reserved. The worker reads four confirmations aloud. With
 * `native_duplex` each takes another provider session. With `auto`, or with a
 * speech service outside this Job, all their text is paid for. A synthesiser
 * inside this Job uses nothing but its compute time, which is reserved.
 * `tts_only` keeps the worker from falling back to the provider.
 */
export function r05ReservationGap(env, plannedSessions) {
  if (plannedSessions < R05_PROVIDER_SESSIONS) {
    return "provider_sessions_not_reserved";
  }
  const mode = env.VOICE_CONFIRMATION_READBACK_MODE?.trim().toLowerCase();
  const url = URL.parse(env.VOICE_CONFIRMATION_TTS_URL?.trim() ?? "");
  return mode === "tts_only" && url?.hostname === "127.0.0.1"
    ? null
    : "confirmation_readback_not_reserved";
}

/**
 * What keeps the worker from reading a confirmation aloud, or null. Asking
 * costs nothing.
 *
 * A worker that cannot do it answers /health all the same. /ready tells what
 * its own configuration lets it do (computeVoiceRuntimeReadiness in its
 * server.ts), but not whether it can use the speech service in this Job. So
 * that gets the worker's own kind of request, without a key and without a text
 * to speak. `fetch` refuses the same URLs here as there, and trusts the same
 * certificates. Any answer will do, but one that is the same whatever the
 * worker asks for: there is nothing at this path, nothing works there now, or
 * it is elsewhere, where nobody has reserved anything.
 */
async function findReadbackObstacle(workerPort, env) {
  const signal = AbortSignal.timeout(2_000);
  const ready = await fetch(`http://127.0.0.1:${workerPort}/ready`, {
    signal,
  }).catch(() => null);
  if (ready?.status !== 200) {
    const reason = (await ready?.json().catch(() => null))?.reason;
    return typeof reason === "string" && /^[a-z_]{1,64}$/.test(reason)
      ? reason
      : "worker_not_ready";
  }
  const speech = await fetch(env.VOICE_CONFIRMATION_TTS_URL, {
    method: "POST",
    redirect: "manual",
    signal,
  }).catch(() => null);
  await speech?.body?.cancel();
  const elsewhere = speech?.status >= 300 && speech.status < 400;
  const useless = [404, 405, 502, 503, 504].includes(speech?.status);
  return !speech || elsewhere || useless
    ? "confirmation_speech_service_unreachable"
    : null;
}

/**
 * Keeps a call within its reserved provider sessions. The worker opens them on
 * its own: for the conversation, whenever it judges what the caller said as an
 * answer, and a quarter of a second after the conversation lost its own.
 *
 * `count` returns what is known of them (providerConnections in
 * live-observation-bridge.mjs).
 */
export function createSessionLimit({ reserved, count }) {
  return {
    /** The call has to end now, or one more than reserved will be opened. */
    isReached() {
      const { opened, lost } = count();
      return opened > reserved || (opened === reserved && lost);
    },
    /** Why the caller must not say another turn, or null. */
    refuseTurn({ first }) {
      const { opened } = count();
      if (opened >= reserved) return "provider_sessions_used_up";
      // The first turn may be out before the conversation has connected. It
      // answers nothing.
      return opened === 0 && !first ? "provider_sessions_not_observed" : null;
    },
    /**
     * What the call took, once it has ended. The worker may have been opening
     * one just then, so this waits until it has closed them all. Where it was
     * about to connect again, it gets the time to do so.
     */
    async settle({ timeoutMs = 2_000, reconnectMs = 1_000 } = {}) {
      const endedAt = Date.now();
      for (;;) {
        const taken = count();
        const passed = Date.now() - endedAt;
        const pending = taken.endedWhileLost && passed < reconnectMs;
        if ((!taken.open && !pending) || passed >= timeoutMs) return taken;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  };
}

/**
 * Distinguishes authoritative confirmation readbacks from spoken provider
 * prompts so VA-R06 never barges into a readback on its first audible frame
 * and waits for provider prompts to finish playout plus a quiet settle window.
 * Conversation disconnects and reconnects are read strictly from the bridge,
 * so Gemini confirmation-judgment side-connection closes never fire false
 * `provider_disconnected` signals. VA-R05's caller uses it too, with its own
 * `caseId`.
 *
 * Once `bindMedia` was called, only that media connection and its voice
 * session count. Whatever another session plays, flushes or asks the API at
 * the same time neither prompts the caller nor stands for this call's output.
 *
 * `playback` tells what a media connection plays right now and what waits
 * behind it (getPlayback in ari-loopback-leg.mjs). Only that can tell what the
 * caller hears. When a chunk arrived does not.
 *
 * `maxOutputMs` is how much of the provider's voice was reserved for the call.
 * Whatever the worker plays counts, dropped or not, except the API's own text
 * of a confirmation.
 */
export function createVaR06SignalRouter({
  bridge,
  caseId = "VA-R06",
  playback = () => ({ playing: null, queued: [] }),
  maxOutputMs = Infinity,
  signals = new EventTarget(),
  promptQuietMs = 600,
  now = () => Date.now(),
} = {}) {
  let channelId = null;
  // Undefined until bindMedia is called; null while the call has no media.
  let media;
  let providerOutputMs = 0;
  let readbackActive = false;
  let reprepareStarted = false;
  let inFlightTools = 0;
  let playoutEndMs = 0;
  let lastAudibleEndMs = 0;
  let heardAudiblePrompt = false;
  let responseDoneSeen = false;
  let promptTimer = null;
  let disconnectedNotified = false;
  let reconnectedNotified = false;
  let snapshotNotified = false;
  let revalidatedNotified = false;
  let fencedNotified = false;
  let notFencedNotified = false;
  let terminalNotified = false;

  const emit = (type, detail) => {
    signals.dispatchEvent(new CustomEvent(type, { detail }));
  };

  const isOtherConnection = (connectionId) =>
    media !== undefined && connectionId !== media?.connectionId;
  const isOtherSession = ({ session_sha256 }) =>
    media !== undefined &&
    session_sha256 !== undefined &&
    session_sha256 !== media?.session_sha256;

  /** Which 20ms parts are left of what is being played, this moment's first. */
  const partsLeft = ({ playing }) => {
    if (!playing) return [];
    const played = Math.max(0, now() - playing.startedAtMs) * BYTES_PER_MS;
    return played < playing.frame.length
      ? audibleParts(playing.frame).slice(Math.floor(played / PART_BYTES))
      : [];
  };
  const isOutputPlaying = () =>
    partsLeft(playback(media?.connectionId))[0] === true;
  const hasOutputLeft = () => {
    const output = playback(media?.connectionId);
    return (
      partsLeft(output).includes(true) ||
      output.queued.some((frame) => audibleParts(frame).includes(true))
    );
  };

  const cancelPromptTimer = () => {
    if (promptTimer !== null) {
      clearTimeout(promptTimer);
      promptTimer = null;
    }
  };

  const resetPromptSpeech = () => {
    cancelPromptTimer();
    playoutEndMs = 0;
    lastAudibleEndMs = 0;
    heardAudiblePrompt = false;
    responseDoneSeen = false;
  };

  const canCompletePrompt = () =>
    heardAudiblePrompt &&
    !readbackActive &&
    !reprepareStarted &&
    inFlightTools === 0;

  const schedulePromptCompleted = () => {
    cancelPromptTimer();
    if (!canCompletePrompt()) return;
    const remainingPlayoutMs = Math.max(0, lastAudibleEndMs - now());
    const quietDelayMs = responseDoneSeen
      ? Math.min(promptQuietMs, 100)
      : promptQuietMs;
    promptTimer = setTimeout(() => {
      promptTimer = null;
      if (!canCompletePrompt()) return;
      resetPromptSpeech();
      emit("provider_prompt_completed");
    }, remainingPlayoutMs + quietDelayMs);
  };

  const handleApiFailure = (obs) => {
    if (obs?.case_id !== caseId) return;
    if (obs.failed_kind === "tool_execution") {
      inFlightTools = Math.max(0, inFlightTools - 1);
      if (obs.tool_name === "present_confirmation") {
        readbackActive = false;
      } else if (obs.tool_name === "prepare_booking") {
        reprepareStarted = false;
      }
      if (canCompletePrompt()) {
        schedulePromptCompleted();
      }
    }
  };

  return {
    signals,
    setChannelId(id) {
      channelId = typeof id === "string" && id.length > 0 ? id : null;
    },
    /** Null while the call waits for its media connection. */
    bindMedia(connected) {
      media = connected && {
        connectionId: connected.connectionId,
        session_sha256: hashOpaqueId(connected.sessionId),
      };
    },
    /**
     * The caller hears this call's output right now. Output that is queued, or
     * a pause in it, is not heard.
     */
    isOutputPlaying,
    /** Some of it can be heard now, or could be later. A flush drops that. */
    hasOutputLeft,
    /**
     * Listens until the output can be heard. Gives up once none has been
     * queued for as long as it takes to end a prompt, and none is now: this
     * process may have stood still since it looked last.
     */
    async waitForOutput() {
      let queuedAt = now();
      while (!isOutputPlaying()) {
        if (hasOutputLeft()) queuedAt = now();
        else if (now() - queuedAt >= promptQuietMs) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    isOutputFenced: () => bridge?.hasOutputFenced?.(caseId) === true,
    dispose() {
      cancelPromptTimer();
      readbackActive = false;
      reprepareStarted = false;
      inFlightTools = 0;
      resetPromptSpeech();
    },
    onApiFailure: handleApiFailure,
    onApiRequest(reqMeta) {
      if (reqMeta?.case_id !== caseId || reqMeta.kind !== "tool_execution") {
        return;
      }
      if (isOtherSession(reqMeta)) return;
      inFlightTools += 1;
      cancelPromptTimer();
      if (reqMeta.tool_name === "present_confirmation") {
        readbackActive = true;
        resetPromptSpeech();
      } else if (
        disconnectedNotified &&
        reqMeta.tool_name === "prepare_booking"
      ) {
        reprepareStarted = true;
        resetPromptSpeech();
      }
    },
    onApiObservation(obs) {
      if (obs?.case_id !== caseId) return;
      if (obs.kind === "upstream_failure") {
        handleApiFailure(obs);
        return;
      }
      if (isOtherSession(obs)) return;
      const is2xx =
        typeof obs.status_code === "number" &&
        obs.status_code >= 200 &&
        obs.status_code < 300;
      if (obs.kind === "tool_execution") {
        inFlightTools = Math.max(0, inFlightTools - 1);
        if (obs.tool_name === "present_confirmation") {
          if (is2xx && obs.outcome === "ok" && !obs.error_code) {
            readbackActive = true;
            resetPromptSpeech();
          } else {
            readbackActive = false;
          }
        } else if (
          obs.tool_name === "prepare_booking" &&
          is2xx &&
          obs.outcome === "ok" &&
          !obs.error_code &&
          disconnectedNotified &&
          typeof obs.generation === "number" &&
          obs.generation >= 2
        ) {
          reprepareStarted = true;
          resetPromptSpeech();
        }
        emit("tool_observation", obs);
        if (obs.tool_name === "request_handoff") {
          readbackActive = false;
          resetPromptSpeech();
          emit("handoff_observed", obs);
        } else if (canCompletePrompt()) {
          schedulePromptCompleted();
        }
      } else if (obs.kind === "confirmation_readback") {
        readbackActive = false;
        resetPromptSpeech();
        if (is2xx && obs.readback_armed === true) {
          reprepareStarted = false;
          emit("readback_completed", {
            confirmation_id_sha256: obs.confirmation_id_sha256,
          });
        }
      } else if (obs.kind === "handoff" && is2xx) {
        readbackActive = false;
        resetPromptSpeech();
        emit("handoff_observed", obs);
      }
      if (!snapshotNotified && bridge?.hasSnapshotLoaded(caseId)) {
        snapshotNotified = true;
        emit("snapshot_loaded");
      }
      if (!revalidatedNotified && bridge?.hasProposalRevalidated(caseId)) {
        revalidatedNotified = true;
        emit("proposal_revalidated");
      }
      if (!terminalNotified && bridge?.hasTerminalReceipt?.(caseId)) {
        terminalNotified = true;
        emit("terminal_receipt");
      }
    },
    onAriObservation(ariObs) {
      if (!ariObs || typeof ariObs !== "object") return;
      if (
        ariObs.kind === "external_media_flush" &&
        !isOtherConnection(ariObs.connection_id)
      ) {
        // Real NativeVoiceCallRoute sends FLUSH_MEDIA at the start of every
        // readback; do NOT clear readbackActive here or readback suppression
        // would be disabled while the confirmation is being read aloud.
        resetPromptSpeech();
        if (!fencedNotified && bridge?.hasOutputFenced?.(caseId)) {
          fencedNotified = true;
          emit("output_fenced");
        }
      }
      if (
        channelId &&
        (ariObs.kind === "carrier_stasis_end" ||
          ariObs.kind === "ari_channel_hungup") &&
        ariObs.channel_id === channelId
      ) {
        readbackActive = false;
        resetPromptSpeech();
        emit("call_ended");
      }
    },
    onAriOutboundAudio(payload) {
      if (isOtherConnection(payload?.connectionId)) return;
      const bytes =
        typeof payload?.bytes === "number" && payload.bytes > 0
          ? payload.bytes
          : 160;
      const currentMs = now();
      const audible = typeof payload?.rms === "number" && payload.rms >= 0.01;
      if (!bridge?.isReadbackPlaying?.(caseId)) {
        providerOutputMs += bytes / 8;
        if (providerOutputMs >= maxOutputMs) emit("output_limit_reached");
      }
      if (!notFencedNotified && bridge?.hasOutputNotFenced?.(caseId)) {
        notFencedNotified = true;
        emit("output_not_fenced");
      }
      if (readbackActive) return;
      playoutEndMs = Math.max(currentMs, playoutEndMs) + bytes / 8;
      if (audible) {
        heardAudiblePrompt = true;
        lastAudibleEndMs = playoutEndMs;
        responseDoneSeen = false;
        emit("provider_audible_frame");
        schedulePromptCompleted();
      }
    },
    onProviderWireObservation(event) {
      if (!disconnectedNotified && bridge?.hasProviderDisconnected(caseId)) {
        disconnectedNotified = true;
        readbackActive = false;
        reprepareStarted = false;
        inFlightTools = 0;
        resetPromptSpeech();
        emit("provider_disconnected");
      }
      if (!reconnectedNotified && bridge?.hasSessionReconnected(caseId)) {
        reconnectedNotified = true;
        emit("session_reconnected");
      }
      if (event?.event_type === "response_done" && canCompletePrompt()) {
        responseDoneSeen = true;
        schedulePromptCompleted();
      }
    },
  };
}

/** Events after which the caller says nothing more, and the status they give. */
const STOPPING_EVENTS = Object.freeze({
  handoff_observed: "handoff_stopped",
  call_ended: "call_ended",
  output_not_fenced: "output_not_fenced",
  output_limit_reached: "output_limit_reached",
});

/**
 * What an event-driven synthetic caller needs, whatever its script: it speaks
 * a prepared turn, waits for a product event, and remembers events that arrive
 * while it is still speaking. It stops at once on handoff, hangup, timeout,
 * a missing turn or an exhausted audio budget, and never speaks after that.
 */
function createReactiveCallerLeg({
  turns,
  sendFrames,
  signals,
  eventTypes,
  caseTimeoutMs,
  refuseTurn = () => null,
  maxCallerFrames = EXECUTION_ENVELOPE.perCaseSyntheticCallerAudioMaxSeconds *
    50,
  minLeadingSilenceFrames = MIN_LEADING_SILENCE_FRAMES,
  minTrailingSilenceFrames = MIN_TRAILING_SILENCE_FRAMES,
  onEvent = () => {},
  onStop = () => {},
}) {
  const sentTurns = [];
  let framesSent = 0;
  let stopped = null;
  const abortController = new AbortController();
  const eventLog = [];
  let eventSeq = 0;
  let activeWaiter = null;

  const stop = (status) => {
    if (stopped) return;
    stopped = status;
    clearTimeout(caseTimer);
    onStop();
    abortController.abort();
    const waiter = activeWaiter;
    activeWaiter = null;
    waiter?.resolve(null);
  };
  const caseTimer = setTimeout(() => stop("timeout"), caseTimeoutMs);

  const listeners = new Map();
  for (const type of eventTypes) {
    const listener = (event) => {
      if (Object.hasOwn(STOPPING_EVENTS, type)) {
        stop(STOPPING_EVENTS[type]);
        return;
      }
      if (stopped) return;
      onEvent(type);
      const entry = {
        seq: ++eventSeq,
        type,
        detail: event?.detail,
        event,
      };
      eventLog.push(entry);
      if (
        activeWaiter &&
        entry.seq > activeWaiter.fromSeq &&
        activeWaiter.types.includes(type) &&
        activeWaiter.predicate(entry.event)
      ) {
        const waiter = activeWaiter;
        activeWaiter = null;
        waiter.resolve(entry);
      }
    };
    listeners.set(type, listener);
    signals.addEventListener(type, listener);
  }

  const waitFor = (
    awaitedTypes,
    predicate = () => true,
    { fromSeq = 0 } = {},
  ) =>
    new Promise((resolve) => {
      if (stopped) {
        resolve(null);
        return;
      }
      const types = Array.isArray(awaitedTypes) ? awaitedTypes : [awaitedTypes];
      for (const entry of eventLog) {
        if (
          entry.seq > fromSeq &&
          types.includes(entry.type) &&
          predicate(entry.event)
        ) {
          resolve(entry);
          return;
        }
      }
      activeWaiter = { types, predicate, fromSeq, resolve };
    });

  /**
   * `untilHeard` holds back the turn's first audible frame. The other two
   * callbacks run as its first and its last audible frame go out.
   */
  const sendTurn = async (
    key,
    {
      untilHeard = async () => {},
      onFirstAudible = () => {},
      onLastAudible = () => {},
    } = {},
  ) => {
    if (stopped || abortController.signal.aborted) return false;
    const refusal = refuseTurn({ first: sentTurns.length === 0 });
    if (refusal) {
      stop(refusal);
      return false;
    }
    const turn = turns?.[key];
    if (!turn || !Array.isArray(turn.frames) || turn.frames.length === 0) {
      stop("fixture_unavailable");
      return false;
    }
    const paddedFrames = ensureTrailingSilenceFrames(
      ensureLeadingSilenceFrames(turn.frames, minLeadingSilenceFrames),
      minTrailingSilenceFrames,
    );
    if (framesSent + paddedFrames.length > maxCallerFrames) {
      stop("audio_budget_exceeded");
      return false;
    }
    const audible = paddedFrames.map(isAudibleFrame);
    const firstAudible = audible.indexOf(true);
    const lastAudible = audible.lastIndexOf(true);
    sentTurns.push(key);
    for (let i = 0; i < paddedFrames.length; i += 1) {
      if (i === firstAudible) await unlessStopped(untilHeard());
      if (stopped || abortController.signal.aborted) return false;
      framesSent += 1;
      const sent = await sendFrames([paddedFrames[i]], {
        signal: abortController.signal,
        turnKey: key,
        frameIndex: i,
        frameCount: paddedFrames.length,
        onSent: () => {
          if (i === firstAudible) onFirstAudible();
          if (i === lastAudible) onLastAudible();
        },
      });
      if (sent === false) stop("caller_audio_not_sent");
      if (stopped || abortController.signal.aborted) return false;
    }
    return !stopped;
  };

  const result = () => ({
    status: stopped,
    sent_turns: sentTurns,
    frames_sent: framesSent,
  });

  const requestAndAwaitReadback = async (turnKey) => {
    let seq = eventSeq;
    if (!(await sendTurn(turnKey))) return false;
    const first = await waitFor(
      ["readback_completed", "provider_prompt_completed"],
      undefined,
      { fromSeq: seq },
    );
    if (!first) return false;
    if (first.type === "readback_completed") return true;
    // System asked a clarifying question before preparing readback: send one
    // fixed reply if available, and fail closed immediately if it asks again.
    if (
      !Array.isArray(turns?.clarifyLocation?.frames) ||
      turns.clarifyLocation.frames.length === 0
    ) {
      stop("unexpected_followup_prompt");
      return false;
    }
    seq = eventSeq;
    if (!(await sendTurn("clarifyLocation"))) return false;
    const afterClarify = await waitFor(
      ["readback_completed", "provider_prompt_completed"],
      undefined,
      { fromSeq: seq },
    );
    if (!afterClarify) return false;
    if (afterClarify.type === "readback_completed") return true;
    stop("unexpected_followup_prompt");
    return false;
  };

  /** Null as soon as the caller stops, however long the work still takes. */
  const unlessStopped = (work) =>
    new Promise((resolve) => {
      const { signal } = abortController;
      const give = () => resolve(null);
      if (signal.aborted) give();
      signal.addEventListener("abort", give, { once: true });
      work.then(resolve, give);
    });

  return {
    stop,
    waitFor,
    sendTurn,
    requestAndAwaitReadback,
    unlessStopped,
    result,
    /** Position of the newest event, to wait only for later ones. */
    now: () => eventSeq,
    close() {
      clearTimeout(caseTimer);
      activeWaiter = null;
      for (const [type, listener] of listeners.entries()) {
        signals.removeEventListener(type, listener);
      }
    },
  };
}

/** The API accepted the caller's confirmation and names its receipt. */
function isCommittedAnswer(event) {
  const obs = event?.detail;
  return (
    obs?.kind === "tool_execution" &&
    obs.tool_name === "respond_to_confirmation" &&
    obs.status_code >= 200 &&
    obs.status_code < 300 &&
    obs.outcome === "ok" &&
    !obs.error_code &&
    obs.has_receipt === true &&
    !NON_COMMIT_DECISIONS.has(obs.confirmation_decision) &&
    !NON_COMMIT_STATUSES.has(obs.decision_status)
  );
}

/**
 * Event-driven reactive caller for VA-R06. Sends each scripted turn strictly
 * in response to observed product events (readback armed, commit receipt,
 * finished provider prompt, disconnect, reconnect, snapshot restore,
 * re-prepared readback), replies once to a pre-readback clarification prompt
 * (stopping immediately on a repeated prompt), guarantees leading and trailing
 * silence on every turn, buffers events that arrive while audio frames are
 * still being sent, enforces VA-R06's 120s pre- and post-disconnect
 * conversation session timeouts (240s combined cap across 2 conversation
 * sessions), never calls reconnect or injects snapshots, and stops sending
 * immediately on handoff, hangup, timeout, unexpected follow-up prompt, or
 * unstaged expiry.
 */
export async function runVaR06ReactiveCaller({
  r06Fixture,
  preDisconnectTimeoutMs = EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds *
    1_000,
  postDisconnectTimeoutMs = EXECUTION_ENVELOPE.vaR06ConversationSessionMaxSeconds *
    1_000,
  caseTimeoutMs = preDisconnectTimeoutMs + postDisconnectTimeoutMs,
  ...caller
}) {
  let preDisconnectTimer = null;
  let postDisconnectTimer = null;
  const clearDisconnectTimers = () => {
    clearTimeout(preDisconnectTimer);
    clearTimeout(postDisconnectTimer);
  };
  const leg = createReactiveCallerLeg({
    ...caller,
    caseTimeoutMs,
    eventTypes: R06_REACTIVE_EVENT_TYPES,
    onStop: clearDisconnectTimers,
    onEvent(type) {
      if (type !== "provider_disconnected") return;
      clearTimeout(preDisconnectTimer);
      postDisconnectTimer ??= setTimeout(
        () => leg.stop("timeout"),
        postDisconnectTimeoutMs,
      );
    },
  });
  const { stop, waitFor, sendTurn, requestAndAwaitReadback, result } = leg;
  preDisconnectTimer = setTimeout(
    () => stop("timeout"),
    preDisconnectTimeoutMs,
  );

  try {
    // 1. Request Job 1 and wait for its readback to arm (allowing one clarification).
    if (!(await requestAndAwaitReadback("requestFirst"))) return result();

    // 2. Confirm Job 1, wait for commit receipt, then wait for the system's
    // spoken result prompt to finish (never firing before the commit).
    const s2 = leg.now();
    if (!(await sendTurn("confirmFirst"))) return result();
    const committed = await waitFor("tool_observation", isCommittedAnswer, {
      fromSeq: s2,
    });
    if (!committed) return result();
    if (
      !(await waitFor("provider_prompt_completed", undefined, {
        fromSeq: committed.seq,
      }))
    ) {
      return result();
    }

    // 3. Request Job 2 and wait for its readback to arm with staged expiry
    // (allowing one clarification).
    if (!(await requestAndAwaitReadback("requestSecond"))) return result();
    if (r06Fixture?.isExpiredStaged() !== true) {
      stop("fixture_unavailable");
      return result();
    }

    // 4. Answer the expired Job 2 proposal; wait for controlled disconnect.
    const s4 = leg.now();
    if (!(await sendTurn("confirmSecondExpired"))) return result();
    const disc = await waitFor("provider_disconnected", undefined, {
      fromSeq: s4,
    });
    if (!disc) return result();

    // 5. Wait for the product itself to reconnect AND restore snapshot
    // (regardless of arrival order).
    const rec = await waitFor("session_reconnected", undefined, {
      fromSeq: disc.seq,
    });
    if (!rec) return result();
    const snap = await waitFor("snapshot_loaded", undefined, {
      fromSeq: disc.seq,
    });
    if (!snap) return result();
    const afterRecoverySeq = Math.max(rec.seq, snap.seq);

    // 6. Wait for re-prepared Job 2 readback, asking to resume only if the
    // model finishes a spoken prompt before re-preparing.
    const next = await waitFor(
      ["readback_completed", "provider_prompt_completed"],
      undefined,
      { fromSeq: afterRecoverySeq },
    );
    if (!next) return result();
    if (next.type === "provider_prompt_completed") {
      const s5 = leg.now();
      if (!(await sendTurn("resumeAfterReconnect"))) return result();
      if (!(await waitFor("readback_completed", undefined, { fromSeq: s5 }))) {
        return result();
      }
    }

    // 7. Confirm the re-prepared Job 2 proposal and wait for revalidation.
    const s6 = leg.now();
    if (!(await sendTurn("confirmSecondRevalidated"))) return result();
    if (!(await waitFor("proposal_revalidated", undefined, { fromSeq: s6 }))) {
      return result();
    }
    return { ...result(), status: "completed" };
  } finally {
    clearDisconnectTimers();
    leg.close();
  }
}

/**
 * Event-driven caller for VA-R05: books a trip, asks for a change the assigned
 * vehicle cannot take, confirms the cancellation, and confirms the replacement
 * while the fixture makes the database fail once. When the product says that
 * the result is still open, the caller interrupts it, checks what the database
 * holds after the output was dropped, and answers the same proposal again.
 *
 * The caller waits until the product can be heard, and speaks up then. The
 * interruption is the first audible frame that really went out, and only if
 * `output` (the signal router) says that the product is heard at that moment.
 * What is left of that output has to be dropped before the caller's last word
 * is out, and nothing may be heard until the provider begins an answer after
 * that word.
 *
 * `caseTimeoutMs` is the conversation time reserved for the case, so the call
 * never costs more than that, whatever is still missing. The router does the
 * same for the reserved time of the provider's voice, and `refuseTurn` for the
 * reserved provider sessions. After a reconnect the case cannot pass any more
 * (live-observation-bridge.mjs), so the call ends as soon as it loses the
 * provider.
 */
export async function runVaR05ReactiveCaller({
  r05Fixture,
  output,
  onBargeIn,
  onBargeInOver,
  onOutputNotFenced,
  onPersistedOperation,
  ...caller
}) {
  const leg = createReactiveCallerLeg({
    ...caller,
    eventTypes: R05_REACTIVE_EVENT_TYPES,
    onEvent(type) {
      if (type === "provider_disconnected") leg.stop(type);
    },
  });
  const {
    stop,
    waitFor,
    sendTurn,
    requestAndAwaitReadback,
    unlessStopped,
    result,
  } = leg;
  const confirm = async (turnKey, isExpectedAnswer) => {
    const sentAt = leg.now();
    if (!(await sendTurn(turnKey))) return null;
    return waitFor("tool_observation", isExpectedAnswer, { fromSeq: sentAt });
  };
  const readPersisted = async () => {
    const row = await unlessStopped(r05Fixture.readPersistedOperation());
    if (row) onPersistedOperation(row);
    else stop("fixture_unavailable");
    return row;
  };

  try {
    // 1. Book the original trip, and wait until a vehicle is assigned to it.
    if (!(await requestAndAwaitReadback("requestFirst"))) return result();
    const booked = await confirm("confirmFirst", isCommittedAnswer);
    if (
      !booked ||
      !(await waitFor("provider_prompt_completed", undefined, {
        fromSeq: booked.seq,
      }))
    ) {
      return result();
    }
    if (!(await unlessStopped(r05Fixture.waitForAssignedOriginal()))) {
      stop("fixture_unavailable");
      return result();
    }

    // 2. Ask for the change. The product reads back the cancellation first,
    // then the replacement as a question of its own.
    if (!(await requestAndAwaitReadback("requestChange"))) return result();
    const cancelled = await confirm("confirmCancellation", isCommittedAnswer);
    if (!cancelled) return result();
    const presented = await waitFor(
      "tool_observation",
      ({ detail }) =>
        detail?.tool_name === "present_confirmation" && detail.outcome === "ok",
      { fromSeq: cancelled.seq },
    );
    if (
      !presented ||
      !(await waitFor("readback_completed", undefined, {
        fromSeq: presented.seq,
      }))
    ) {
      return result();
    }
    const presentedProposal = presented.detail.proposal_ref_sha256;

    // 3. Confirm the replacement. Any answer but "pending" ends the attempt.
    if (!(await unlessStopped(r05Fixture.stagePending(presentedProposal)))) {
      stop("fixture_unavailable");
      return result();
    }
    const answered = await confirm(
      "confirmReplacement",
      ({ detail }) =>
        detail?.tool_name === "respond_to_confirmation" &&
        detail.proposal_ref_sha256 === presentedProposal,
    );
    if (!answered) return result();
    if (!isPendingOperationAnswer(answered.detail)) {
      stop("operation_not_pending");
      return result();
    }

    // 4. Interrupt while the product is speaking about the open operation.
    if (
      !(await waitFor("provider_audible_frame", undefined, {
        fromSeq: answered.seq,
      }))
    ) {
      return result();
    }
    const interruptedAt = leg.now();
    let interrupted = false;
    const bargeIn = {
      untilHeard: () => output.waitForOutput(),
      onFirstAudible() {
        interrupted = output.isOutputPlaying();
        if (interrupted) onBargeIn();
        else stop("nothing_to_interrupt");
      },
      onLastAudible() {
        if (!interrupted) return;
        if (output.isOutputFenced()) {
          onBargeInOver();
          return;
        }
        onOutputNotFenced();
        stop("output_not_fenced");
      },
    };
    if (!(await sendTurn("bargeIn", bargeIn))) return result();
    if (!interrupted) {
      stop("caller_not_heard");
      return result();
    }
    const fenced = await waitFor("output_fenced", undefined, {
      fromSeq: interruptedAt,
    });
    if (!fenced) return result();

    // 5. The operation has to be open still, now that the output is gone.
    const persisted = await readPersisted();
    if (!persisted) return result();
    if (persisted.state !== "open") {
      stop("operation_not_open");
      return result();
    }
    if (!(await unlessStopped(r05Fixture.restoreEvidence()))) {
      stop("fixture_unavailable");
      return result();
    }

    // 6. Answer the same proposal again, after another readback if the
    // product asks for one.
    if (
      !(await waitFor(
        ["provider_prompt_completed", "readback_completed"],
        undefined,
        { fromSeq: fenced.seq },
      ))
    ) {
      return result();
    }
    for (const turnKey of ["confirmAgain", "confirmLast"]) {
      const sentAt = leg.now();
      if (!(await sendTurn(turnKey))) return result();
      const next = await waitFor(
        ["terminal_receipt", "readback_completed"],
        undefined,
        { fromSeq: sentAt },
      );
      if (!next) return result();
      if (next.type === "terminal_receipt") {
        await readPersisted();
        return { ...result(), status: result().status ?? "completed" };
      }
    }
    stop("unexpected_followup_prompt");
    return result();
  } finally {
    leg.close();
  }
}

/**
 * A worker that dies without closing its sockets leaves them half open, and
 * then a server never reports that it is closed. With nothing left to wait for
 * the job would end right there, without its report.
 */
async function closeWithin(timeoutMs, ...servers) {
  let timer;
  await Promise.race([
    Promise.all(servers.map((server) => server.close())),
    new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs))),
  ]);
  clearTimeout(timer);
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
    fixture_gaps: {},
    caller_stop_codes: {},
    provider_sessions_opened: {},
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
      let activeC07Fixture;
      let activeR05Fixture = null;
      let recogniseSound = null;
      let activeRouter = null;
      // Set while a call may cost provider sessions.
      let endCallAtLimit = null;
      const ariServer = await startAriLoopbackServer({
        ariUsername: ariUser,
        ariPassword: ariPass,
        stasisAppName,
        carrierEndpointName: carrierEndpoint,
        negotiatedFormat: "ulaw",
      });
      // Whether the worker's command found output that it can drop.
      let droppedOutput;
      ariServer.core.on("observation", (row) => {
        const ariObs =
          row.kind === "external_media_flush"
            ? { ...row, dropped_output: droppedOutput }
            : row;
        bridge.onAriObservation(ariObs);
        activeRouter?.onAriObservation(ariObs);
      });
      // The event gives a chunk's size and overall level. Which parts of it can
      // be heard takes the chunk itself, which is at hand while it is handled.
      let workerFrame;
      const handleFrame = ariServer.core.handleWorkerMediaFrame.bind(
        ariServer.core,
      );
      ariServer.core.handleWorkerMediaFrame = (connectionId, frame) => {
        workerFrame = frame;
        // The queue is empty once a flush was handled.
        droppedOutput =
          typeof frame === "string" ? activeRouter?.hasOutputLeft() : undefined;
        return handleFrame(connectionId, frame);
      };
      ariServer.core.on("outbound_audio", (payload) => {
        const audio = {
          ...payload,
          audible_parts: audibleParts(workerFrame),
          // It joins the queue only after this.
          follows_output: activeRouter?.hasOutputLeft(),
          audible_sha256: recogniseSound?.(
            {
              connectionId: payload.connectionId,
              stretch: bridge.outputStretch("VA-R05"),
            },
            workerFrame,
          ),
        };
        bridge.onAriOutboundAudio(audio);
        activeRouter?.onAriOutboundAudio(audio);
      });
      let ariWsConnected = false;
      ariServer.core.on("ari_ws_connected", () => {
        ariWsConnected = true;
      });

      // The proxy's only client is the worker spawned below.
      const onObservation = (obs) => {
        activeR05Fixture?.onApiObservation(obs);
        bridge.onApiObservation(obs);
        requestProviderDisconnect({ bridge, worker: workerChild, workerBoot });
        activeRouter?.onApiObservation(obs);
      };
      const apiProxy = await startApiObserverProxy({
        upstreamBaseUrl: process.env.VOICE_API_BASE_URL.trim(),
        expectedCandidateSha: inputs.candidate_sha,
        requireExactShaMatch: true,
        onRequest: (reqMeta) => {
          activeR05Fixture?.onApiRequest(reqMeta);
          bridge.onApiRequest(reqMeta);
          activeRouter?.onApiRequest(reqMeta);
        },
        onObservation,
        onUpstreamFailure: (failure) => {
          activeR05Fixture?.onApiFailure(failure);
          activeRouter?.onApiFailure(failure);
        },
      });

      const workerPort = 15000 + Math.floor(Math.random() * 5000);
      const c07Selected = inputs.cases.includes("VA-C07");
      // Real provider-wire observation (see provider-wire-observer.mjs) shows
      // which provider sessions a call opens, so that it can be ended before
      // it takes more than were reserved. VA-R01, VA-R03, VA-R05 and VA-R06
      // are judged on its wire fidelity as well (call id, connection,
      // sequence, provider turn, tool name).
      const observer = fileURLToPath(
        new URL("./c07-provider-observer.mjs", import.meta.url),
      );
      const providerWireObserver = fileURLToPath(
        new URL("./provider-wire-observer.mjs", import.meta.url),
      );
      const workerEnv = { ...process.env };
      delete workerEnv.D2_PREPARED_GRANT_BASE64;
      const workerChild = spawn(
        process.execPath,
        [
          ...(c07Selected ? ["--import", observer] : []),
          "--import",
          providerWireObserver,
          workerEntrypoint,
        ],
        {
          stdio: ["ignore", "pipe", "pipe", "ipc"],
          env: {
            ...workerEnv,
            ...(c07Selected ? { D2_C07_OBSERVE: "1" } : {}),
            D2_PROVIDER_WIRE_OBSERVE: "1",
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
      workerChild.on("message", (row) => {
        if (row?.kind === "provider_schema_rejection") {
          const observation = activeC07Fixture?.projectProviderRejection(row);
          if (observation) bridge.onProviderSchemaRejection(observation);
        } else if (row?.kind === "provider_wire_observation") {
          bridge.onProviderWireObservation(row.event);
          activeRouter?.onProviderWireObservation(row.event);
          endCallAtLimit?.();
        } else if (row?.kind === "provider_connection_close_result") {
          workerBoot.provider_disconnect =
            row.closed === true ? "closed" : "not_closed";
        }
      });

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
            // VA-A01 has none planned: it runs only when no other case opened
            // a session, and takes the one that was reserved for the run.
            const caseSessions = Math.max(
              1,
              plannedProviderSessionsForCase(caseId, provider),
            );
            if (sessionsUsed + caseSessions > sessionBudgetCap) {
              workerBoot.fixture_gaps[caseId] =
                "provider_sessions_not_reserved";
              fixtureStatus[caseId] = "fixture_unavailable";
              continue;
            }
            const r05Database =
              caseId === "VA-R05" ? hostedR05Database() : null;
            let r05Channel;
            if (caseId === "VA-R05") {
              r05Channel = `d2-r05-${randomUUID()}`;
              const missing = await checkR05Readiness({
                database: r05Database,
                provider,
                reservationGap: r05ReservationGap(process.env, caseSessions),
                checkReadback: () =>
                  findReadbackObstacle(workerPort, process.env),
                admitCall: () =>
                  admitCallAhead({
                    apiBaseUrl: process.env.VOICE_API_BASE_URL.trim(),
                    audience: apiAudience,
                    expectedCandidateSha: inputs.candidate_sha,
                    account: carrierEndpoint,
                    channel: r05Channel,
                    dnis: syntheticDnis,
                  }),
              });
              if (missing) {
                workerBoot.fixture_gaps[caseId] = missing;
                fixtureStatus[caseId] = "fixture_unavailable";
                continue;
              }
            }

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
            const r06Query = caseId === "VA-R06" ? hostedR06Query() : null;
            const r06Ready =
              caseId !== "VA-R06" ||
              (await r06Query?.("SELECT 1;").catch(() => null)) === 1;
            if (
              !utterance ||
              !ttsToken ||
              !g08Ready ||
              !r06Ready ||
              (caseId === "VA-C07" && !c07Fixture)
            ) {
              fixtureStatus[caseId] = "fixture_unavailable";
              bridge.endCase(caseId);
              continue;
            }

            let synth;
            let reactiveTurns = null;
            let followUp;
            try {
              if (prepared) {
                [synth, followUp] = await synthesizePreparedCaller(
                  utterance,
                  ttsToken,
                );
              } else if (utterance.turns) {
                reactiveTurns = await synthesizeMultiTurnCaller(
                  utterance,
                  ttsToken,
                );
              } else
                synth = await synthesizeUtteranceViaCloudTts({
                  text: utterance.text,
                  languageCode: utterance.language_code,
                  accessToken: ttsToken,
                });
            } catch {
              fixtureStatus[caseId] = "fixture_unavailable";
              bridge.endCase(caseId);
              continue;
            }

            sessionsUsed += caseSessions;
            executedSyntheticCalls += 1;

            const faultProfile =
              caseId === "VA-R03"
                ? {
                    mode: "va_r03_reverse_order",
                    slowToolDelayMs: 450,
                    fastToolDelayMs: 60,
                  }
                : null;

            const g08Fixture = g08Query
              ? createG08Fixture({
                  query: g08Query,
                  dnis: syntheticDnis,
                  account: carrierEndpoint,
                })
              : null;
            const r06Fixture = r06Query
              ? createR06Fixture({
                  query: r06Query,
                  dnis: syntheticDnis,
                  account: carrierEndpoint,
                })
              : null;
            const r05Fixture = r05Database
              ? createR05PendingFixture({
                  database: r05Database,
                  account: carrierEndpoint,
                })
              : null;
            activeR05Fixture = r05Fixture;
            recogniseSound = r05Fixture && createSoundRecogniser();
            activeRouter = reactiveTurns
              ? createVaR06SignalRouter({
                  bridge,
                  caseId,
                  playback: (id) => ariServer.core.getPlayback(id),
                  ...(r05Fixture && {
                    maxOutputMs:
                      EXECUTION_ENVELOPE.perCaseProviderOutputAudioMaxSeconds *
                      1_000,
                  }),
                })
              : null;
            activeRouter?.bindMedia(null);
            apiProxy.setActiveCase(caseId, {
              faultProfile,
              g08Fixture,
              c07Fixture,
              r06Fixture,
              g11Descriptions: grant?.g11_geo_sandbox_search_descriptions,
            });
            activeC07Fixture = c07Fixture;

            const mediaConnected = new Promise((resolve, reject) => {
              const onConnected = ({ connectionId, sessionId }) => {
                if (c07Fixture && !c07Fixture.acceptsMedia(sessionId)) return;
                // A previous call's leg connecting late is not this case's.
                if (bridge.isMediaOfAnotherCase(caseId, connectionId)) return;
                clearTimeout(timer);
                ariServer.core.off("media_ws_connected", onConnected);
                activeRouter?.bindMedia({ connectionId, sessionId });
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
              fixtureChannelId: c07Fixture?.channelId ?? r05Channel,
            });
            g08Fixture?.bindChannel(channelId);
            r05Fixture?.bindChannel(channelId);
            r06Fixture?.bindChannel(channelId);
            if (activeRouter) activeRouter.setChannelId(channelId);
            const sessionLimit = createSessionLimit({
              reserved: caseSessions,
              count: () => bridge.providerConnections(caseId),
            });
            endCallAtLimit = () => {
              if (!sessionLimit.isReached()) return;
              endCallAtLimit = null;
              workerBoot.caller_stop_codes[caseId] =
                "provider_sessions_used_up";
              ariServer.core.hangupSyntheticCall(channelId);
            };

            try {
              const connectionId = await mediaConnected;
              bridge.onMediaConnected({ caseId, connectionId });
              if (reactiveTurns) {
                const caller = {
                  turns: reactiveTurns,
                  signals: activeRouter.signals,
                  refuseTurn: sessionLimit.refuseTurn,
                  sendFrames: (frames, { signal, onSent }) =>
                    sendAbortableAudioFrames(
                      ariServer,
                      connectionId,
                      frames,
                      20,
                      signal,
                      onSent,
                    ).catch(() => false),
                };
                const outcome = r05Fixture
                  ? await runVaR05ReactiveCaller({
                      ...caller,
                      r05Fixture,
                      output: activeRouter,
                      caseTimeoutMs:
                        plannedProviderSessionDurationsForCase(
                          caseId,
                          provider,
                        )[0] * 1_000,
                      onBargeIn: () =>
                        bridge.onCallerBargeInSent({ caseId, connectionId }),
                      onBargeInOver: () =>
                        bridge.onCallerBargeInOver({ caseId }),
                      onOutputNotFenced: () =>
                        bridge.onOutputNotFenced({ caseId }),
                      onPersistedOperation: (row) =>
                        bridge.onPersistedOperation({ caseId, ...row }),
                    })
                  : await runVaR06ReactiveCaller({ ...caller, r06Fixture });
                if (outcome.status !== "completed") {
                  workerBoot.caller_stop_codes[caseId] ??= outcome.status;
                }
                if (outcome.status === "fixture_unavailable") {
                  fixtureStatus[caseId] = "fixture_unavailable";
                }
              } else {
                await ariServer.sendSyntheticAudioFrames(
                  connectionId,
                  synth.frames,
                  20,
                );
              }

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
              // A reactive caller has already waited for what it needed.
              if (!reactiveTurns) {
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
              endCallAtLimit = null;
              ariServer.core.hangupSyntheticCall(channelId);
              if ((await r05Fixture?.dispose()) === false) {
                workerBoot.fixture_gaps[caseId] =
                  "pickup_evidence_not_restored";
              }
              await apiProxy.waitForIdle(2_000);
              const { opened, open } = await sessionLimit.settle();
              workerBoot.provider_sessions_opened[caseId] = opened;
              sessionsUsed += Math.max(0, opened - caseSessions);
              // Nobody knows what one costs that the worker does not close.
              if (open) sessionsUsed = sessionBudgetCap;
              apiProxy.setActiveCase(null);
              activeC07Fixture = null;
              activeR05Fixture = null;
              recogniseSound = null;
              activeRouter?.dispose();
              activeRouter = null;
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
        await closeWithin(2_000, apiProxy, ariServer);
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
          requirePersistedOperation: true,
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
