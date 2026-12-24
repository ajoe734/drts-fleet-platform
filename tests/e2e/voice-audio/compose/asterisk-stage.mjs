// VOICE-E2E-COMPOSE-001-DEV-23 under VOICE-E2E-COMPOSE-001. Stage factory for
// the `asterisk` resource, wrapping `startRuntime`, `cancelRuntime`, and
// `stopRuntime` from `../asterisk/runtime.mjs`.
//
// Contract: compose/README.md, "Stage factories".
// - Synchronous outer constructor and returned factory: nothing starts and no
//   namespace is claimed until `acquireResource(ctx)` runs.
// - Never retains `approvedScope` in closures (only the validated
//   `runNamespaceHash`), so readback cannot copy from `approvedScope`.
// - Because `runtime.mjs` resolves with `{ status }` on failure, this adapter
//   strictly requires `status === "ready"` on start and `status === "stopped"`
//   on stop.

import {
  cancelRuntime as defaultCancelRuntime,
  startRuntime as defaultStartRuntime,
  stopRuntime as defaultStopRuntime,
} from "../asterisk/runtime.mjs";
import {
  commitSha,
  hash,
  positive,
  scopeShape,
  slug,
} from "../evidence/format.mjs";

export const DEFAULT_ASTERISK_TIMEOUT_MS = 40_000;

export class AsteriskStageError extends Error {
  constructor(code, reason = code) {
    super(code);
    this.name = "AsteriskStageError";
    this.code = code;
    this.reason = reason;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateFunction(value, name) {
  if (typeof value !== "function") {
    throw new TypeError(`${name} must be a function`);
  }
}

function safeReason(value, fallback) {
  try {
    slug(value, "reason");
    return value;
  } catch {
    return fallback;
  }
}

const ARI_HTTP_PROTOCOLS = new Set(["http:", "https:"]);
const ARI_WS_PROTOCOLS = new Set(["ws:", "wss:"]);
const ARI_ALLOWED_KEYS = new Set(["httpBaseUrl", "wsBaseUrl"]);

function isSafeEndpointUrl(value, allowedProtocols) {
  if (typeof value !== "string" || value.length === 0) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (!allowedProtocols.has(parsed.protocol)) return false;
  if (!parsed.hostname) return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.search || parsed.hash) return false;
  return true;
}

function normalizeAriEndpoints(value) {
  if (!isPlainObject(value)) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== ARI_ALLOWED_KEYS.size) return null;
  for (const key of keys) {
    if (typeof key !== "string" || !ARI_ALLOWED_KEYS.has(key)) return null;
  }
  if (!isSafeEndpointUrl(value.httpBaseUrl, ARI_HTTP_PROTOCOLS)) {
    return null;
  }
  if (!isSafeEndpointUrl(value.wsBaseUrl, ARI_WS_PROTOCOLS)) {
    return null;
  }
  return Object.freeze({
    httpBaseUrl: value.httpBaseUrl,
    wsBaseUrl: value.wsBaseUrl,
  });
}

function validateDriverObject(driver) {
  return (
    isPlainObject(driver) &&
    typeof driver.spawn === "function" &&
    typeof driver.probePreStart === "function"
  );
}

function validateStageInput(stageInput) {
  if (!isPlainObject(stageInput)) {
    throw new TypeError("asterisk stage factory requires a plain input object");
  }
  const { runId, candidateSha, profile, approvedScope } = stageInput;
  if (typeof runId !== "string" || runId.length === 0) {
    throw new TypeError("asterisk stage factory requires a non-empty runId");
  }
  commitSha(candidateSha, "candidateSha");
  slug(profile, "profile");
  scopeShape(approvedScope, "approvedScope");
  hash(approvedScope.runNamespaceHash, "approvedScope.runNamespaceHash");
  return {
    runId,
    candidateSha,
    profile,
    runNamespaceHash: approvedScope.runNamespaceHash,
  };
}

/**
 * Builds the synchronous `asterisk` stage factory expected by `runHarness`.
 * Defaults to the real `asterisk/runtime.mjs` entry points; tests may inject
 * runtime doubles only when verifying non-`stopped`/throwing runtime edges.
 */
export function createAsteriskStageFactory(options) {
  if (!isPlainObject(options)) {
    throw new TypeError(
      "createAsteriskStageFactory requires an options object",
    );
  }
  const {
    build,
    driver,
    ari,
    observeResources: readObserved,
    timeoutMs = DEFAULT_ASTERISK_TIMEOUT_MS,
    readyTimeoutMs,
    stopTimeoutMs,
    runtime = {
      startRuntime: defaultStartRuntime,
      cancelRuntime: defaultCancelRuntime,
      stopRuntime: defaultStopRuntime,
    },
  } = options;

  if (typeof build !== "function" && !isPlainObject(build)) {
    throw new TypeError("build must be a plain object or a function");
  }
  if (typeof driver !== "function" && !validateDriverObject(driver)) {
    throw new TypeError(
      "driver must be a function or a plain object with spawn and probePreStart",
    );
  }
  let staticAri = null;
  if (typeof ari !== "function") {
    staticAri = normalizeAriEndpoints(ari);
    if (!staticAri) {
      throw new TypeError(
        "ari must be a function or a plain object with credential-free httpBaseUrl and wsBaseUrl",
      );
    }
  }
  validateFunction(readObserved, "observeResources");
  positive(timeoutMs, "timeoutMs");
  const resolvedReadyTimeoutMs =
    readyTimeoutMs === undefined ? timeoutMs : readyTimeoutMs;
  positive(resolvedReadyTimeoutMs, "readyTimeoutMs");
  if (stopTimeoutMs !== undefined) {
    positive(stopTimeoutMs, "stopTimeoutMs");
  }
  if (!isPlainObject(runtime)) {
    throw new TypeError("runtime must be a plain object");
  }
  validateFunction(runtime.startRuntime, "runtime.startRuntime");
  validateFunction(runtime.cancelRuntime, "runtime.cancelRuntime");
  validateFunction(runtime.stopRuntime, "runtime.stopRuntime");

  return function asteriskStageFactory(stageInput) {
    const { runId, candidateSha, profile, runNamespaceHash } =
      validateStageInput(stageInput);
    const teardowns = new WeakMap();

    async function acquireResource(ctx) {
      if (ctx?.cancelled?.()) {
        throw new AsteriskStageError("asterisk_cancelled", "cancelled");
      }

      let resolvedAri = staticAri;
      if (typeof ari === "function") {
        let rawAri;
        try {
          rawAri = ari({
            runId,
            candidateSha,
            profile,
            runNamespaceHash,
            resources: ctx?.resources,
          });
        } catch {
          throw new AsteriskStageError("asterisk_ari_invalid", "invalid_ari");
        }
        resolvedAri = normalizeAriEndpoints(rawAri);
        if (!resolvedAri) {
          throw new AsteriskStageError("asterisk_ari_invalid", "invalid_ari");
        }
      }

      let resolvedBuild;
      let resolvedDriver;
      try {
        resolvedBuild =
          typeof build === "function"
            ? build({
                runId,
                candidateSha,
                profile,
                runNamespaceHash,
                resources: ctx?.resources,
              })
            : build;
        resolvedDriver =
          typeof driver === "function"
            ? driver({
                runId,
                candidateSha,
                profile,
                runNamespaceHash,
                resources: ctx?.resources,
              })
            : driver;
      } catch {
        throw new AsteriskStageError(
          "asterisk_driver_init_failed",
          "driver_init_failed",
        );
      }

      if (!validateDriverObject(resolvedDriver)) {
        throw new AsteriskStageError(
          "asterisk_driver_init_failed",
          "invalid_driver",
        );
      }

      let cancelPromise = null;
      let cancelledBeforeSpawn = false;
      const triggerCancel = () => {
        if (!cancelPromise) {
          cancelPromise = Promise.resolve().then(() =>
            runtime.cancelRuntime(runNamespaceHash),
          );
        }
        return cancelPromise;
      };

      const wrappedDriver = {
        spawn(authorizedIdentity) {
          if (ctx?.cancelled?.()) {
            cancelledBeforeSpawn = true;
            triggerCancel();
            throw new AsteriskStageError("asterisk_cancelled", "cancelled");
          }
          return resolvedDriver.spawn(authorizedIdentity);
        },
        async probePreStart(child) {
          if (ctx?.cancelled?.()) {
            triggerCancel();
            return undefined;
          }
          const observed = await resolvedDriver.probePreStart(child);
          if (ctx?.cancelled?.()) {
            triggerCancel();
            return undefined;
          }
          return observed;
        },
      };
      if (Object.hasOwn(resolvedDriver, "now")) {
        wrappedDriver.now = resolvedDriver.now;
      }
      if (Object.hasOwn(resolvedDriver, "sleep")) {
        const originalSleep = resolvedDriver.sleep;
        wrappedDriver.sleep =
          typeof originalSleep === "function"
            ? async (ms) => {
                if (ctx?.cancelled?.()) {
                  triggerCancel();
                  return;
                }
                await originalSleep(ms);
                if (ctx?.cancelled?.()) {
                  triggerCancel();
                }
              }
            : originalSleep;
      }
      if (Object.hasOwn(resolvedDriver, "pollIntervalMs")) {
        wrappedDriver.pollIntervalMs = resolvedDriver.pollIntervalMs;
      }
      if (Object.hasOwn(resolvedDriver, "stopGraceMs")) {
        wrappedDriver.stopGraceMs = resolvedDriver.stopGraceMs;
      }

      const startRequest = {
        isolation: {
          environment: "isolated_hosted",
          runNamespaceHash,
          candidateSha,
        },
        build: resolvedBuild,
        driver: wrappedDriver,
        readyTimeoutMs: resolvedReadyTimeoutMs,
        ...(stopTimeoutMs !== undefined ? { stopTimeoutMs } : {}),
      };

      let startResult;
      try {
        startResult = await runtime.startRuntime(startRequest);
      } catch {
        if (cancelPromise) {
          await cancelPromise.catch(() => {
            // Best-effort wait before reporting start failure.
          });
        }
        throw new AsteriskStageError("asterisk_start_failed", "start_threw");
      }

      let cancelResult = null;
      if (cancelPromise) {
        try {
          cancelResult = await cancelPromise;
        } catch {
          throw new AsteriskStageError(
            "asterisk_cancel_failed",
            "cancel_threw",
          );
        }
      }

      if (startResult?.status !== "ready") {
        if (
          cancelResult?.reason === "cancel_timeout" ||
          startResult?.reason === "cancel_timeout"
        ) {
          throw new AsteriskStageError(
            "asterisk_cancel_failed",
            "cancel_timeout",
          );
        }
        if (startResult?.cleanupConfirmed === false) {
          throw new AsteriskStageError(
            "asterisk_cleanup_failed",
            "cleanup_unconfirmed",
          );
        }
        if (
          startResult?.status === "cancelled" ||
          cancelResult?.status === "cancelled" ||
          (cancelledBeforeSpawn && startResult?.reason === "spawn_failed")
        ) {
          throw new AsteriskStageError("asterisk_cancelled", "cancelled");
        }
        throw new AsteriskStageError(
          "asterisk_start_failed",
          safeReason(startResult?.reason, "start_failed"),
        );
      }

      if (ctx?.cancelled?.()) {
        let stopResult;
        try {
          stopResult = await runtime.stopRuntime(runNamespaceHash);
        } catch {
          throw new AsteriskStageError("asterisk_stop_failed", "stop_threw");
        }
        if (stopResult?.status !== "stopped") {
          throw new AsteriskStageError(
            "asterisk_stop_failed",
            safeReason(stopResult?.reason, "stop_failed"),
          );
        }
        throw new AsteriskStageError("asterisk_cancelled", "cancelled");
      }

      const resource = Object.freeze({
        runNamespaceHash: startResult.runNamespaceHash,
        candidateSha: startResult.candidateSha,
        build: startResult.build,
        preStart: startResult.preStart,
        waitedMs: startResult.waitedMs,
        ari: resolvedAri,
      });
      teardowns.set(resource, {
        runNamespaceHash: startResult.runNamespaceHash,
        releasePromise: null,
      });
      return resource;
    }

    async function observeResources(resource, ctx) {
      let observed;
      try {
        observed = await readObserved(resource, ctx);
      } catch {
        throw new AsteriskStageError(
          "asterisk_readback_failed",
          "readback_failed",
        );
      }
      if (!isPlainObject(observed)) {
        throw new AsteriskStageError(
          "asterisk_readback_failed",
          "no_observation",
        );
      }
      return { ...observed };
    }

    async function releaseResource(resource) {
      const state = teardowns.get(resource);
      if (!state) {
        throw new AsteriskStageError(
          "asterisk_unknown_resource",
          "unknown_resource",
        );
      }
      if (!state.releasePromise) {
        state.releasePromise = (async () => {
          let stopResult;
          try {
            stopResult = await runtime.stopRuntime(state.runNamespaceHash);
          } catch {
            throw new AsteriskStageError("asterisk_stop_failed", "stop_threw");
          }
          if (stopResult?.status !== "stopped") {
            throw new AsteriskStageError(
              "asterisk_stop_failed",
              safeReason(stopResult?.reason, "stop_failed"),
            );
          }
        })();
      }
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
