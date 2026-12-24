// VOICE-E2E-COMPOSE-001-DEV-24 under VOICE-E2E-COMPOSE-001. Stage factory for
// the `worker` resource: one process running the production `main()` of
// apps/voice-media-worker.
//
// Contract: compose/README.md, "Stage factories" and "The `worker` stage".
// - Synchronous outer constructor and returned factory: nothing starts until
//   `acquireResource(ctx)` runs.
// - The API and ARI endpoints come from `ctx.resources` only.
// - The ARI password and the internal key come from the `secrets` function and
//   go into the Worker's environment only, never into the resource or an error.
// - Never retains `approvedScope` in closures, so readback cannot copy from it.
// - This module owns the waits, the order of the signals and the verdict on
//   how the process ended. The injected functions only do the I/O.

import { fileURLToPath } from "node:url";
import { commitSha, positive, scopeShape, slug } from "../evidence/format.mjs";
import { createMonotonicScheduler } from "./run-harness.mjs";

export const DEFAULT_WORKER_TIMEOUT_MS = 25_000;
// The Worker's own default (`drainTimeoutMs` in media-worker-server.ts), set
// explicitly so that the check against `stopGraceMs` below holds.
export const DEFAULT_DRAIN_TIMEOUT_SECONDS = 15;
// `handleShutdown` in server.ts drains for up to 15 s and then exits. Stopping
// takes at most 20 + 2 s, inside the 25 s `releaseMs` of ../run.mjs.
export const DEFAULT_STOP_GRACE_MS = 20_000;
export const DEFAULT_KILL_GRACE_MS = 2_000;
const DEFAULT_POLL_INTERVAL_MS = 50;

const WORKER_ROOT = new URL(
  "../../../../apps/voice-media-worker/",
  import.meta.url,
);
/** The built module whose `main()` is the production Worker. */
export const WORKER_ENTRY = fileURLToPath(
  new URL("dist/server.js", WORKER_ROOT),
);
export const WORKER_CWD = fileURLToPath(WORKER_ROOT);

// Set by this stage. The `env` option may not contain them.
const STAGE_ENV_KEYS = Object.freeze([
  "VOICE_API_BASE_URL",
  "VOICE_API_WORKLOAD_AUDIENCE",
  "VOICE_PBX_ARI_HTTP_BASE_URL",
  "VOICE_PBX_ARI_WS_BASE_URL",
  "VOICE_PBX_ARI_USERNAME",
  "VOICE_PBX_ARI_PASSWORD",
  "VOICE_PBX_STASIS_APP_NAME",
  "VOICE_MEDIA_INTERNAL_KEY",
  "VOICE_MEDIA_DRAIN_TIMEOUT_SECONDS",
]);

export class WorkerStageError extends Error {
  constructor(code, reason = code) {
    super(code);
    this.name = "WorkerStageError";
    this.code = code;
    this.reason = reason;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const isNonEmptyString = (value) =>
  typeof value === "string" && value.trim().length > 0;

function validateFunction(value, name) {
  if (typeof value !== "function") {
    throw new TypeError(`${name} must be a function`);
  }
}

function validateStageInput(stageInput) {
  if (!isPlainObject(stageInput)) {
    throw new TypeError("worker stage factory requires a plain input object");
  }
  const { runId, candidateSha, profile, approvedScope } = stageInput;
  if (!isNonEmptyString(runId)) {
    throw new TypeError("worker stage factory requires a non-empty runId");
  }
  commitSha(candidateSha, "candidateSha");
  slug(profile, "profile");
  scopeShape(approvedScope, "approvedScope");
  return { runId, candidateSha, profile };
}

function isSafeEndpointUrl(value, protocols) {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const { protocol, hostname, username, password, search, hash } = new URL(
    value,
  );
  return (
    protocols.includes(protocol) &&
    hostname !== "" &&
    `${username}${password}${search}${hash}` === ""
  );
}

/** Reads one acquired stage's endpoints. `read` returns undefined if absent. */
function readEndpoints(stage, read, protocols) {
  let endpoints;
  try {
    endpoints = read();
  } catch {
    throw new WorkerStageError("worker_endpoint_failed", `${stage}_invalid`);
  }
  if (!endpoints) {
    throw new WorkerStageError("worker_endpoint_failed", `${stage}_missing`);
  }
  for (const [name, allowed] of Object.entries(protocols)) {
    if (!isSafeEndpointUrl(endpoints[name], allowed)) {
      throw new WorkerStageError("worker_endpoint_failed", `${stage}_invalid`);
    }
  }
  return Object.freeze(endpoints);
}

function endpointsFrom(resources) {
  const api = readEndpoints(
    "api_endpoint",
    () => {
      const handle = resources?.get("api_db")?.api;
      return handle && { baseUrl: handle.baseUrl };
    },
    { baseUrl: ["http:", "https:"] },
  );
  const ari = readEndpoints(
    "ari_endpoint",
    () => {
      const found = resources?.get("asterisk")?.ari;
      return (
        found && { httpBaseUrl: found.httpBaseUrl, wsBaseUrl: found.wsBaseUrl }
      );
    },
    { httpBaseUrl: ["http:", "https:"], wsBaseUrl: ["ws:", "wss:"] },
  );
  return { api, ari };
}

/**
 * Follows one ChildProcess to its end. Only an `exit` event, or an exit the
 * handle already reports, proves that the process is gone.
 */
function trackWorker(child) {
  if (
    child === null ||
    typeof child !== "object" ||
    typeof child.on !== "function" ||
    typeof child.kill !== "function"
  ) {
    throw new WorkerStageError("worker_start_failed", "invalid_handle");
  }
  // A failed spawn or signal emits `error`, which would otherwise be uncaught.
  child.on("error", () => {});
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) {
    throw new WorkerStageError("worker_start_failed", "spawn_failed");
  }
  const worker = { child, exit: null };
  worker.ended = new Promise((resolve) => {
    const end = (code, signal) => {
      worker.exit ??= { code: code ?? null, signal: signal ?? null };
      resolve();
    };
    child.on("exit", end);
    if ((child.exitCode ?? child.signalCode ?? null) !== null) {
      end(child.exitCode, child.signalCode);
    }
  });
  return worker;
}

/**
 * Builds the synchronous `worker` stage factory expected by `runHarness`. The
 * options, the resource and the error codes are in README.md, "The `worker`
 * stage".
 */
export function createWorkerStageFactory(options) {
  if (!isPlainObject(options)) {
    throw new TypeError("createWorkerStageFactory requires an options object");
  }
  const {
    stasisApp,
    ariUsername,
    env,
    secrets,
    startWorker,
    probeReady,
    stopWorker = (child, { signal }) => child.kill(signal),
    observeResources: readObserved,
    timeoutMs = DEFAULT_WORKER_TIMEOUT_MS,
    // Leaves a fifth of the stage's time for the readback.
    readyTimeoutMs = Math.ceil(timeoutMs * 0.8),
    drainTimeoutSeconds = DEFAULT_DRAIN_TIMEOUT_SECONDS,
    stopGraceMs = DEFAULT_STOP_GRACE_MS,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    scheduler = createMonotonicScheduler(),
  } = options;

  slug(stasisApp, "stasisApp");
  slug(ariUsername, "ariUsername");
  if (typeof env !== "function" && !isPlainObject(env)) {
    throw new TypeError("env must be a plain object or a function");
  }
  validateFunction(secrets, "secrets");
  validateFunction(startWorker, "startWorker");
  validateFunction(probeReady, "probeReady");
  validateFunction(stopWorker, "stopWorker");
  validateFunction(readObserved, "observeResources");
  for (const [name, value] of Object.entries({
    timeoutMs,
    readyTimeoutMs,
    drainTimeoutSeconds,
    stopGraceMs,
    killGraceMs,
    pollIntervalMs,
  })) {
    positive(value, name);
  }
  if (readyTimeoutMs > timeoutMs) {
    throw new TypeError("readyTimeoutMs must not exceed timeoutMs");
  }
  // A shorter grace would kill a Worker that is still draining correctly.
  if (stopGraceMs <= drainTimeoutSeconds * 1000) {
    throw new TypeError("stopGraceMs must exceed drainTimeoutSeconds");
  }
  for (const name of ["now", "setTimer", "clearTimer"]) {
    validateFunction(scheduler?.[name], `scheduler.${name}`);
  }

  /** Resolves with what `work` gives, or with undefined after `ms`. */
  async function within(work, ms) {
    let timer;
    const elapsed = new Promise((resolve) => {
      timer = scheduler.setTimer(ms, resolve);
    });
    try {
      return await Promise.race([work, elapsed]);
    } finally {
      scheduler.clearTimer(timer);
    }
  }

  /**
   * Waits for `work`, but not past `deadlineMs`, a cancellation or the
   * Worker's end. Each of these also overrules work that finished with it.
   */
  async function waitFor(work, { worker, cancelled, deadlineMs }) {
    const settled = work.then(
      (value) => ({ via: "value", value }),
      () => ({ via: "threw" }),
    );
    let outcome;
    for (;;) {
      if (worker.exit) return { via: "exited" };
      if (cancelled()) return { via: "cancelled" };
      const remainingMs = deadlineMs - scheduler.now();
      if (remainingMs <= 0) return { via: "expired" };
      if (outcome) return outcome;
      outcome = await within(
        Promise.race([settled, worker.ended]),
        Math.min(pollIntervalMs, remainingMs),
      );
    }
  }

  /** SIGTERM first. SIGKILL only once the grace period is over. */
  async function terminate(worker, lateArrival) {
    const report = { early: worker.exit !== null, forced: false };
    for (const [signal, graceMs] of [
      ["SIGTERM", stopGraceMs],
      ["SIGKILL", killGraceMs],
    ]) {
      if (worker.exit) break;
      report.forced = signal === "SIGKILL";
      // Whether a signal worked shows in the exit alone.
      (async () => stopWorker(worker.child, { signal, lateArrival }))().catch(
        () => {},
      );
      await within(worker.ended, graceMs);
    }
    return { ...report, exit: worker.exit };
  }

  return function workerStageFactory(stageInput) {
    const run = validateStageInput(stageInput);
    const states = new WeakMap();

    function stateOf(resource) {
      const state = states.get(resource);
      if (!state) {
        throw new WorkerStageError(
          "worker_unknown_resource",
          "unknown_resource",
        );
      }
      return state;
    }

    function buildEnv({ api, ari }) {
      let base;
      try {
        const given = typeof env === "function" ? env({ ...run }) : env;
        base = isPlainObject(given) ? { ...given } : null;
      } catch {
        throw new WorkerStageError("worker_env_failed", "env_failed");
      }
      if (!base) {
        throw new WorkerStageError("worker_env_failed", "invalid_env");
      }
      if (STAGE_ENV_KEYS.some((key) => Object.hasOwn(base, key))) {
        throw new WorkerStageError("worker_env_failed", "reserved_env_key");
      }
      let ariPassword;
      let internalKey;
      try {
        ({ ariPassword, internalKey } = secrets({ ...run }));
      } catch {
        throw new WorkerStageError("worker_secrets_failed", "secrets_failed");
      }
      if (!isNonEmptyString(ariPassword) || !isNonEmptyString(internalKey)) {
        throw new WorkerStageError("worker_secrets_failed", "invalid_secrets");
      }
      return {
        ...base,
        VOICE_API_BASE_URL: api.baseUrl,
        VOICE_API_WORKLOAD_AUDIENCE: new URL(api.baseUrl).origin,
        VOICE_PBX_ARI_HTTP_BASE_URL: ari.httpBaseUrl,
        VOICE_PBX_ARI_WS_BASE_URL: ari.wsBaseUrl,
        VOICE_PBX_ARI_USERNAME: ariUsername,
        VOICE_PBX_ARI_PASSWORD: ariPassword,
        VOICE_PBX_STASIS_APP_NAME: stasisApp,
        VOICE_MEDIA_INTERNAL_KEY: internalKey,
        VOICE_MEDIA_DRAIN_TIMEOUT_SECONDS: String(drainTimeoutSeconds),
      };
    }

    /** Resolves once subscribed and registered, or with why that failed. */
    async function untilReady(worker, endpoints, limits) {
      let probeThrew = false;
      const failed = ({ via }) =>
        ({
          exited: ["worker_start_failed", "exited_during_startup"],
          cancelled: ["worker_cancelled", "cancelled"],
          expired: [
            "worker_start_failed",
            probeThrew ? "ready_probe_failed" : "ready_timeout",
          ],
        })[via];
      for (;;) {
        const controller = new AbortController();
        const probe = (async () => {
          const seen = await probeReady({
            ...run,
            ...endpoints,
            child: worker.child,
            stasisApp,
            signal: controller.signal,
          });
          return (
            seen?.ariSubscribed === true && seen.stasisApplication === stasisApp
          );
        })();
        const outcome = await waitFor(probe, limits);
        // Ends a probe that is still open. A finished one no longer listens.
        controller.abort();
        if (failed(outcome)) return failed(outcome);
        if (outcome.value) return null;
        // The Worker may not listen yet, so a failed probe is tried again.
        probeThrew = outcome.via === "threw";
        const pause = await waitFor(
          within(worker.ended, pollIntervalMs),
          limits,
        );
        if (failed(pause)) return failed(pause);
      }
    }

    async function acquireResource(ctx) {
      const cancelled = () => Boolean(ctx?.cancelled?.());
      if (cancelled()) {
        throw new WorkerStageError("worker_cancelled", "cancelled");
      }
      const startedMs = scheduler.now();
      const endpoints = endpointsFrom(ctx?.resources);
      const workerEnv = buildEnv(endpoints);

      let child;
      try {
        const started = startWorker({
          ...run,
          entry: WORKER_ENTRY,
          cwd: WORKER_CWD,
          env: workerEnv,
        });
        // `spawn` reports ENOENT before a needless await would resume. A
        // promise is waited for without a limit, so that a process it still
        // hands over cannot be lost.
        child = typeof started?.then === "function" ? await started : started;
      } catch {
        throw new WorkerStageError("worker_start_failed", "start_threw");
      }
      const worker = trackWorker(child);

      const failure = await untilReady(worker, endpoints, {
        worker,
        cancelled,
        deadlineMs: startedMs + readyTimeoutMs,
      });
      if (failure) {
        const { exit } = await terminate(worker, false);
        throw exit
          ? new WorkerStageError(...failure)
          : new WorkerStageError(
              "worker_cleanup_failed",
              "cleanup_unconfirmed",
            );
      }

      const resource = Object.freeze({
        pid: child.pid,
        stasisApp,
        ...endpoints,
        waitedMs: scheduler.now() - startedMs,
        isRunning: () => worker.exit === null,
      });
      states.set(resource, {
        worker,
        deadlineMs: startedMs + timeoutMs,
        releasePromise: null,
      });
      return resource;
    }

    async function observeResources(resource, ctx) {
      const { worker, deadlineMs } = stateOf(resource);
      const { via, value } = await waitFor(
        (async () => {
          const observed = await readObserved(resource, ctx);
          return isPlainObject(observed) ? { ...observed } : null;
        })(),
        { worker, cancelled: () => Boolean(ctx?.cancelled?.()), deadlineMs },
      );
      if (via !== "value") {
        throw new WorkerStageError(
          "worker_readback_failed",
          via === "threw" ? "readback_failed" : `readback_${via}`,
        );
      }
      if (!value) {
        throw new WorkerStageError("worker_readback_failed", "no_observation");
      }
      return value;
    }

    async function stopAndJudge(worker, lateArrival) {
      const { early, forced, exit } = await terminate(worker, lateArrival);
      let reason = null;
      if (!exit) reason = "stop_unconfirmed";
      else if (forced) reason = "forced_kill";
      // Nobody stopped it, so the run lost its Worker, whatever the code.
      else if (early) reason = "exited_before_release";
      else if (exit.signal !== null) reason = "signal_exit";
      else if (exit.code !== 0) reason = "nonzero_exit";
      if (reason) throw new WorkerStageError("worker_stop_failed", reason);
    }

    async function releaseResource(resource, info) {
      const state = stateOf(resource);
      state.releasePromise ??= stopAndJudge(
        state.worker,
        Boolean(info?.lateArrival),
      );
      return state.releasePromise;
    }

    return {
      timeoutMs,
      acquireResource,
      observeResources,
      releaseResource,
    };
  };
}
