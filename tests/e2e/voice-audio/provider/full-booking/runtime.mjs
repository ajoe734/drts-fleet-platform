import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { startSipAriBridge } from "../../sip-to-llm-sim/pbx-sip-ari-bridge.mjs";
import {
  classifyVoiceApiEndpoint,
  startApiObserverProxy,
} from "../../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { hashOpaqueId } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import contracts from "../../../../../packages/contracts/src/voice-agent-tools.ts";
import auth from "../../../../../apps/api/src/config/auth-startup-config.ts";
import workerProfile from "../worker-profile.ts";
import nativeEvents from "../native-tool-events.ts";
import {
  matchesTaipeiSlot,
  nativeVoiceEnvironment,
  policyForScenario,
  profile,
  scheduledDispatchExpectation,
} from "./policy.mjs";
import { readbackClock } from "./readback-ipc.mjs";
import { validReadbackStats } from "./readback-observation.mjs";
import {
  connectionCounts,
  judgmentRows,
  providerDiagnostics,
  socketLifecycle,
} from "./provider-trace.mjs";
import db from "./database.ts";
import { answerFor, converse, until, verdict } from "./conversation.mjs";
import { closeAll } from "./cleanup.mjs";
import { startDriverApp } from "./driver-app.mjs";
import {
  dial,
  readbackSpeech,
  SYNTHETIC_CALLER_NUMBER,
  SYNTHETIC_REVIEW_CALLER_NUMBER,
} from "./media.mjs";
import { startObjectStore } from "./object-store.mjs";
import { startRecorder } from "./recorder.mjs";
import { consentToRecording, settle } from "./settlement.mjs";

const { checkWorkerProfileConsistency } = workerProfile;
const { createNativeToolEvidenceCollector } = nativeEvents;
const { effects, publicState, readSlot } = db;
const require = createRequire(import.meta.url);
const api = "http://127.0.0.1:13001";
const worker = "http://127.0.0.1:13002";
const workerPrincipalId = "voice-media-worker";
const common = {
  PATH: process.env.PATH,
  NODE_ENV: "production",
  DRTS_ENV: "development",
};

export function workloadAudience(run) {
  return "https://voice-api.invalid/" + run.runId;
}

// A fresh environment for each isolated database. Keep the worker on Google
// identity. Of these secrets it shares only the key with which the API asks it
// to finalize a recording. No signing material goes to the worker.
export function apiEnvironment({
  run,
  fixture,
  report,
  principal,
  audience,
  mediaKey,
}) {
  const secret = () => randomBytes(48).toString("hex");
  return {
    ...common,
    APP_ENV: common.DRTS_ENV,
    API_HOST: "127.0.0.1",
    API_PORT: "13001",
    DATABASE_URL: run.connectionString,
    DRTS_CANDIDATE_SHA: report.candidate_sha,
    AUTH_MODE: "explicit",
    JWT_SECRET: secret(),
    COOKIE_SECRET: secret(),
    CSRF_SECRET: secret(),
    SESSION_SECRET: secret(),
    DRTS_INTERNAL_KEY: secret(),
    PASSENGER_SUBJECT_PEPPER: secret(),
    PASSENGER_RIDE_TOKEN_PEPPER: secret(),
    PASSENGER_OTP_PEPPER: secret(),
    PAX_REVIEW_DEMO_ENABLED: "true",
    VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION: run.runId,
    VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    VOICE_PBX_ROUTE_PROFILE_ID: fixture.routeProfileId,
    VOICE_PBX_ROUTE_PROFILE_VERSION: String(fixture.routeProfileVersion),
    VOICE_BACKGROUND_RUNNER_ENABLED: "true",
    VOICE_MEDIA_WORKER_BASE_URL: worker,
    VOICE_MEDIA_INTERNAL_KEY: mediaKey,
    MAP_PROVIDER_BACKEND: "google",
    MAP_PROVIDER_MODE: "external",
    MAP_PROVIDER_NAME: "google",
    GOOGLE_MAPS_DESTINATIONS_ENABLED: "false",
    GOOGLE_MAPS_GEOCODING_API_KEY: "synthetic",
    GOOGLE_MAPS_ROUTES_API_KEY: "synthetic",
    SYNTHETIC_STOPS: JSON.stringify({
      pickup: fixture.pickup,
      dropoff: fixture.dropoff,
    }),
    WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS: JSON.stringify([
      {
        principalId: workerPrincipalId,
        serviceAccountEmail: principal,
        allowedTokenAudiences: [audience],
        routeScopes: ["GET /callcenter/voice/*", "POST /callcenter/voice/*"],
        scopes: ["voice:capability:issue"],
      },
    ]),
  };
}

// Check the exact child environment with the same validator as main.ts.
// Never parse stderr for issue details. Even issue text can contain values.
export function checkApiAuth(env, diagnostics) {
  const { valid, issues } = auth.buildAuthStartupConfigReport(env);
  if (valid) return;
  diagnostics.codes.push("AUTH_CONFIGURATION_ERROR");
  diagnostics.issues = issues.map(({ code, control }) => ({ code, control }));
  throw Error("AuthConfigurationError");
}

function errorCode(value) {
  return typeof value === "string" && /^[A-Z][A-Z_]{1,63}$/.test(value)
    ? value
    : undefined;
}

function recordCode({ codes }, code) {
  if (code && !codes.includes(code)) codes.push(code);
}

// Parse complete lines, never a possibly truncated token from a stream chunk.
// Only the reason field is variable. Ignore subsequent route and log text.
export function observeChild(stream, diagnostics) {
  return createInterface({ input: stream, crlfDelay: Infinity }).on(
    "line",
    (line) => {
      const reason =
        /(?:^|\[AUTH_GOOGLE_WORKLOAD_IDENTITY_FALLBACK_DENIED\]\s+)reason=(\S+)/.exec(
          stripVTControlCharacters(line),
        )?.[1];
      recordCode(diagnostics, errorCode(reason));
      for (const name of [
        "VOICE_PBX_ROUTE_PROFILE_NOT_PUBLISHED",
        "VOICE_PBX_ADMISSION_DENIED",
        "VOICE_PBX_INVALID_ACTOR",
        "MODULE_NOT_FOUND",
        "EADDRINUSE",
      ]) {
        if (line.includes(name)) recordCode(diagnostics, name);
      }
      if (line.includes("UnknownDependenciesException"))
        recordCode(diagnostics, "UNKNOWN_DEPENDENCIES_EXCEPTION");
      if (line.includes("AuthConfigurationError"))
        recordCode(diagnostics, "AUTH_CONFIGURATION_ERROR");
    },
  );
}

function launch(main, preload, env, abort, report) {
  const proc = spawn(
    process.execPath,
    ["--import", fileURLToPath(new URL(preload, import.meta.url)), main],
    {
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  for (const stream of [proc.stdout, proc.stderr])
    observeChild(stream, report.diagnostics);
  proc.once("error", () => abort.abort());
  proc.once("exit", () => abort.abort());
  return proc;
}

// Install before readiness. A disconnect, malformed reply or timeout must
// never replace the last validated sample with null or an apparent zero.
export function watchReadback(proc, diagnostics) {
  diagnostics.readback = null;
  diagnostics.readback_final = 0;
  const receive = (message) => {
    const sample = message?.readback_snapshot;
    if (!diagnostics.readback_final && sample && validReadbackStats(sample))
      diagnostics.readback = sample;
  };
  proc.on("message", receive);
  proc.once("disconnect", () => proc.off("message", receive));
}

export async function collectReadback(
  proc,
  diagnostics,
  { requireUsageFlush = false } = {},
) {
  diagnostics.readback ??= null;
  diagnostics.readback_final ??= 0;
  // A missing terminal reply or failed drain cannot certify complete billing.
  if (requireUsageFlush) diagnostics.usage_flush_failed = true;
  if (!proc?.connected) return;
  await new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      proc.off("message", receive);
      proc.off("disconnect", finish);
      resolve();
    };
    const receive = (message) => {
      if (!message?.readback_stats) return;
      if (validReadbackStats(message.readback_stats)) {
        diagnostics.readback = message.readback_stats;
        diagnostics.readback_final = 1;
        if (requireUsageFlush && message.usage_flushed === true)
          delete diagnostics.usage_flush_failed;
      }
      finish();
    };
    const timer = setTimeout(finish, 1000);
    proc.on("message", receive);
    proc.once("disconnect", finish);
    try {
      proc.send("readback_stats", (error) => {
        if (error) finish();
      });
    } catch {
      finish();
    }
  });
}

// dial invokes this only after sending a queued RTP frame. The queue also
// carries earlier turns. live.answer is set only for the pinned proposal.
export function answerStartObserver(live, diagnostics, now) {
  diagnostics.answer_start_ms = null;
  return () => {
    if (!live.answer) return;
    const at = now();
    diagnostics.answer_start_ms ??= at;
    const { row } = live.answer;
    if (!row) return;
    row.start_ms ??= at;
    row.end_ms = at;
  };
}

// What the worker last asked the model to say to the caller, and whether the
// model then said something in full. Playout is checked by the caller itself.
export function followPrompts(live) {
  live.prompts = [];
  return ({ prompt, question, complete }) => {
    if (prompt)
      live.prompts.push({ ...prompt, spoken_from: null, spoken: false });
    const latest = live.prompts.at(-1);
    if (question === undefined || question !== latest?.id) return;
    if (complete) latest.spoken = true;
    else latest.spoken_from ??= live.received?.() ?? 0;
  };
}

// Every answer the caller gave and every prompt that could cause another one.
export function answerSummary({ answers = [], prompts = [] }) {
  // "handoff" also counts the ones after a failed summary or a silent call.
  const count = (kind) => prompts.filter((p) => p.kind.endsWith(kind)).length;
  return {
    given: answers.length,
    repeated: Math.max(0, answers.length - 1),
    reasks: count("reask"),
    last_prompts: count("last_prompt"),
    handoffs: count("handoff"),
    handoffs_unavailable: count("handoff_unavailable"),
    answers,
    prompts: prompts.map(({ kind, ms, spoken }) => ({ kind, ms, spoken })),
  };
}

export function expireCall(abort, media) {
  abort.abort();
  media.kill("SIGKILL");
}

export const CHILD_KILL_TIMEOUT_MS = 20_000;

async function closeChild(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = once(proc, "exit");
  // Longer than the worker's own 15 s drain limit, so it can end by itself.
  const kill = setTimeout(() => proc.kill("SIGKILL"), CHILD_KILL_TIMEOUT_MS);
  proc.kill("SIGTERM");
  try {
    await exited;
  } finally {
    clearTimeout(kill);
  }
}

async function healthy(url, signal, sha) {
  await until(
    AbortSignal.any([signal, AbortSignal.timeout(45000)]),
    async () => {
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(1200),
        });
        await response.body?.cancel();
        return (
          response.status === 200 &&
          (!sha || response.headers.get("x-drts-candidate-sha") === sha)
        );
      } catch {
        return false;
      }
    },
  );
}

const LOCATION_MODES = new Set(["search", "select", "refine"]);
const stopKey = (field, ref) => field + ":" + ref;

// Only an integer, a boolean or a value from the candidate's own contract
// enum may leave this function. Never the address, label, ref or question
// a resolve_location/prepare_booking call actually carried.
export function projectLocationDiagnostics(
  toolName,
  args,
  data,
  knownLocationRefs,
  succeeded,
) {
  const field = contracts.voiceLocationFieldSchema.safeParse(args?.field)
    .success
    ? args.field
    : "unknown";
  if (toolName === "resolve_location") {
    const mode = LOCATION_MODES.has(args?.mode) ? args.mode : "unknown";
    const resolutionState = contracts.locationResolutionStateSchema.safeParse(
      data?.resolution_state,
    ).success
      ? data.resolution_state
      : "unknown";
    const locationRef =
      typeof data?.location_ref === "string" && data.location_ref
        ? data.location_ref
        : null;
    // prepare_booking also accepts the search result a selection came from.
    if (succeeded && mode === "select" && locationRef)
      for (const ref of [
        locationRef,
        args.candidate_ref,
        args.location_task_ref,
        data.location_task_ref,
        data.task_ref,
      ])
        if (typeof ref === "string" && ref)
          knownLocationRefs.add(stopKey(field, ref));
    return {
      tool: "resolve_location",
      mode,
      field,
      candidates: Array.isArray(data?.candidates) ? data.candidates.length : 0,
      resolution_state: resolutionState,
      has_location_ref: locationRef !== null,
    };
  }
  const byModel = (field, ref) =>
    typeof ref === "string" && knownLocationRefs.has(stopKey(field, ref));
  // The server makes a missed select itself when only one candidate was left,
  // and lists it in its reply. Keep that apart from the model's own choice.
  const byServer = (field) =>
    succeeded &&
    Array.isArray(data?.selected_locations) &&
    data.selected_locations.some(
      (stop) =>
        stop?.field === field &&
        typeof stop.location_ref === "string" &&
        stop.location_ref !== "",
    );
  return {
    tool: "prepare_booking",
    succeeded,
    pickup_ref_selected: byModel("pickup", args?.pickup_location_ref),
    dropoff_ref_selected: byModel("dropoff", args?.dropoff_location_ref),
    pickup_selected_by_server: byServer("pickup"),
    dropoff_selected_by_server: byServer("dropoff"),
  };
}

// Calls the worker makes itself when the model cannot take the call further,
// or to look up a confirm whose reply was lost. Their ids are fixed prefixes in
// native-voice-route.ts. Provider ids start with a connection number, isolated
// judgments with "confirmation_".
function workerCall(context) {
  return /^(handoff_answer|handoff_readback|handoff_silence|provider_lost|readback_withdrawn|receipt)_/.exec(
    context?.providerCallId,
  )?.[1];
}

// Sample the caller clock at request arrival. A slow API response must not
// turn an early tool call into a decision made after the caller spoke.
function observeAnswer(answer, body) {
  if (!answer?.hasSpoken()) return;
  const { toolCall, trustedContext: context } = body ?? {};
  const { branch, armed, proposalRef } = answer;
  if (
    toolCall?.name !== "respond_to_confirmation" ||
    toolCall.args?.decision !== branch ||
    toolCall.args.proposal_ref !== proposalRef ||
    context?.voiceSessionId !== armed.session ||
    typeof context.providerCallId !== "string" ||
    !context.providerCallId ||
    // Taking back a summary that was never played is nobody's answer.
    workerCall(context)
  )
    return;
  const isolated = context.providerCallId.startsWith("confirmation_");
  const refs = context.sourceUtteranceRefs;
  if (branch === "confirm") {
    const parsed = contracts.nativeConfirmationUtteranceSchema.safeParse(
      context.confirmationUtterance,
    );
    if (!parsed.success) return;
    const evidence = parsed.data;
    if (
      context.providerCallId !== "confirmation_" + evidence.requestId ||
      evidence.providerCallId !== context.providerCallId ||
      evidence.providerResponseId !== context.providerResponseId ||
      !evidence.echoFiltered ||
      evidence.callerLegId !== armed.session ||
      evidence.confirmationId !== armed.confirmation ||
      evidence.startedAfterPlaybackSeq !== armed.sequence ||
      evidence.playbackGeneration !== armed.generation ||
      !Array.isArray(refs) ||
      refs.length !== 1 ||
      refs[0] !== evidence.sourceUtteranceRef
    )
      return;
  }
  return {
    callHash: hashOpaqueId(context.providerCallId),
    role: isolated ? "confirmation" : "dialogue",
    sourceUtteranceRefs: Array.isArray(refs) ? refs : [],
  };
}

// The decision which actually reached the API. The worker may have lowered
// the model's own. Keep fixed codes and counts, never a reference or text.
function projectDecision(live, { toolCall, trustedContext: context } = {}) {
  if (toolCall?.name !== "respond_to_confirmation") return;
  const parsed = contracts.voiceAgentToolCallSchema.safeParse(toolCall);
  return {
    ms: live.now?.() ?? null,
    role: String(context?.providerCallId).startsWith("confirmation_")
      ? "confirmation"
      : workerCall(context)
        ? "worker"
        : "dialogue",
    decision: parsed.success ? parsed.data.args.decision : "invalid",
    attested: context?.confirmationUtterance != null,
    source_count: Array.isArray(context?.sourceUtteranceRefs)
      ? context.sourceUtteranceRefs.length
      : 0,
    status: null,
    outcome: null,
    error_code: null,
  };
}

// Everything the worker child reports about one call.
export function workerMessages({
  live,
  report,
  trace,
  judged,
  collector,
  abort,
  onProgress = null,
}) {
  const started = Date.now();
  const onPrompt = followPrompts(live);
  return (msg) => {
    if (msg.consent) {
      const row = (report.consent ??= { connections: 0, usage: [] });
      row.connections = Math.max(row.connections, msg.consent);
      if (msg.usage) row.usage.push(msg.usage);
      onProgress?.();
      return;
    }
    if (msg.traceError) report.diagnostics.tool_trace_incomplete = true;
    if (msg.trace) trace.push(msg);
    if (msg.judgment) judged.push(msg);
    if (msg.socket) {
      report.connections = Math.max(report.connections, msg.socket);
      onProgress?.();
    }
    if (msg.event)
      collector.observe(msg.event, () => Math.max(0, Date.now() - started));
    const isDialogue =
      msg.dialogue === true || (msg.dialogue === undefined && msg.socket === 1);
    if (msg.ready && isDialogue) {
      live.ready = true;
      report.protocol_observed = true;
    }
    if (isDialogue) onPrompt(msg);
    if (isDialogue && msg.busy !== undefined) live.busy = msg.busy;
    if (msg.complete && isDialogue) live.completed++;
    if (msg.usage) {
      report.usage.push({ socket: msg.socket, ...msg.usage });
      onProgress?.();
    }
    if (msg.stop) {
      report.budget_stop = true;
      onProgress?.();
      abort.abort();
    }
  };
}

export function describeCall({ live, report, trace, judged }) {
  report.diagnostics.connections_by_role = connectionCounts(trace);
  report.diagnostics.socket_lifecycle = socketLifecycle(trace);
  report.diagnostics.tool_calls = providerDiagnostics(trace, report.api);
  report.diagnostics.judgments = judgmentRows(
    judged,
    report.diagnostics.decisions ?? [],
  );
  report.answers = answerSummary(live);
}

// VoiceApiClient sends root-absolute paths. Add Nest's global /api prefix
// at the loopback ingress. Do not change credentials, bodies or outcomes.
export function ingressOptions(live, report, upstream = fetch) {
  const knownLocationRefs = new Set();
  return {
    upstreamBaseUrl: api,
    expectedCandidateSha: report.candidate_sha,
    async fetchImpl(url, init) {
      if (url.origin !== api || !url.pathname.startsWith("/callcenter/voice/"))
        throw Error("origin");
      const match =
        /^\/callcenter\/voice\/sessions\/([^/]+)\/confirmations\/([^/]+)\/readback-completed$/.exec(
          url.pathname,
        );
      const isToolExecution =
        classifyVoiceApiEndpoint(init.method, url.pathname).kind ===
        "tool_execution";
      let request;
      if (isToolExecution) {
        try {
          request = JSON.parse(String(init.body ?? ""));
        } catch {
          // Forward malformed bodies unchanged, with no evidence credit.
        }
      }
      const current = live.answer;
      const answer = request && observeAnswer(current, request);
      const decision = projectDecision(live, request);
      if (decision) (report.diagnostics.decisions ??= []).push(decision);
      let handoff;
      if (request?.toolCall?.name === "request_handoff") {
        const by = workerCall(request.trustedContext) ?? "model";
        handoff = { ms: live.now?.() ?? null, by, outcome: null };
        (report.diagnostics.handoff_requests ??= []).push(handoff);
      }
      const response = await upstream(
        api + "/api" + url.pathname + url.search,
        {
          ...init,
          signal: AbortSignal.timeout(12000),
        },
      );
      if (isToolExecution) {
        const toolCall = request?.toolCall;
        if (handoff || toolCall?.name === "present_confirmation") {
          const body = await response
            .clone()
            .json()
            .catch(() => null);
          const { outcome, data } = body?.data ?? {};
          if (!handoff) live.summary = data?.authoritative_readback ?? null;
          else if (contracts.voiceToolOutcomeSchema.safeParse(outcome).success)
            handoff.outcome = outcome;
        }
        if (decision) {
          const body = await response
            .clone()
            .json()
            .catch(() => null);
          const outcome = contracts.voiceToolOutcomeSchema.safeParse(
            body?.data?.outcome,
          );
          decision.status = response.status;
          decision.outcome = outcome.success ? outcome.data : null;
          decision.error_code =
            errorCode(body?.data?.error_code ?? body?.error?.code) ?? null;
          // A late reply about a summary that was since replaced is no
          // decision about the current one.
          if (
            answer &&
            response.ok &&
            outcome.data === "ok" &&
            live.answer?.armed === current.armed
          )
            live.decision ??= answer;
        }
        if (
          toolCall?.name === "resolve_location" ||
          toolCall?.name === "prepare_booking"
        ) {
          const body = await response
            .clone()
            .json()
            .catch(() => null);
          report.diagnostics.location_calls ??= [];
          report.diagnostics.location_calls.push(
            projectLocationDiagnostics(
              toolCall.name,
              toolCall.args,
              body?.data?.data,
              knownLocationRefs,
              response.ok && body?.data?.outcome === "ok",
            ),
          );
        }
      }
      if (match && response.ok) {
        const ack = (await response.clone().json()).data;
        if (
          ack?.armed === true &&
          (ack.confirmation_id ?? ack.confirmationId) === match[2]
        ) {
          live.armed = {
            session: match[1],
            confirmation: match[2],
            sequence: ack.playback_sequence ?? ack.playbackSequence,
            generation: ack.playback_generation ?? ack.playbackGeneration,
          };
        }
      }
      if (!response.ok) {
        const route = url.pathname.endsWith("/call-authority/verify")
          ? "verify"
          : url.pathname.endsWith("/pbx-carrier-recovery")
            ? "recovery"
            : url.pathname.endsWith("/capabilities")
              ? "capability"
              : classifyVoiceApiEndpoint(init.method, url.pathname).kind;
        // D2 only projects error codes for tool calls. Keep each failure
        // attached to its own response, even for concurrent recovery calls.
        const body = await response
          .clone()
          .json()
          .catch(() => null);
        const error_code = errorCode(body?.error?.code);
        recordCode(report.diagnostics, error_code);
        report.failures.push({ route, status: response.status, error_code });
      }
      return response;
    },
    onObservation(obs) {
      const {
        kind,
        status_code,
        session_sha256,
        tool_name,
        outcome,
        error_code,
      } = obs;
      report.api.push({
        kind,
        status_code,
        session_sha256,
        tool_name,
        outcome,
        call_id_sha256: obs.call_id_sha256,
        error_code: errorCode(error_code),
      });
    },
  };
}

export async function exercise({
  run,
  fixture,
  clips,
  clipDigests = null,
  notice,
  report,
  principal,
  lifecycle = null,
  synthesizeOtp = null,
  senseRecognizer = null,
  externalSignal = null,
  onProgress = null,
}) {
  const scenarioPolicy = policyForScenario(report.scenario);
  const isDev5 =
    report.scenario === "B02" ||
    report.scenario === "B03" ||
    report.scenario === "C01-B04";
  const reviewTargetHash = createHash("sha256")
    .update(SYNTHETIC_REVIEW_CALLER_NUMBER)
    .digest("hex");
  const abort = new AbortController();
  const { signal } = abort;
  const config = {
    ariUsername: "booking",
    ariPassword: randomUUID(),
    stasisAppName: "drts-voice",
    carrierEndpointName: fixture.providerAccountId,
    dnis: fixture.dnis,
  };
  const audience = workloadAudience(run);
  const live = { completed: 0, principalId: workerPrincipalId };
  const collector = createNativeToolEvidenceCollector();
  const trace = [];
  const judged = [];
  const mediaKey = randomUUID();
  let apiChild, media, bridge, recorder, objectStore, proxy, tts, clock, phone;
  let completed = false;
  let lifecycleDelta = null;
  let activeLifecycle = lifecycle;
  const onExternalAbort = () => {
    if (media) expireCall(abort, media);
    else abort.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  try {
    report.stage = "api_boot";
    onProgress?.();
    const apiEnv = apiEnvironment({
      run,
      fixture,
      report,
      principal,
      audience,
      mediaKey,
    });
    checkApiAuth(apiEnv, report.diagnostics);
    apiChild = launch(
      "apps/api/dist/main.js",
      "api-preload.mjs",
      apiEnv,
      abort,
      report,
    );
    apiChild.on("message", (message) => {
      if (message?.handoff_failure)
        report.diagnostics.handoff_failure ??= message.handoff_failure;
      if (
        message?.otp_inbox?.target_sha256 === reviewTargetHash &&
        typeof message.otp_inbox.code === "string" &&
        /^\d{6}$/.test(message.otp_inbox.code)
      ) {
        live.otpCode = message.otp_inbox.code;
        if (synthesizeOtp) void synthesizeOtp(live.otpCode).catch(() => {});
      }
    });
    await healthy(api + "/api/health", signal, report.candidate_sha);
    if (
      !lifecycle?.orderId &&
      Object.values(await effects(run)).some((n) => n !== 0)
    )
      throw Error("dirty_fixture");
    if (isDev5 && lifecycle?.orderId) {
      report.stage = "baseline_readback";
      const baseline = await db.readOrderBaseline(run, lifecycle.orderId);
      const unauthorizedBaselineDrift =
        baseline.orderStatus === "cancelled" ||
        baseline.orderRecordStatus === "cancelled" ||
        baseline.orderCancelledAt != null ||
        baseline.orderCancelReason != null ||
        (lifecycle.pickupAt &&
          (!baseline.reservationWindowStart ||
            !matchesTaipeiSlot(
              baseline.reservationWindowStart,
              lifecycle.pickupAt,
            ) ||
            !baseline.qualificationRequestedAt ||
            !matchesTaipeiSlot(
              baseline.qualificationRequestedAt,
              lifecycle.pickupAt,
            ) ||
            !baseline.pickupAt ||
            !matchesTaipeiSlot(baseline.pickupAt, lifecycle.pickupAt))) ||
        (lifecycle.reservationWindowEnd &&
          (!baseline.reservationWindowEnd ||
            !matchesTaipeiSlot(
              baseline.reservationWindowEnd,
              lifecycle.reservationWindowEnd,
            ))) ||
        (lifecycle.passengerHash &&
          baseline.passengerHash !== lifecycle.passengerHash) ||
        (lifecycle.orderImmutableHash &&
          baseline.orderImmutableHash !== lifecycle.orderImmutableHash);
      if (unauthorizedBaselineDrift) {
        report.unauthorized_mutation = true;
        report.stall_code = "unauthorized_mutation";
        onProgress?.();
        throw Error("unauthorized_mutation");
      }
      const holdBaselineDrift =
        (!!lifecycle.holdStatus && baseline.holdStatus !== lifecycle.holdStatus) ||
        (!!lifecycle.holdId && baseline.holdId !== lifecycle.holdId) ||
        (!!lifecycle.holdExpiresAt &&
          (!baseline.holdExpiresAt ||
            !matchesTaipeiSlot(
              baseline.holdExpiresAt,
              lifecycle.holdExpiresAt,
            )));
      if (holdBaselineDrift) {
        report.reservation_hold_mismatch = true;
        report.stall_code = "reservation_hold_mismatch";
        onProgress?.();
        throw Error("reservation_hold_mismatch");
      }
      const expectedResStatus =
        lifecycle.orderStatus === "driver_accepted"
          ? "occupied"
          : lifecycle.orderStatus === "assigned"
            ? "held"
            : null;
      const dispatchBaselineDrift =
        baseline.orderStatusConsistent !== true ||
        (lifecycle.orderStatus != null &&
          baseline.orderRecordStatus !== lifecycle.orderStatus) ||
        (!!lifecycle.dispatchResources &&
          (baseline.dispatchLinked !== true ||
            baseline.jobId !== lifecycle.dispatchResources.jobId ||
            baseline.jobStatus !== "assigned" ||
            baseline.assignmentId !==
              lifecycle.dispatchResources.assignmentId ||
            baseline.activeAssignmentStatus !== "accepted" ||
            baseline.taskId !== lifecycle.dispatchResources.taskId ||
            baseline.activeTaskStatus !== "accepted" ||
            (!!lifecycle.dispatchResources.driverId &&
              baseline.driverId !== lifecycle.dispatchResources.driverId) ||
            (!!lifecycle.dispatchResources.vehicleId &&
              baseline.vehicleId !== lifecycle.dispatchResources.vehicleId) ||
            baseline.reservationsValid !== true ||
            (!!expectedResStatus &&
              baseline.reservationStatus !== expectedResStatus)));
      if (
        (lifecycle.orderVersion != null &&
          baseline.orderVersion !== lifecycle.orderVersion) ||
        (lifecycle.orderStatus != null &&
          baseline.orderStatus !== lifecycle.orderStatus) ||
        dispatchBaselineDrift
      ) {
        report.dispatch_state_changed = true;
        report.stall_code = "dispatch_state_changed";
        onProgress?.();
        throw Error("dispatch_state_changed");
      }
      activeLifecycle = { ...lifecycle };
    }
    report.stage = "driver_app";
    phone = await startDriverApp({
      api,
      fixture,
      activationToken: await db.inviteDriver(run, fixture),
      report,
    });
    report.stage = "bridge";
    proxy = await startApiObserverProxy(ingressOptions(live, report));
    bridge = await startSipAriBridge(config);
    recorder = await startRecorder({ bridge });
    objectStore = await startObjectStore();
    bridge.ariServer.core.on("observation", (obs) => {
      if (obs.kind === "carrier_stasis_start") {
        live.channel = obs.channel_id;
        report.channel_sha256 = hashOpaqueId(live.channel);
      }
    });
    bridge.ariServer.core.on("media_ws_connected", (event) => {
      live.connection = event.connectionId;
      live.mediaSession = event.sessionId;
    });
    const {
      wavToMuLawCarrierFrames,
    } = require("../../../../../apps/voice-media-worker/dist/server/native-booking-output.js");
    tts = await readbackSpeech(
      (bytes, isSummary) => {
        const frames = wavToMuLawCarrierFrames(bytes);
        if (!frames?.length) throw Error("readback_format");
        if (isSummary) live.readback = Buffer.concat(frames);
      },
      {
        renders: (report.diagnostics.renders = []),
        now: () => live.now?.() ?? null,
        summary: () => live.summary ?? null,
      },
    );
    const env = {
      ...common,
      VOICE_MEDIA_PORT: "13002",
      VOICE_API_BASE_URL: proxy.baseUrl,
      VOICE_API_WORKLOAD_AUDIENCE: audience,
      VOICE_PBX_ARI_HTTP_BASE_URL: recorder.httpBaseUrl,
      VOICE_PBX_ARI_WS_BASE_URL: bridge.ariServer.wsBaseUrl,
      VOICE_PBX_ARI_USERNAME: config.ariUsername,
      VOICE_PBX_ARI_PASSWORD: config.ariPassword,
      VOICE_PBX_STASIS_APP_NAME: config.stasisAppName,
      VOICE_PBX_CARRIER_ENDPOINT_NAME: config.carrierEndpointName,
      VOICE_PBX_NEGOTIATED_FORMAT: "ulaw",
      VOICE_PBX_PAIRED_RECORDING: "true",
      VOICE_PBX_RECORDING_NOTICE_DIR: notice.directory,
      VOICE_MEDIA_INTERNAL_KEY: mediaKey,
      ...objectStore.environment,
      ...nativeVoiceEnvironment,
      VOICE_CONFIRMATION_READBACK_MODE: "tts_only",
      VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud_tts",
      VOICE_CONFIRMATION_TTS_URL: tts.endpoint,
      VOICE_CONFIRMATION_TTS_ACCESS_TOKEN: randomUUID(),
    };
    report.stage = "worker_profile";
    const checked = checkWorkerProfileConsistency(profile, env);
    // Gemini protocol is not exposed by the profile. The socket observer
    // verifies the exact production endpoint before opening the connection.
    if (!checked.consistent && checked.reason !== "protocol_unconfirmed")
      throw Error("profile");
    report.stage = "worker_boot";
    env.FULL_BOOKING_SCENARIO = report.scenario;
    env.READBACK_CLOCK_NS = String(process.hrtime.bigint());
    const now = (live.now = readbackClock(env.READBACK_CLOCK_NS));
    const onClipSent = answerStartObserver(live, report.diagnostics, now);
    media = launch(
      "apps/voice-media-worker/dist/server.js",
      "provider-observation.mjs",
      env,
      abort,
      report,
    );
    watchReadback(media, report.diagnostics);
    media.on(
      "message",
      workerMessages({
        live,
        report,
        trace,
        judged,
        collector,
        abort,
        onProgress,
      }),
    );
    await healthy(worker + "/ready", signal);
    await until(AbortSignal.any([signal, AbortSignal.timeout(10000)]), () =>
      bridge.isAriConnected(),
    );
    if (report.scenario === "C01-B04") {
      try {
        if (!senseRecognizer) throw Error("recognition");
        await senseRecognizer.warm();
      } catch (error) {
        report.stall_code = "recognizer_error";
        onProgress?.();
        throw error?.message === "recognition" ? error : Error("recognition");
      }
    }
    report.stage = "invite";
    onProgress?.();
    const callStart = Date.now();
    clock = setTimeout(expireCall, scenarioPolicy.maxCallMs, abort, media);
    try {
      await dial({
        bridge,
        dnis: fixture.dnis,
        report,
        onClipSent,
        onReturned: recorder.sent,
        now,
        fromUser: isDev5
          ? SYNTHETIC_REVIEW_CALLER_NUMBER
          : SYNTHETIC_CALLER_NUMBER,
        dialogue: async ({ rx, queue, playback, txSent }) => {
          await consentToRecording({
            rx,
            queue,
            playback,
            recorder,
            notice,
            report,
            signal,
          });
          await converse({
            run,
            fixture,
            clips,
            clipDigests,
            txSent,
            bridge,
            live,
            report,
            rx,
            playback,
            queue,
            signal,
            lifecycle: activeLifecycle,
            synthesizeOtp,
            recognizeCancelFee:
              report.scenario === "C01-B04"
                ? (ulaw) => senseRecognizer.recognize(ulaw)
                : undefined,
            onProgress,
          });
        },
      });
      completed = !signal.aborted;
    } finally {
      report.elapsed_ms = Date.now() - callStart;
      // The limit is for the call. Its recording has a bounded wait of its own.
      clearTimeout(clock);
    }
    report.stage = "recording_final";
    onProgress?.();
    lifecycleDelta = await settle({
      run,
      fixture,
      live,
      report,
      recorder,
      objects: objectStore.objects,
      notice,
      answer: Buffer.concat(
        live.lastAnswerFrames ?? clips.get(answerFor(report.scenario)),
      ),
      signal,
      store: db,
      lifecycle: activeLifecycle,
    });
    if (
      report.scenario === "B02" &&
      scheduledDispatchExpectation === "immediate_offer"
    ) {
      report.stage = "driver_acceptance";
      onProgress?.();
      if (!lifecycleDelta?.taskId) throw Error("missing_driver_task");
      await phone.acceptTask(lifecycleDelta.taskId);
      const acceptedBaseline = await until(
        AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        async () => {
          const snap = await db.readOrderBaseline(run, lifecycleDelta.orderId);
          return snap.orderStatus === "driver_accepted" &&
            snap.orderRecordStatus === "driver_accepted" &&
            snap.orderStatusConsistent === true
            ? snap
            : null;
        },
      );
      if (
        !lifecycleDelta?.dispatchResources ||
        acceptedBaseline.orderStatusConsistent !== true ||
        acceptedBaseline.orderRecordStatus !== "driver_accepted" ||
        acceptedBaseline.dispatchLinked !== true ||
        acceptedBaseline.jobId !== lifecycleDelta.dispatchResources.jobId ||
        acceptedBaseline.jobStatus !== "assigned" ||
        acceptedBaseline.assignmentId !==
          lifecycleDelta.dispatchResources.assignmentId ||
        acceptedBaseline.taskId !== lifecycleDelta.dispatchResources.taskId ||
        acceptedBaseline.driverId !== fixture.driverId ||
        acceptedBaseline.vehicleId !== fixture.vehicleId ||
        acceptedBaseline.reservationsValid !== true ||
        acceptedBaseline.reservationStatus !== "occupied" ||
        acceptedBaseline.orderStatus !== "driver_accepted" ||
        acceptedBaseline.orderVersion !== lifecycleDelta.orderVersion + 1 ||
        acceptedBaseline.activeAssignmentStatus !== "accepted" ||
        acceptedBaseline.activeTaskStatus !== "accepted" ||
        acceptedBaseline.holdStatus !== "released" ||
        acceptedBaseline.holdId !== lifecycleDelta.holdId ||
        !acceptedBaseline.holdExpiresAt ||
        !matchesTaipeiSlot(
          acceptedBaseline.holdExpiresAt,
          lifecycleDelta.holdExpiresAt,
        ) ||
        !acceptedBaseline.reservationWindowStart ||
        !acceptedBaseline.reservationWindowEnd ||
        !acceptedBaseline.qualificationRequestedAt ||
        !acceptedBaseline.pickupAt ||
        !matchesTaipeiSlot(
          acceptedBaseline.reservationWindowStart,
          lifecycleDelta.pickupAt,
        ) ||
        (!!lifecycleDelta.reservationWindowEnd &&
          !matchesTaipeiSlot(
            acceptedBaseline.reservationWindowEnd,
            lifecycleDelta.reservationWindowEnd,
          )) ||
        !matchesTaipeiSlot(
          acceptedBaseline.qualificationRequestedAt,
          lifecycleDelta.pickupAt,
        ) ||
        (!!lifecycleDelta.orderImmutableHash &&
          acceptedBaseline.orderImmutableHash !==
            lifecycleDelta.orderImmutableHash)
      )
        throw Error("driver_acceptance_mismatch");
      report.driver_acceptance = {
        accepted: true,
        order_status: acceptedBaseline.orderStatus,
        order_version: acceptedBaseline.orderVersion,
        assignment_status: acceptedBaseline.activeAssignmentStatus,
        task_status: acceptedBaseline.activeTaskStatus,
        hold_status: acceptedBaseline.holdStatus,
        reservation_status: acceptedBaseline.reservationStatus,
        hold_id_sha256: createHash("sha256")
          .update(String(acceptedBaseline.holdId))
          .digest("hex"),
        hold_expires_at_sha256: createHash("sha256")
          .update(String(acceptedBaseline.holdExpiresAt))
          .digest("hex"),
      };
      lifecycleDelta = {
        ...lifecycleDelta,
        orderVersion: acceptedBaseline.orderVersion,
        orderStatus: acceptedBaseline.orderStatus,
        dispatchResources: {
          ...lifecycleDelta.dispatchResources,
          driverId: acceptedBaseline.driverId,
          vehicleId: acceptedBaseline.vehicleId,
        },
        pickupAt: acceptedBaseline.pickupAt,
        reservationWindowEnd: acceptedBaseline.reservationWindowEnd,
        passengerHash: acceptedBaseline.passengerHash,
        orderImmutableHash: acceptedBaseline.orderImmutableHash,
        holdStatus: acceptedBaseline.holdStatus,
        holdId: acceptedBaseline.holdId,
        holdExpiresAt: acceptedBaseline.holdExpiresAt,
        orderSnapshot: acceptedBaseline.orderSnapshot,
      };
    }
  } finally {
    if (externalSignal)
      externalSignal.removeEventListener("abort", onExternalAbort);
    onProgress?.();
    delete live.otpCode;
    try {
      await collectReadback(media, report.diagnostics, {
        requireUsageFlush: true,
      });
      await closeChild(media);
      if (media?.exitCode === 78) report.budget_stop = true;
      report.diagnostics.media_killed = Number(media?.signalCode === "SIGKILL");
    } finally {
      clearTimeout(clock);
      try {
        report.diagnostics.unclosed = await closeAll({
          bridge: () => bridge?.close(),
          recorder: () => recorder?.close(),
          object_store: () => objectStore?.close(),
          tts: () => tts?.close(),
          proxy: () => proxy?.close(),
          phone: () => phone?.stop(),
        });
      } finally {
        await closeChild(apiChild);
      }
    }
    report.tools = collector.events;
    describeCall({ live, report, trace, judged });
    report.collector_errors =
      collector.failures.length +
      Number(!!report.diagnostics.tool_trace_incomplete);
    report.api_sha_match =
      proxy?.getShaStatus().last_observed_api_sha === report.candidate_sha &&
      !proxy?.getShaStatus().sha_mismatch_detected;
    report.counts = await effects(run);
    if (live.channel)
      report.final_session = publicState(
        await readSlot(run, fixture, live.channel, live.armed?.confirmation),
      );
  }
  report.stage = "verdict";
  const passed = completed && report.api_sha_match && verdict(report);
  const recovered =
    !passed &&
    report.scenario === "B02" &&
    report.first_readback_correct === false &&
    completed &&
    report.api_sha_match &&
    verdict(report, { allowRecovered: true });
  if (!passed && !recovered) throw Error("verdict");
  if (recovered) {
    report.recovered = true;
    report.passed = false;
  }
  report.stage = "cleanup";
  return lifecycleDelta
    ? { ...(activeLifecycle ?? {}), ...lifecycleDelta }
    : activeLifecycle;
}
